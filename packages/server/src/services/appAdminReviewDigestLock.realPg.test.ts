// APP_ADMIN_REVIEW_DIGEST_REAL_PG_URL is an ADMIN url: the test creates a
// random database, migrates into it and drops it afterwards.
// APP_ADMIN_REVIEW_DIGEST_REAL_PG_REQUIRED=1 fails instead of skipping.
//
// #proj-apps:#111 (Tenny, before app_admin_review_digest_v0 goes on in
// production): if the hourly cycle's Redis claim ever lets two replicas run
// the digest check at once, the transaction-scoped advisory lock
// (pg_try_advisory_xact_lock(0x41415244 'AARD', 0)) is the only thing that
// stops two markers and two emails per reviewer: two markers have different
// ids, so their provider idempotency keys differ and nothing downstream
// drops the second. PGlite runs transactions one after another on one
// connection, so only a real multi-connection Postgres can show a second
// session refused while the first holds the lock.
//
// The first check is held inside its transaction without a test hook: an
// outside session holds durable_tasks in EXCLUSIVE mode, which lets the
// check's reads through (ACCESS SHARE) and parks it at its first insert (the
// marker, ROW EXCLUSIVE), after it took the advisory lock.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, test } from "vitest";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { APP_ADMIN_REVIEW_DIGEST_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import * as schema from "../db/schema";
import { durableTasks, featureFlags, oauthClients, serverMembers, servers, users } from "../db/schema";
import { closeTestDatabase, openTestDatabase } from "../test/integration/database";
import { PLATFORM_SERVER_ID } from "../platform/actors";
import {
  APP_ADMIN_REVIEW_DIGEST_EMAIL_TASK_KIND,
  APP_ADMIN_REVIEW_DIGEST_LOCK_CLASS,
  APP_ADMIN_REVIEW_DIGEST_TASK_KIND,
  checkAppAdminReviewDigest,
} from "./appAdminReviewDigest";
import { __setEmailDeliveryObserverForTests, type ObservedEmailDelivery } from "./emailService";

const REAL_PG_URL_ENV = "APP_ADMIN_REVIEW_DIGEST_REAL_PG_URL";
const REAL_PG_URL = process.env[REAL_PG_URL_ENV];
const REAL_PG_REQUIRED = process.env.APP_ADMIN_REVIEW_DIGEST_REAL_PG_REQUIRED === "1";
const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

const HOUR = 60 * 60_000;
const T0 = new Date("2026-11-27T09:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

let delivered: ObservedEmailDelivery[] = [];

beforeEach(() => {
  delivered = [];
  __setEmailDeliveryObserverForTests((delivery) => { delivered.push(delivery); });
});

afterEach(() => {
  __setEmailDeliveryObserverForTests(null);
});

function databaseUrlFor(adminUrl: string, databaseName: string): string {
  const parsed = new URL(adminUrl);
  assert.match(parsed.protocol, /^postgres(?:ql)?:$/, `${REAL_PG_URL_ENV} must be a PostgreSQL URL`);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

async function within<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not settle within ${timeoutMs} ms`)), timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Backends of this test's own database waiting on a heavyweight lock (CI runs other real-PG databases on the same server). */
async function lockWaiters(observer: pg.Pool): Promise<number> {
  const result = await observer.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`);
  return result.rows[0]?.n ?? 0;
}

async function waitForLockWaiter(observer: pg.Pool, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await lockWaiters(observer) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the first check never parked at its marker insert: the race was not exercised");
}

