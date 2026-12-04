// Two conversion starts racing for one channel:add_member card, on a real
// multi-connection Postgres. A card posted in A naming B is in both A's and
// B's scope, and the two starts hold different exclusive conversion locks, so
// both can read it unbound. The freeze locks the scope's card rows FOR UPDATE
// (in id order) and reads them again under the lock
// (freezeActionCardsForConversion): the second start waits on the card row,
// then sees the first one's binding and is refused, its whole transaction
// (job row and fence too) rolled back; the winner's binding is left intact.
// PGlite serializes transactions, so only a real Postgres can overlap them.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dbTest as test } from "../test/integration/dbTest";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { asServerId } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import * as schema from "../db/schema";
import { actionCards, channelConversionFences, channelConversionJobs, servers, users } from "../db/schema";
import { openTestApp as startTestApp } from "../test/integration/app";
import { addAgent, addHuman, createChannel } from "./channelService";
import { createAgent } from "./agentService";
import { prepareActionCard } from "./actionCardsService";
import {
  ActionCardBoundToOtherConversionError,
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

/** Some backend waits on a row lock (another transaction's row). */
async function waitForRowLockWaiter(observer: pg.Pool, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await observer.query("SELECT 1 FROM pg_locks WHERE locktype IN ('transactionid', 'tuple') AND NOT granted LIMIT 1");
    if (result.rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("nothing waited on the card row");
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

test.skipIf(!REAL_PG_URL && !REAL_PG_REQUIRED)(
  "two racing starts of the channels an add_member card touches: exactly one binds it, the other is refused and rolled back",
  async () => {
    assert.ok(REAL_PG_URL, `${REAL_PG_URL_ENV} is required`);
    const databaseName = `slock_card_bind_${process.pid}_${randomBytes(4).toString("hex")}`;
    const admin = new pg.Client({ connectionString: REAL_PG_URL, application_name: "card-bind-admin" });
    let setupPool: pg.Pool | undefined;
    let observer: pg.Pool | undefined;
    let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${quoteIdentifier(databaseName)}`);
      const testUrl = databaseUrlFor(REAL_PG_URL, databaseName);
      setupPool = new pg.Pool({ connectionString: testUrl, application_name: "card-bind-setup", max: 2 });
      await migrate(drizzle(setupPool, { schema }), { migrationsFolder: MIGRATIONS_FOLDER });
      await setupPool.end();
      setupPool = undefined;
      app = await startTestApp(testUrl, 0, { humanActivityMuteFlagDefaultEnabled: true });
      observer = new pg.Pool({ connectionString: testUrl, application_name: "card-bind-observer", max: 1 });
      const db = getDb();

      for (const first of ["carrier", "named"] as const) {
        const w = await seed(`race-${first}-${randomUUID().slice(0, 6)}`);
        const card = await prepareActionCard({
          serverId: asServerId(w.server.id), requesterAgentId: w.agent.id, targetChannelId: w.a.id, agentAuthored: true,
          action: { type: "channel:add_member", channel: w.b.id, agents: [w.agent.id] },
        });
        const [winner, loser] = first === "carrier" ? [w.a, w.b] : [w.b, w.a];
        // The first start pauses after it locked and read the card rows, before it writes them.
        const paused = deferred();
        const resume = deferred();
        setBetweenActionCardFreezeReadAndWriteForTest(async () => {
          setBetweenActionCardFreezeReadAndWriteForTest(null);
          paused.resolve();
          await resume.promise;
        });
        const start = (channelId: string) =>
          startChannelToJointConversion({ serverId: w.server.id, sourceChannelId: channelId, createdByUserId: w.owner.id, mode: "fenced" });
        const winning = start(winner.id);
        winning.catch(() => {});
        await paused.promise;
        const losing = start(loser.id);
        losing.catch(() => {});
        await waitForRowLockWaiter(observer);
        resume.resolve();
        const won = await winning;
        await assert.rejects(losing, (error: unknown) => {
          assert.ok(error instanceof ActionCardBoundToOtherConversionError, `${first}: ${String(error)}`);
          assert.equal(error.otherJobId, won.id);
          return true;
        });

        const jobs = await db.select({ id: channelConversionJobs.id, source: channelConversionJobs.sourceChannelId })
          .from(channelConversionJobs).where(inArray(channelConversionJobs.sourceChannelId, [w.a.id, w.b.id]));
        assert.deepEqual(jobs.map((job) => job.source), [winner.id], `${first}: only the winner's job row`);
        const fences = await db.select({ source: channelConversionFences.sourceChannelId })
          .from(channelConversionFences).where(inArray(channelConversionFences.sourceChannelId, [w.a.id, w.b.id]));
        assert.deepEqual(fences.map((fence) => fence.source), [winner.id], `${first}: only the winner's fence`);
        const [row] = await db.select().from(actionCards).where(eq(actionCards.messageId, card.messageId));
        assert.equal(row!.conversionJobId, won.id, `${first}: bound to the winner`);
        assert.equal(row!.conversionSourceChannelId, winner.id);
        assert.equal(row!.freezeState, "frozen");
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
