import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { APP_ADMIN_REVIEW_DIGEST_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { dbTest as test } from "../test/integration/dbTest";
import { getDb } from "../db/index";
import {
  agents,
  appReleaseNotes,
  durableTasks,
  featureFlags,
  oauthAppLinkPreviews,
  oauthAppPermissionRevisions,
  oauthAppTextRevisions,
  oauthClientInstalls,
  oauthClients,
  serverAgentMembers,
  serverMembers,
  servers,
  users,
} from "../db/schema";
import { PLATFORM_SERVER_ID } from "../platform/actors";
import {
  APP_ADMIN_REVIEW_DIGEST_EMAIL_TASK_KIND,
  APP_ADMIN_REVIEW_DIGEST_TASK_KIND,
  appAdminReviewDigestRegistry,
  checkAppAdminReviewDigest,
  appAdminReviewDigestDue,
  countAppAdminReviewQueues,
  DIGEST_MIN_INTERVAL_MS,
} from "./appAdminReviewDigest";
import { claimExpiredDurableTasks, runDurableTask } from "./durableTasks";
import { __setEmailDeliveryObserverForTests, APP_ADMIN_REVIEW_URL, EmailSendError, type ObservedEmailDelivery } from "./emailService";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = new Date("2026-11-26T09:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

/** Every send the service attempted, and the ones that went. */
let attempts: ObservedEmailDelivery[] = [];
let delivered: ObservedEmailDelivery[] = [];
/** Per address: errors its next sends throw, in order. */
let failures = new Map<string, Error[]>();

beforeEach(() => {
  attempts = [];
  delivered = [];
  failures = new Map();
  __setEmailDeliveryObserverForTests((delivery) => {
    attempts.push(delivery);
    const next = failures.get(delivery.to as string)?.shift();
    if (next) throw next;
    delivered.push(delivery);
  });
});

afterEach(() => {
  __setEmailDeliveryObserverForTests(null);
});

async function setDigestFlag(enabled: boolean) {
  await getDb().insert(featureFlags)
    .values({ key: APP_ADMIN_REVIEW_DIGEST_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: true, enabled })
    .onConflictDoUpdate({ target: featureFlags.key, set: { enabled, defaultEnabled: true, killSwitch: false } });
}

const RELEASE_NOTE_ENTRY = "public.app_admin_decide_release_note_review(uuid,text,text,text,uuid)";

async function releaseNoteEntryExists(): Promise<boolean> {
  const { rows } = await getDb().execute<{ present: boolean }>(sql`SELECT to_regprocedure(${RELEASE_NOTE_ENTRY}) IS NOT NULL AS present`);
  return rows[0]?.present === true;
}

/**
 * App Admin's release note entry (PR #16935, migration 0818) for the run of
 * `work`: a stub (only its existence is read) when the schema doesn't have
 * it yet, dropped afterwards; the real one, untouched, once it does.
 */
async function withReleaseNoteEntry(work: () => Promise<void>) {
  const created = !(await releaseNoteEntryExists());
  if (created) {
    await getDb().execute(sql.raw(`CREATE FUNCTION public.app_admin_decide_release_note_review(uuid, text, text, text, uuid)
      RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$`));
  }
  try {
    await work();
  } finally {
    if (created) await getDb().execute(sql.raw("DROP FUNCTION public.app_admin_decide_release_note_review(uuid, text, text, text, uuid)"));
  }
}

async function person(label: string, values: Partial<typeof users.$inferInsert> = {}) {
  const [row] = await getDb().insert(users).values({
    email: `${label}-${randomUUID().slice(0, 8)}@slock.test`,
    name: `${label}-${randomUUID().slice(0, 8)}`,
    displayName: label,
    passwordHash: "hash",
    emailVerified: true,
    ...values,
  }).returning();
  return row!;
}

/** Botiverse (the pinned platform Server) with one human owner. */
async function seedBotiverse() {
  const owner = await person("owner");
  await getDb().insert(servers).values({ id: PLATFORM_SERVER_ID, name: "Botiverse", slug: `botiverse-${randomUUID().slice(0, 8)}`, ownerId: owner.id });
  await getDb().insert(serverMembers).values({ serverId: PLATFORM_SERVER_ID, userId: owner.id, role: "owner" });
  return { owner };
}

async function member(userId: string, role: "owner" | "admin" | "member", serverId: string = PLATFORM_SERVER_ID) {
  await getDb().insert(serverMembers).values({ serverId, userId, role });
}

/** An App on its own Server; App-written text marked so the email can be searched for it. */
async function seedApp(ownerId: string, values: Partial<typeof oauthClients.$inferInsert> = {}) {
  const [server] = await getDb().insert(servers).values({ name: "Dev", slug: `dev-${randomUUID().slice(0, 8)}`, ownerId }).returning();
  const [app] = await getDb().insert(oauthClients).values({
    serverId: server!.id,
    clientId: `app-${randomUUID().slice(0, 8)}`,
    clientSecretHash: "hash",
    appType: "third_party_global",
    name: "UNTRUSTED-APP-NAME <script>",
    description: "UNTRUSTED-APP-DESCRIPTION",
    createdByUserId: ownerId,
    ...values,
  }).returning();
  return app!;
}

const publishRequest = (ownerId: string, requestedAt: Date | null) =>
  seedApp(ownerId, { publishStatus: "publish_requested", publishRequestedAt: requestedAt });

async function seedPermissionUpdate(ownerId: string, createdAt: Date) {
  const app = await seedApp(ownerId);
  const [pending] = await getDb().insert(oauthAppPermissionRevisions).values({
    clientId: app.id, revision: 2, state: "pending_review", createdByType: "human", createdById: ownerId, createdAt,
  }).returning();
  await getDb().update(oauthClients).set({ outboundPendingRevisionId: pending!.id }).where(eq(oauthClients.id, app.id));
  return app;
}

async function seedReleaseNote(clientId: string, authorId: string, state: "pending_review" | "internal" | "approved", createdAt: Date) {
  await getDb().insert(appReleaseNotes).values({
    clientId,
    title: "UNTRUSTED-NOTE-TITLE",
    body: "UNTRUSTED-NOTE-BODY",
    state,
    createdByType: "human",
    createdById: authorId,
    createdAt,
    ...(state === "approved" ? { reviewedByType: "human" as const, reviewedById: authorId, reviewedAt: createdAt } : {}),
  });
}

const tasksOf = (kind: string) => getDb().select().from(durableTasks).where(eq(durableTasks.kind, kind));
const recipientsOf = (emails: ObservedEmailDelivery[]) => emails.map((email) => email.to as string).sort();

test("only Botiverse's human owners and admins with a live account get the digest: not members, other Servers' admins, retired people or agents", async ({ db: _db }) => {
  await setDigestFlag(true);
  const { owner } = await seedBotiverse();
  const admin = await person("admin", { displayLanguage: "zh-CN" });
  await member(admin.id, "admin");
  const plainMember = await person("member");
  await member(plainMember.id, "member");
  const retired = await person("retired", { retiredAt: at(-HOUR) });
  await member(retired.id, "admin");
  const deletedAccount = await person("deleted", { email: `deleted+${randomUUID()}@invalid` });
  await member(deletedAccount.id, "admin");
  const app = await publishRequest(owner.id, at(-HOUR));
  const elsewhereAdmin = await person("elsewhere");
  await member(elsewhereAdmin.id, "admin", app.serverId);
  const [agent] = await getDb().insert(agents).values({ serverId: PLATFORM_SERVER_ID, name: "Reviewer bot" }).returning();
  await getDb().insert(serverAgentMembers).values({ serverId: PLATFORM_SERVER_ID, agentId: agent!.id, role: "admin" });

  const result = await checkAppAdminReviewDigest({ clock: () => T0 });
  assert.deepEqual(result, { outcome: "queued", emails: ["succeeded", "succeeded"] });
  assert.deepEqual(recipientsOf(delivered), [admin.email, owner.email].sort());
  // One address per email, each in the person's own language, each under its own provider idempotency key.
  const [marker] = await tasksOf(APP_ADMIN_REVIEW_DIGEST_TASK_KIND);
  const toAdmin = delivered.find((email) => email.to === admin.email)!;
  assert.match(toAdmin.subject, /App Admin 有 1 项审核待处理/);
  assert.equal(toAdmin.idempotencyKey, `app-admin-review-digest:${marker!.id}:${admin.id}`);
  const toOwner = delivered.find((email) => email.to === owner.email)!;
  assert.match(toOwner.subject, /^1 review is waiting in App Admin/);
  assert.equal(toOwner.idempotencyKey, `app-admin-review-digest:${marker!.id}:${owner.id}`);

  // A deleted Botiverse: no one may decide, so nothing is queued.
  await getDb().update(servers).set({ deletedAt: T0 }).where(eq(servers.id, PLATFORM_SERVER_ID));
  assert.deepEqual(await checkAppAdminReviewDigest({ clock: () => at(26 * HOUR) }), { outcome: "no_recipients" });
});

test("counts what waits in each App Admin queue, with the oldest's age, and never an App's own text", async ({ db: _db }) => {
  await setDigestFlag(true);
  const { owner } = await seedBotiverse();
  // Publish and offline requests: four waiting (one with no request time), one published, one built-in (not reviewable).
  await publishRequest(owner.id, at(-30 * HOUR));
  await seedApp(owner.id, { publishStatus: "in_review", publishRequestedAt: at(-2 * HOUR) });
  await seedApp(owner.id, { publishStatus: "unpublish_requested", publishRequestedAt: at(-HOUR) });
  await publishRequest(owner.id, null);
  await seedApp(owner.id, { publishStatus: "published", publishRequestedAt: at(-90 * HOUR) });
  await seedApp(owner.id, { appType: "slock_builtin", publishStatus: "publish_requested", publishRequestedAt: at(-90 * HOUR) });
  // Permission updates: one pending revision the App points at; an active one doesn't count.
  const permissionApp = await seedPermissionUpdate(owner.id, at(-3 * HOUR));
  await getDb().insert(oauthAppPermissionRevisions).values({
    clientId: permissionApp.id, revision: 1, state: "active", createdByType: "human", createdById: owner.id, createdAt: at(-90 * HOUR),
  });
  // Card URLs: one pending, one with nothing pending.
  const cardApp = await seedApp(owner.id);
  await getDb().insert(oauthAppLinkPreviews).values({
    clientId: cardApp.id, origin: `https://${randomUUID().slice(0, 8)}.example`, endpoint: "https://example.com/preview", paths: ["/"],
    pendingActionEndpoint: "https://untrusted-endpoint.example/actions", pendingActionEndpointRequestedAt: at(-5 * 24 * HOUR),
  });
  const quietCardApp = await seedApp(owner.id);
  await getDb().insert(oauthAppLinkPreviews).values({
    clientId: quietCardApp.id, origin: `https://${randomUUID().slice(0, 8)}.example`, endpoint: "https://example.com/preview", paths: ["/"],
  });
  // Release notes: two waiting; internal and approved ones don't count.
  const notesApp = await seedApp(owner.id);
  await seedReleaseNote(notesApp.id, owner.id, "pending_review", at(-10 * MINUTE));
  await seedReleaseNote(notesApp.id, owner.id, "pending_review", at(-20 * MINUTE));
  await seedReleaseNote(notesApp.id, owner.id, "internal", at(-90 * HOUR));
  await seedReleaseNote(notesApp.id, owner.id, "approved", at(-90 * HOUR));

  await withReleaseNoteEntry(async () => {
    const counted = await countAppAdminReviewQueues();
    assert.deepEqual(counted.map(({ queue, count, keys, truncated }) => [queue, count, keys.length, truncated]), [
      ["publish", 4, 4, false],
      ["permission", 1, 1, false],
      ["action_endpoint", 1, 1, false],
      ["release_note", 2, 2, false],
    ]);
    // The App with no request time shows its row's age (just now); the oldest is still the 30-hour one.
    assert.equal(counted[0]!.oldestAt?.toISOString(), at(-30 * HOUR).toISOString());

    assert.equal((await checkAppAdminReviewDigest({ clock: () => T0 })).outcome, "queued");
  });
  assert.equal(delivered.length, 1);
  const [email] = delivered;
  assert.equal(email!.to, owner.email);
  assert.match(email!.subject, /^8 reviews are waiting in App Admin — Raft$/);
  for (const line of [
    "Marketplace publish and offline requests: 4, the oldest waiting 30 hours",
    "Permission updates: 1, the oldest waiting 3 hours",
    "Card URLs: 1, the oldest waiting 5 days",
    "Release notes: 2, the oldest waiting less than an hour",
    `Open App Admin: ${APP_ADMIN_REVIEW_URL}`,
  ]) assert.ok(email!.text!.includes(line), line);
  assert.ok(email!.html.includes(APP_ADMIN_REVIEW_URL));
  const everything = `${email!.subject}\n${email!.html}\n${email!.text}`;
  for (const untrusted of ["UNTRUSTED", "untrusted-endpoint", "<script>"]) {
    assert.equal(everything.includes(untrusted), false, `the email carries App-written text: ${untrusted}`);
  }
  // The tasks' payloads (the marker, and the email's) hold counts, times and hashes only: no App text, no App ids.
  for (const task of [...await tasksOf(APP_ADMIN_REVIEW_DIGEST_TASK_KIND), ...await tasksOf(APP_ADMIN_REVIEW_DIGEST_EMAIL_TASK_KIND)]) {
    assert.equal(task.state, "succeeded");
    const stored = JSON.stringify(task.payload);
    assert.equal(stored.includes("UNTRUSTED"), false);
    assert.equal(stored.includes(notesApp.id), false);
  }
});

test("release notes count only once App Admin can decide them (its entry exists)", async ({ db: _db }) => {
  await setDigestFlag(true);
  const { owner } = await seedBotiverse();
  const app = await seedApp(owner.id);
  await seedReleaseNote(app.id, owner.id, "pending_review", at(-HOUR));

  // Before 0818 (PR #16935) the entry is missing: the note isn't counted. After it, this half
  // can't run without dropping the real function, so only the counted half below does.
  if (!(await releaseNoteEntryExists())) {
    assert.deepEqual(await countAppAdminReviewQueues(), []);
    assert.deepEqual(await checkAppAdminReviewDigest({ clock: () => T0 }), { outcome: "nothing_waiting" });
  }
  await withReleaseNoteEntry(async () => {
    assert.deepEqual((await countAppAdminReviewQueues()).map((queue) => [queue.queue, queue.count]), [["release_note", 1]]);
    assert.equal((await checkAppAdminReviewDigest({ clock: () => at(HOUR) })).outcome, "queued");
  });
  assert.equal(delivered.length, 1);
});

test("once the entry exists (0818 merged first), notes are counted and the helper leaves the function in place", async ({ db: _db }) => {
  await setDigestFlag(true);
  const { owner } = await seedBotiverse();
  const app = await seedApp(owner.id);
  await seedReleaseNote(app.id, owner.id, "pending_review", at(-HOUR));
  // Stands in for 0818's function when this branch runs without it; the real one is never created or dropped here.
  const standIn = !(await releaseNoteEntryExists());
  if (standIn) {
    await getDb().execute(sql.raw(`CREATE FUNCTION public.app_admin_decide_release_note_review(uuid, text, text, text, uuid)
      RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$`));
  }
  try {
    await withReleaseNoteEntry(async () => {
      assert.deepEqual((await countAppAdminReviewQueues()).map((queue) => [queue.queue, queue.count]), [["release_note", 1]]);
    });
    assert.equal(await releaseNoteEntryExists(), true, "the helper dropped a function it didn't create");
    assert.deepEqual((await countAppAdminReviewQueues()).map((queue) => queue.queue), ["release_note"]);
  } finally {
    if (standIn) await getDb().execute(sql.raw("DROP FUNCTION public.app_admin_decide_release_note_review(uuid, text, text, text, uuid)"));
  }
});

test("two checks at once queue one digest: each reviewer gets one email", async ({ db: _db }) => {
  await setDigestFlag(true);
  const { owner } = await seedBotiverse();
  const admin = await person("admin");
  await member(admin.id, "admin");
  await publishRequest(owner.id, at(-HOUR));

  // PGlite runs the two transactions one after the other, so this shows the
  // marker read; the advisory lock's cross-session refusal needs real Postgres.
  const outcomes = (await Promise.all([
    checkAppAdminReviewDigest({ clock: () => T0 }),
    checkAppAdminReviewDigest({ clock: () => T0 }),
  ])).map((result) => result.outcome);
  assert.equal(outcomes.filter((outcome) => outcome === "queued").length, 1);
  assert.ok(["locked", "recent"].includes(outcomes.find((outcome) => outcome !== "queued")!));
  assert.deepEqual(recipientsOf(delivered), [admin.email, owner.email].sort());
  assert.equal((await tasksOf(APP_ADMIN_REVIEW_DIGEST_TASK_KIND)).length, 1);
});

test("a digest goes for an item it hasn't told of, at most once in 45 minutes; the same waiting items again only after 24 hours", async ({ db: _db }) => {
  await setDigestFlag(true);
  const { owner } = await seedBotiverse();
  const check = async (ms: number) => {
    delivered = [];
    const { outcome } = await checkAppAdminReviewDigest({ clock: () => at(ms) });
    return [outcome, delivered.length] as const;
  };

  assert.deepEqual(await check(0), ["nothing_waiting", 0]);
  const first = await publishRequest(owner.id, at(10 * MINUTE));
  assert.deepEqual(await check(HOUR), ["queued", 1]);
  // Nothing new: no email the next hours.
  assert.deepEqual(await check(2 * HOUR), ["nothing_new", 0]);
  // A new request with no request time still counts, and is new; but not within 45 minutes of the last digest.
  const second = await publishRequest(owner.id, null);
  assert.deepEqual(await check(HOUR + DIGEST_MIN_INTERVAL_MS - 1), ["recent", 0]);
  assert.deepEqual(await check(HOUR + DIGEST_MIN_INTERVAL_MS), ["queued", 1]);
  assert.match(delivered[0]?.subject ?? "", /^2 reviews are waiting/);
  // An item decided, none new: nothing (the set shrank).
  await getDb().update(oauthClients).set({ publishStatus: "published" }).where(eq(oauthClients.id, first.id));
  assert.deepEqual(await check(4 * HOUR), ["nothing_new", 0]);
  // A queue that was empty at the last digest is new, even with an older item.
  await seedPermissionUpdate(owner.id, at(-90 * HOUR));
  assert.deepEqual(await check(5 * HOUR), ["queued", 1]);
  assert.match(delivered[0]?.subject ?? "", /^2 reviews are waiting/);
  // A new request of the same App (a new request time) is a new item.
  await getDb().update(oauthClients).set({ publishRequestedAt: at(6 * HOUR) }).where(eq(oauthClients.id, second.id));
  assert.deepEqual(await check(7 * HOUR), ["queued", 1]);
  // Stuck: the same items wait; the next digest 24 hours after the last one.
  assert.deepEqual(await check(30 * HOUR), ["nothing_new", 0]);
  assert.deepEqual(await check(31 * HOUR), ["queued", 1]);
  // All decided: nothing, whatever the time.
  await getDb().update(oauthClients).set({ publishStatus: "published" }).where(eq(oauthClients.id, second.id));
  await getDb().update(oauthClients).set({ outboundPendingRevisionId: null });
  assert.deepEqual(await check(80 * HOUR), ["nothing_waiting", 0]);
});

test("with the flag off nothing is counted, queued or sent; turned off before a retry, the email finishes unsent", async ({ db: _db }) => {
  const { owner } = await seedBotiverse();
  await publishRequest(owner.id, at(-HOUR));

  // No flag row: off.
  assert.deepEqual(await checkAppAdminReviewDigest({ clock: () => T0 }), { outcome: "disabled" });
  await setDigestFlag(false);
  assert.deepEqual(await checkAppAdminReviewDigest({ clock: () => at(HOUR) }), { outcome: "disabled" });
  assert.equal(attempts.length, 0);
  assert.equal((await tasksOf(APP_ADMIN_REVIEW_DIGEST_TASK_KIND)).length, 0);

  // On, the send fails once; off before recovery retries it: finished without sending.
  await setDigestFlag(true);
  failures.set(owner.email, [new Error("provider down")]);
  assert.deepEqual(await checkAppAdminReviewDigest({ clock: () => at(2 * HOUR) }), { outcome: "queued", emails: ["retry"] });
  await setDigestFlag(false);
  const [claim] = await claimExpiredDurableTasks({ workerId: "test", registry: appAdminReviewDigestRegistry, now: at(2 * HOUR + 5 * MINUTE) });
  assert.equal(await runDurableTask(claim!, appAdminReviewDigestRegistry, { clock: () => at(2 * HOUR + 5 * MINUTE) }), "succeeded");
  assert.equal(attempts.length, 1);
  assert.equal(delivered.length, 0);
});

test("a recipient the provider refuses is skipped: the others get exactly one email, and the next check sends nothing new", async ({ db: _db }) => {
  await setDigestFlag(true);
  const { owner } = await seedBotiverse();
  const [first, refused, last] = [await person("a"), await person("b"), await person("c")].sort((x, y) => x.id.localeCompare(y.id));
  for (const reviewer of [first!, refused!, last!]) await member(reviewer.id, "admin");
  await getDb().update(serverMembers).set({ role: "member" }).where(eq(serverMembers.userId, owner.id));
  await publishRequest(owner.id, at(-HOUR));
  failures.set(refused!.email, [new EmailSendError("validation_error", 422)]);

  assert.deepEqual(await checkAppAdminReviewDigest({ clock: () => T0 }), { outcome: "queued", emails: ["succeeded", "succeeded", "succeeded"] });
  assert.deepEqual(recipientsOf(delivered), [first!.email, last!.email].sort());
  assert.deepEqual(recipientsOf(attempts), [first!.email, refused!.email, last!.email].sort());
  // Nothing left to retry, and the digest counts: the next hour sends nothing.
  assert.ok((await tasksOf(APP_ADMIN_REVIEW_DIGEST_EMAIL_TASK_KIND)).every((task) => task.state === "succeeded"));
  assert.deepEqual(await checkAppAdminReviewDigest({ clock: () => at(HOUR) }), { outcome: "nothing_new" });
  assert.equal(attempts.length, 3);
});

test("a failed send retries that recipient alone, through recovery, with the same address, language, content and key", async ({ db: _db }) => {
  await setDigestFlag(true);
  const { owner } = await seedBotiverse();
  const admin = await person("admin", { displayLanguage: "zh-TW" });
  await member(admin.id, "admin");
  await publishRequest(owner.id, at(-HOUR));
  failures.set(admin.email, [new Error("provider down")]);

  const { outcome, emails } = await checkAppAdminReviewDigest({ clock: () => T0 });
  assert.equal(outcome, "queued");
  assert.deepEqual([...emails!].sort(), ["retry", "succeeded"]);
  assert.deepEqual(recipientsOf(delivered), [owner.email]);
  const failed = attempts.find((attempt) => attempt.to === admin.email)!;

  // The person changes address and language before the retry: the retry still sends what was queued.
  await getDb().update(users).set({ email: `moved-${randomUUID().slice(0, 8)}@slock.test`, displayLanguage: "en" }).where(eq(users.id, admin.id));
  // The digest counts though one email is still due: the next check queues nothing.
  assert.deepEqual(await checkAppAdminReviewDigest({ clock: () => at(HOUR) }), { outcome: "nothing_new" });

  const claims = await claimExpiredDurableTasks({ workerId: "test", registry: appAdminReviewDigestRegistry, now: at(HOUR + MINUTE) });
  assert.equal(claims.length, 1);
  assert.equal(claims[0]!.task.kind, APP_ADMIN_REVIEW_DIGEST_EMAIL_TASK_KIND);
  assert.equal(await runDurableTask(claims[0]!, appAdminReviewDigestRegistry, { clock: () => at(HOUR + MINUTE) }), "succeeded");
  const retried = delivered.find((email) => email.to === admin.email)!;
  assert.deepEqual(
    [retried.to, retried.subject, retried.text, retried.idempotencyKey],
    [failed.to, failed.subject, failed.text, failed.idempotencyKey],
  );
  assert.match(retried.subject, /App Admin 有 1 項審核待處理/);
  assert.equal(delivered.filter((email) => email.to === admin.email).length, 1);
  assert.equal(delivered.filter((email) => email.to === owner.email).length, 1);
});

/** A text revision of an App; marked so the email can be searched for it. */
async function textRevision(clientId: string, authorId: string, revision: number, state: "active" | "pending_review", createdAt: Date) {
  const [row] = await getDb().insert(oauthAppTextRevisions).values({
    clientId, revision, name: "UNTRUSTED-TEXT-NAME", description: "UNTRUSTED-TEXT-DESCRIPTION", state,
    createdByType: "human", createdById: authorId, createdAt,
  }).returning();
  return row!;
}

async function otherServer(ownerId: string) {
  const [server] = await getDb().insert(servers).values({ name: "Installer", slug: `installer-${randomUUID().slice(0, 8)}`, ownerId }).returning();
  return server!;
}

test("prompt text revisions are a queue; Servers yet to confirm an App's current text are told of but never send a digest by themselves", async ({ db: _db }) => {
  await setDigestFlag(true);
  const { owner } = await seedBotiverse();
  // A third-party App with a current text (2 days old) and a revision waiting (4 hours old).
  const app = await seedApp(owner.id);
  const current = await textRevision(app.id, owner.id, 1, "active", at(-48 * HOUR));
  // Three installs: one unconfirmed, one confirmed, one suspended (doesn't count).
  const [unconfirmed, confirmed, suspended] = [await otherServer(owner.id), await otherServer(owner.id), await otherServer(owner.id)];
  await getDb().insert(oauthClientInstalls).values([
    { serverId: unconfirmed.id, clientId: app.id, installedByUserId: owner.id },
    { serverId: confirmed.id, clientId: app.id, installedByUserId: owner.id, confirmedTextRevisionId: current.id },
    { serverId: suspended.id, clientId: app.id, installedByUserId: owner.id, status: "suspended" },
  ]);
  await getDb().update(oauthClients).set({ textCurrentRevisionId: current.id }).where(eq(oauthClients.id, app.id));
  // A disabled App's installs and an App with no current text count for nothing.
  const disabled = await seedApp(owner.id, { enabled: false });
  const disabledText = await textRevision(disabled.id, owner.id, 1, "active", at(-90 * HOUR));
  await getDb().update(oauthClients).set({ textCurrentRevisionId: disabledText.id }).where(eq(oauthClients.id, disabled.id));
  await getDb().insert(oauthClientInstalls).values({ serverId: unconfirmed.id, clientId: disabled.id, installedByUserId: owner.id });
  const textless = await seedApp(owner.id);
  await getDb().insert(oauthClientInstalls).values({ serverId: unconfirmed.id, clientId: textless.id, installedByUserId: owner.id });
  // A server_local App its own Server hasn't confirmed.
  const local = await seedApp(owner.id, { appType: "server_local" });
  const localText = await textRevision(local.id, owner.id, 1, "active", at(-72 * HOUR));
  await getDb().update(oauthClients).set({ textCurrentRevisionId: localText.id }).where(eq(oauthClients.id, local.id));

  // Only Servers to confirm: nothing a reader decides waits, so no digest.
  const onlyConfirmations = await countAppAdminReviewQueues();
  assert.deepEqual(onlyConfirmations.map(({ queue, count }) => [queue, count]), [["prompt_text_confirmation", 2]]);
  assert.equal(onlyConfirmations[0]!.oldestAt?.toISOString(), at(-72 * HOUR).toISOString());
  assert.deepEqual(await checkAppAdminReviewDigest({ clock: () => T0 }), { outcome: "nothing_waiting" });
  assert.equal(attempts.length, 0);

  // A text revision waits: a digest, which also tells of the Servers to confirm.
  const pending = await textRevision(app.id, owner.id, 2, "pending_review", at(-4 * HOUR));
  await getDb().update(oauthClients).set({ textPendingRevisionId: pending.id }).where(eq(oauthClients.id, app.id));
  // A pending revision the App does not point at does not count.
  await textRevision(local.id, owner.id, 2, "pending_review", at(-90 * HOUR));
  const counted = await countAppAdminReviewQueues();
  assert.deepEqual(counted.map(({ queue, count, keys }) => [queue, count, keys.length]), [["prompt_text", 1, 1], ["prompt_text_confirmation", 2, 2]]);
  assert.equal((await checkAppAdminReviewDigest({ clock: () => T0 })).outcome, "queued");
  assert.equal(delivered.length, 1);
  const [email] = delivered;
  // The subject counts what its reader decides: the text revision, not the Servers to confirm.
  assert.match(email!.subject, /^1 review is waiting in App Admin — Raft$/);
  for (const line of [
    "Prompt text (name, description, When to use): 1, the oldest waiting 4 hours",
    "Servers yet to confirm an App's current prompt text (their admins confirm): 2, the oldest waiting 3 days",
  ]) assert.ok(email!.text!.includes(line), line);
  const everything = `${email!.subject}\n${email!.html}\n${email!.text}`;
  assert.equal(everything.includes("UNTRUSTED"), false);
  for (const task of [...await tasksOf(APP_ADMIN_REVIEW_DIGEST_TASK_KIND), ...await tasksOf(APP_ADMIN_REVIEW_DIGEST_EMAIL_TASK_KIND)]) {
    const stored = JSON.stringify(task.payload);
    assert.equal(stored.includes("UNTRUSTED"), false);
    for (const id of [app.id, unconfirmed.id, pending.id]) assert.equal(stored.includes(id), false);
  }

  // Another Server installs it unconfirmed: told next time, but not a reason for a digest.
  const later = await otherServer(owner.id);
  await getDb().insert(oauthClientInstalls).values({ serverId: later.id, clientId: app.id, installedByUserId: owner.id });
  assert.deepEqual(await checkAppAdminReviewDigest({ clock: () => at(2 * HOUR) }), { outcome: "nothing_new" });
});

test("a digest is due for what its readers decide; the confirmation queue alone, new or not, never makes it due", () => {
  const queue = (name: "prompt_text" | "prompt_text_confirmation", keys: string[]) => ({ queue: name, count: keys.length, oldestAt: null, keys, truncated: false });
  const last = { at: T0, queues: [queue("prompt_text", ["a"]), queue("prompt_text_confirmation", ["x"])] };
  assert.equal(appAdminReviewDigestDue([queue("prompt_text_confirmation", ["x", "y"])], null, T0), "nothing_waiting");
  assert.equal(appAdminReviewDigestDue([queue("prompt_text", ["a"]), queue("prompt_text_confirmation", ["x", "y"])], last, at(HOUR)), "nothing_new");
  assert.equal(appAdminReviewDigestDue([queue("prompt_text", ["a", "b"]), queue("prompt_text_confirmation", ["x"])], last, at(HOUR)), "due");
  assert.equal(appAdminReviewDigestDue([queue("prompt_text", ["a"])], last, at(25 * HOUR)), "due");
});