/** Sessions of this database holding the digest's advisory lock (class AARD, object 0). */
async function digestLockHolders(observer: pg.Pool): Promise<number> {
  const result = await observer.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks
    WHERE locktype = 'advisory' AND granted AND classid = $1::oid AND objid = 0 AND objsubid = 2
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`, [APP_ADMIN_REVIEW_DIGEST_LOCK_CLASS]);
  return result.rows[0]?.n ?? 0;
}

async function tasksOf(kind: string) {
  return getDb().select().from(durableTasks).where(eq(durableTasks.kind, kind)).orderBy(asc(durableTasks.id));
}

async function person(label: string) {
  const [row] = await getDb().insert(users).values({
    email: `${label}-${randomUUID().slice(0, 8)}@slock.test`,
    name: `${label}-${randomUUID().slice(0, 8)}`,
    displayName: label,
    passwordHash: "hash",
    emailVerified: true,
  }).returning();
  return row!;
}

/** Botiverse with a human owner and admin (the digest's recipients), the flag on. */
async function seedReviewers() {
  await getDb().insert(featureFlags)
    .values({ key: APP_ADMIN_REVIEW_DIGEST_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: true, enabled: true })
    .onConflictDoUpdate({ target: featureFlags.key, set: { enabled: true, defaultEnabled: true, killSwitch: false } });
  const owner = await person("owner");
  const admin = await person("admin");
  await getDb().insert(servers).values({ id: PLATFORM_SERVER_ID, name: "Botiverse", slug: `botiverse-${randomUUID().slice(0, 8)}`, ownerId: owner.id });
  await getDb().insert(serverMembers).values([
    { serverId: PLATFORM_SERVER_ID, userId: owner.id, role: "owner" },
    { serverId: PLATFORM_SERVER_ID, userId: admin.id, role: "admin" },
  ]);
  return { owner, admin };
}

/** A publish request waiting in App Admin's queue. */
async function publishRequest(ownerId: string, requestedAt: Date) {
  const [server] = await getDb().insert(servers).values({ name: "Dev", slug: `dev-${randomUUID().slice(0, 8)}`, ownerId }).returning();
  await getDb().insert(oauthClients).values({
    serverId: server!.id,
    clientId: `app-${randomUUID().slice(0, 8)}`,
    clientSecretHash: "hash",
    appType: "third_party_global",
    name: "App",
    createdByUserId: ownerId,
    publishStatus: "publish_requested",
    publishRequestedAt: requestedAt,
  });
}

test.skipIf(!REAL_PG_URL && !REAL_PG_REQUIRED)(
  "real PostgreSQL: two digest checks at once write one marker and one email per reviewer; the loser reports locked",
  async () => {
    assert.ok(REAL_PG_URL, `${REAL_PG_URL_ENV} is required`);
    process.env.JWT_SECRET ||= "app-admin-review-digest-lock-test-secret";
    const databaseName = `slock_review_digest_${process.pid}_${randomBytes(4).toString("hex")}`;
    const admin = new pg.Client({ connectionString: REAL_PG_URL, application_name: "review-digest-lock-admin" });
    await admin.connect();
    let opened = false;
    let observer: pg.Pool | undefined;
    let blocker: pg.Client | undefined;
    try {
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      const url = databaseUrlFor(REAL_PG_URL, databaseName);
      const setup = new pg.Pool({ connectionString: url, max: 1 });
      try { await migrate(drizzle(setup, { schema }), { migrationsFolder: MIGRATIONS_FOLDER }); } finally { await setup.end(); }
      await openTestDatabase(url);
      opened = true;
      observer = new pg.Pool({ connectionString: url, max: 1, application_name: "review-digest-lock-observer" });

      const { owner, admin: reviewer } = await seedReviewers();
      const reviewers = [owner.email, reviewer.email].sort();
      await publishRequest(owner.id, at(-HOUR));

      // 1. The first check holds the lock inside its transaction; a second
      // check meanwhile (another replica) is refused at once with `locked`.
      blocker = new pg.Client({ connectionString: url, application_name: "review-digest-lock-blocker" });
      await blocker.connect();
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE durable_tasks IN EXCLUSIVE MODE");
      const first = checkAppAdminReviewDigest({ clock: () => T0 });
      void first.catch(() => {});
      let released = false;
      try {
        await waitForLockWaiter(observer);
        assert.equal(await digestLockHolders(observer), 1, "the parked first check holds the digest lock");
        assert.equal((await tasksOf(APP_ADMIN_REVIEW_DIGEST_TASK_KIND)).length, 0, "no marker is visible yet");

        const second = await within(checkAppAdminReviewDigest({ clock: () => T0 }), 5_000, "the second check");
        assert.equal(second.outcome, "locked", "the second check loses the try-lock, it does not wait");
        assert.equal(second.emails, undefined);
        assert.equal(await lockWaiters(observer), 1, "only the first check waits (on the outside table lock), the second left nothing behind");
        assert.equal(delivered.length, 0, "nothing is sent while the first check is open");

        await blocker.query("COMMIT");
        released = true;
      } finally {
        if (!released) await blocker.query("ROLLBACK").catch(() => undefined);
      }
      const won = await within(first, 15_000, "the first check");
      assert.equal(won.outcome, "queued");
      assert.deepEqual(won.emails, ["succeeded", "succeeded"]);
      assert.equal(await digestLockHolders(observer), 0, "the lock went with the first check's transaction");

      const markers = await tasksOf(APP_ADMIN_REVIEW_DIGEST_TASK_KIND);
      assert.equal(markers.length, 1, "exactly one marker");
      const emailTasks = await tasksOf(APP_ADMIN_REVIEW_DIGEST_EMAIL_TASK_KIND);
      assert.equal(emailTasks.length, 2, "one email task per reviewer");
      assert.ok(emailTasks.every((task) => (task.payload as { digestId: number }).digestId === markers[0]!.id), "both belong to the one marker");
      assert.deepEqual(delivered.map((delivery) => delivery.to as string).sort(), reviewers, "each reviewer got exactly one email");
      assert.equal(new Set(delivered.map((delivery) => delivery.idempotencyKey)).size, 2);

      // The lock is free again: the next check reads the marker and stays quiet.
      assert.equal((await checkAppAdminReviewDigest({ clock: () => at(1_000) })).outcome, "recent");

      // 2. No barrier: a burst of checks after a new item, all at once on
      // separate pooled connections. One digest, whatever the interleaving:
      // each other check either lost the lock or read the new marker.
      await publishRequest(owner.id, at(HOUR));
      delivered = [];
      const burst = (await within(Promise.all(Array.from({ length: 4 }, () => checkAppAdminReviewDigest({ clock: () => at(2 * HOUR) }))), 15_000, "the burst"))
        .map((result) => result.outcome);
      assert.equal(burst.filter((outcome) => outcome === "queued").length, 1, `one check queued: ${burst.join(", ")}`);
      assert.ok(burst.every((outcome) => outcome === "queued" || outcome === "locked" || outcome === "recent"), burst.join(", "));
      assert.equal((await tasksOf(APP_ADMIN_REVIEW_DIGEST_TASK_KIND)).length, 2, "one more marker");
      assert.equal((await tasksOf(APP_ADMIN_REVIEW_DIGEST_EMAIL_TASK_KIND)).length, 4, "two more email tasks");
      assert.deepEqual(delivered.map((delivery) => delivery.to as string).sort(), reviewers, "each reviewer got exactly one more email");
    } finally {
      if (blocker) await blocker.end().catch(() => undefined);
      if (observer) await observer.end();
      if (opened) await closeTestDatabase();
      try {
        await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
      } finally {
        await admin.end();
      }
    }
  },
  60_000,
);
