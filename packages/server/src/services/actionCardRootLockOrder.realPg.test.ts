// action_cards.root_channel_id against a racing conversion start, on a real
// multi-connection Postgres (#wg-rbac:#100). A root is written only under the
// shared conversion lock of that root, by the root's own server, and never
// while a conversion of it is active; the start clears its channel's roots
// (the job row's trigger, then clearActionCardRoots) before anything moves.
// PGlite serializes transactions, so only a real Postgres can race them:
//   1. a writer holding the root's shared lock commits a root, then the start
//      it held up clears it;
//   2. a start holding the exclusive lock (paused after its freeze read) makes
//      an add_member card posted in A naming B wait on A's lock, and the card
//      then gets no root (fenced and online starts);
//   3. a job row written without the app (as a server on an older image
//      writes it) clears the roots through the trigger alone;
//   4. the freeze of B still finds a card posted in A that names B, by its
//      metadata, while the card keeps root A (B's conversion does not move it).
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dbTest as test } from "../test/integration/dbTest";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { asServerId } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import * as schema from "../db/schema";
import { actionCards, messages, servers, users } from "../db/schema";
import { openTestApp as startTestApp } from "../test/integration/app";
import { addAgent, addHuman, createChannel } from "./channelService";
import { createAgent } from "./agentService";
import { prepareActionCard } from "./actionCardsService";
import {
  actionCardRootForInsertSql,
  actionCardScopeRows,
  lockActionCardConversionScopes,
  setBetweenActionCardFreezeReadAndWriteForTest,
} from "./actionCardConversionService";
import { startChannelToJointConversion } from "./channelConversionService";
import { createServer as createServerService } from "./serverService";

const REAL_PG_URL_ENV = "CHANNEL_CONVERSION_REAL_PG_URL";
const REAL_PG_URL = process.env[REAL_PG_URL_ENV];
const REAL_PG_REQUIRED = process.env.CHANNEL_CONVERSION_REAL_PG_REQUIRED === "1";
const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

function databaseUrlFor(adminUrl: string, databaseName: string): string {
  const parsed = new URL(adminUrl);
  assert.match(parsed.protocol, /^postgres(?:ql)?:$/, `${REAL_PG_URL_ENV} must be a PostgreSQL URL`);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

function quoteIdentifier(identifier: string): string {
  assert.match(identifier, /^[a-z0-9_]+$/);
  return `"${identifier}"`;
}

/** Some backend waits on an advisory lock (the conversion lock family). */
async function waitForAdvisoryWaiter(observer: pg.Pool, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await observer.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted LIMIT 1");
    if (result.rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("nothing waited on the conversion lock");
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

async function seed(prefix: string) {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `${prefix}-owner@slock.test`, name: `${prefix}-owner`, displayName: `${prefix}-owner`,
    passwordHash: "not-used-by-this-test", emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServerService(`${prefix} host`, `${prefix}-host`, owner!.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  const agent = await createAgent(server.id, `${prefix}-agent`.slice(0, 30), { runtime: "claude" });
  const a = await createChannel(server.id, `${prefix}-a`, "carrier", "channel");
  const b = await createChannel(server.id, `${prefix}-b`, "named", "channel");
  for (const channel of [a, b]) {
    await addHuman(channel.id, owner!.id);
    await addAgent(channel.id, agent.id);
  }
  return { owner: owner!, server, agent, a, b };
}

async function cardRoot(messageId: string): Promise<string | null> {
  const [row] = await getDb().select({ root: actionCards.rootChannelId }).from(actionCards).where(eq(actionCards.messageId, messageId));
  return row!.root;
}

test.skipIf(!REAL_PG_URL && !REAL_PG_REQUIRED)(
  "a root is never left on a card a racing conversion start moves, in either order, from any server image",
  async () => {
    assert.ok(REAL_PG_URL, `${REAL_PG_URL_ENV} is required`);
    const databaseName = `slock_card_root_${process.pid}_${randomBytes(4).toString("hex")}`;
    const admin = new pg.Client({ connectionString: REAL_PG_URL, application_name: "card-root-admin" });
    let setupPool: pg.Pool | undefined;
    let observer: pg.Pool | undefined;
    let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${quoteIdentifier(databaseName)}`);
      const testUrl = databaseUrlFor(REAL_PG_URL, databaseName);
      setupPool = new pg.Pool({ connectionString: testUrl, application_name: "card-root-setup", max: 2 });
      await migrate(drizzle(setupPool, { schema }), { migrationsFolder: MIGRATIONS_FOLDER });
      await setupPool.end();
      setupPool = undefined;
      app = await startTestApp(testUrl, 0, { humanActivityMuteFlagDefaultEnabled: true });
      observer = new pg.Pool({ connectionString: testUrl, application_name: "card-root-observer", max: 1 });
      const db = getDb();

      // 1. The writer holds the root's shared lock and commits root = A; the
      //    start waits for it, then clears the root before it moves anything.
      {
        const w = await seed(`root-first-${randomUUID().slice(0, 6)}`);
        const locked = deferred();
        const release = deferred();
        let messageId = "";
        let writerRoot: string | null = null;
        const writer = db.transaction(async (tx) => {
          const scopes = await lockActionCardConversionScopes(tx, [{ serverId: w.server.id, channelId: w.a.id }]);
          locked.resolve();
          await release.promise;
          const [message] = await tx.insert(messages).values({
            channelId: w.a.id, senderType: "agent", senderId: w.agent.id, content: "card", messageType: "chat",
            actionMetadata: { kind: "action-card", action: { type: "channel:create", name: "x" }, state: "prepared" },
          }).returning();
          messageId = message!.id;
          await tx.insert(actionCards).values({
            serverId: w.server.id, messageId: message!.id, requesterAgentId: w.agent.id, actionType: "channel:create",
            payload: { type: "channel:create", name: "x" }, state: "prepared",
            rootChannelId: actionCardRootForInsertSql(sql`${message!.channelId}::uuid`, scopes),
          });
          const [stored] = await tx.select({ root: actionCards.rootChannelId }).from(actionCards).where(eq(actionCards.messageId, message!.id));
          writerRoot = stored!.root;
        });
        await locked.promise;
        const start = startChannelToJointConversion({ serverId: w.server.id, sourceChannelId: w.a.id, createdByUserId: w.owner.id, mode: "online" });
        start.catch(() => {});
        await waitForAdvisoryWaiter(observer);
        release.resolve();
        await writer;
        // Read inside the writer's transaction: after its commit the start may
        // already have cleared it.
        assert.equal(writerRoot, w.a.id, "the writer stored a root before the start could begin");
        await start;
        assert.equal(await cardRoot(messageId), null, "the start cleared it");
      }

      // 2. The start holds the exclusive lock (paused after its freeze read);
      //    an add_member card posted in A naming B waits on A's lock, then
      //    sees the active job and stores no root. Fenced and online.
      for (const mode of ["fenced", "online"] as const) {
        const w = await seed(`start-first-${mode}-${randomUUID().slice(0, 6)}`);
        const paused = deferred();
        const resume = deferred();
        setBetweenActionCardFreezeReadAndWriteForTest(async () => {
          paused.resolve();
          await resume.promise;
        });
        const start = startChannelToJointConversion({ serverId: w.server.id, sourceChannelId: w.a.id, createdByUserId: w.owner.id, mode });
        start.catch(() => {});
        await paused.promise;
        setBetweenActionCardFreezeReadAndWriteForTest(null);
        const post = prepareActionCard({
          serverId: asServerId(w.server.id), requesterAgentId: w.agent.id, targetChannelId: w.a.id, agentAuthored: true,
          action: { type: "channel:add_member", channel: w.b.id, agents: [w.agent.id] },
        });
        post.catch(() => {});
        await waitForAdvisoryWaiter(observer);
        resume.resolve();
        await start;
        const outcome = await post.then((card) => card.messageId, (error: unknown) => error);
        if (typeof outcome === "string") {
          assert.equal(await cardRoot(outcome), null, `${mode}: a card posted while A converts has no root`);
        } else {
          // A fenced source may refuse the write instead: then nothing is stored at all.
          assert.equal(mode, "fenced", `online: the card is admitted (${String(outcome)})`);
        }
      }

      // 3. A job row written without the app, as an older server image writes
      //    it, clears the roots through the trigger alone.
      {
        const w = await seed(`old-image-${randomUUID().slice(0, 6)}`);
        const card = await prepareActionCard({
          serverId: asServerId(w.server.id), requesterAgentId: w.agent.id, targetChannelId: w.a.id, agentAuthored: true,
          action: { type: "channel:create", name: `c-${randomUUID().slice(0, 6)}`, visibility: "public" },
        });
        assert.equal(await cardRoot(card.messageId), w.a.id);
        await observer.query(
          `INSERT INTO channel_conversion_jobs (id, server_id, source_channel_id, source_channel_type, status, phase, created_by_user_id)
           VALUES (gen_random_uuid(), $1, $2, 'channel', 'pending', 'prepare', $3)`,
          [w.server.id, w.a.id, w.owner.id],
        );
        assert.equal(await cardRoot(card.messageId), null, "the trigger cleared it");
      }

      // 4. B's conversion is not A's: a card posted in A naming B keeps root A,
      //    and B's freeze finds it by the channel it names.
      {
        const w = await seed(`names-b-${randomUUID().slice(0, 6)}`);
        const card = await prepareActionCard({
          serverId: asServerId(w.server.id), requesterAgentId: w.agent.id, targetChannelId: w.a.id, agentAuthored: true,
          action: { type: "channel:add_member", channel: w.b.id, agents: [w.agent.id] },
        });
        assert.equal(await cardRoot(card.messageId), w.a.id);
        const scope = await actionCardScopeRows(db, w.b.id);
        assert.ok(scope.some((row) => row.messageId === card.messageId), "B's freeze finds it");
      }
    } finally {
      setBetweenActionCardFreezeReadAndWriteForTest(null);
      if (app) await app.close();
      if (observer) await observer.end();
      if (setupPool) await setupPool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(databaseName)}`).catch(() => {});
      await admin.end();
    }
  },
  90_000,
);
