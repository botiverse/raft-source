import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { getDb } from "../db/index";
import * as schema from "../db/schema";
import { featureFlagRules, featureFlags, messages, serverMembers, servers, users } from "../db/schema";
import { dbTest as test } from "../test/integration/dbTest";
import { openTestApp as startTestApp } from "../test/integration/app";
import { setChannelConversionLockProbeForTest, withChannelConversionResourceTryLock, withChannelWriterFence } from "./channelConversionFenceService";
import { finishOnlineMoveSwitch, runOnlineMoveJob, setOnlineDrainGateHooksForTest, setOnlineGatedSwitchForTest, startChannelToJointConversion } from "./channelConversionService";
import { addHuman, createChannel, getOrCreateThread } from "./channelService";
import { CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY } from "./featureFlagService";
import { createMessage } from "./messageService";
import { createServer as createServerService } from "./serverService";

// The gated switch's writer gate (channel_conversion_online_gated_switch_v1,
// #wg-rbac:#114 PR c) on a real multi-connection Postgres:
//  (g1) a writer holding the conversion lock shared when the gate arrives:
//       the gate waits for it, and the row it wrote to a thread's local face
//       (admitted, before the gate) is moved by the verify;
//  (g2) a writer after the gate: refused, it waits the gate out without
//       holding the shared lock (an exclusive taker gets the lock meanwhile),
//       and lands in canonical storage after the switch;
//  (g3) a writer whose fence's first check passed before the gate and that
//       takes the shared lock after it: refused under the lock, waits it out,
//       lands in canonical storage.
// No deadlock in any.

const REAL_PG_URL_ENV = "CHANNEL_CONVERSION_REAL_PG_URL";
const REAL_PG_URL = process.env[REAL_PG_URL_ENV];
const REAL_PG_REQUIRED = process.env.CHANNEL_CONVERSION_REAL_PG_REQUIRED === "1";
const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

function databaseUrlFor(adminUrl: string, databaseName: string): string {
  const parsed = new URL(adminUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

function latch() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

async function settleWithin<T>(promise: Promise<T>, label: string, timeoutMs = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} did not settle within ${timeoutMs}ms`)), timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function deadlocks(observer: pg.Pool): Promise<number> {
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  await observer.query("SELECT pg_stat_clear_snapshot()");
  const result = await observer.query<{ deadlocks: string }>("SELECT deadlocks::text FROM pg_stat_database WHERE datname = current_database()");
  return Number(result.rows[0]!.deadlocks);
}

async function untilWaiting(observer: pg.Pool, label: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await observer.query<{ waiting: string }>(`SELECT count(*)::text AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (Number(result.rows[0]!.waiting) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${label}: nobody waited`);
}

async function seedWorld(prefix: string) {
  const db = getDb();
  const person = async (label: string) => (await db.insert(users).values({
    email: `${prefix}-${label}@slock.test`, name: `${prefix}-${label}`, displayName: label,
    passwordHash: "not-used-by-this-test", emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning())[0]!;
  const owner = await person("owner");
  const reader = await person("reader");
  const server = await createServerService(`${prefix} host`, `${prefix}-host`, owner.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  await db.insert(serverMembers).values({ serverId: server.id, userId: reader.id, role: "member" });
  await db.insert(featureFlags).values({
    key: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: false, randomizationUnit: "server", salt: "gated-real-pg",
  }).onConflictDoNothing();
  await db.insert(featureFlagRules).values({ flagKey: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, stage: "server", decision: "allow", values: [server.id] });
  const moved = async (name: string) => {
    const channel = await createChannel(server.id, `${prefix}-${name}`, "gated switch", "channel");
    await addHuman(channel.id, owner.id);
    await addHuman(channel.id, reader.id);
    await createMessage(channel.id, "user", owner.id, "root");
    const parent = await createMessage(channel.id, "user", owner.id, "parent");
    const thread = await getOrCreateThread(parent.id, owner.id, "user");
    await createMessage(thread.id, "user", reader.id, "reply");
    const job = await startChannelToJointConversion({ serverId: server.id, sourceChannelId: channel.id, createdByUserId: owner.id });
    for (let pass = 0; pass < 50; pass += 1) {
      const current = await runOnlineMoveJob(job.id, { throttleMs: 0, stopBefore: "switch" });
      if (current?.phase === "online_moved") return { channel, thread, jobId: job.id, canonicalId: current.canonicalChannelId! };
    }
    throw new Error("the move did not finish");
  };
  return { owner, reader, server, moved };
}

async function rowsIn(channelId: string, content: string) {
  return getDb().select({ id: messages.id }).from(messages).where(sql`${messages.channelId} = ${channelId} AND ${messages.content} = ${content}`);
}

test.skipIf(!REAL_PG_URL && !REAL_PG_REQUIRED)(
  "real PostgreSQL: the gated switch's writer gate against a writer holding the lock, a writer after it, and a writer checked before it",
  async () => {
    assert.ok(REAL_PG_URL, `${REAL_PG_URL_ENV} is required`);
    const databaseName = `slock_gated_switch_${process.pid}_${randomBytes(4).toString("hex")}`;
    const admin = new pg.Client({ connectionString: REAL_PG_URL });
    let observer: pg.Pool | undefined;
    let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      const testUrl = databaseUrlFor(REAL_PG_URL, databaseName);
      const setupPool = new pg.Pool({ connectionString: testUrl, max: 2 });
      await migrate(drizzle(setupPool, { schema }), { migrationsFolder: MIGRATIONS_FOLDER });
      await setupPool.end();
      app = await startTestApp(testUrl, 0, { humanActivityMuteFlagDefaultEnabled: true });
      observer = new pg.Pool({ connectionString: testUrl, max: 2 });
      const w = await seedWorld(`gated-${randomUUID().slice(0, 8)}`);
      const deadlocksBefore = await deadlocks(observer);
      setOnlineGatedSwitchForTest(true);

      // (g1) A writer holding the lock shared, having written a thread's local id.
      {
        const m = await w.moved("holder");
        const holding = latch();
        const release = latch();
        const writer = withChannelWriterFence(m.thread.id, async (tx) => {
          await tx.insert(messages).values({ channelId: m.thread.id, senderType: "user", senderId: w.reader.id, content: "g1 before the gate", messageType: "chat" });
          holding.open();
          await release.opened;
        });
        void writer.catch(() => {});
        await settleWithin(holding.opened, "the writer holding the lock");
        const switching = finishOnlineMoveSwitch(m.jobId);
        void switching.catch(() => {});
        await untilWaiting(observer, "the gate waiting on the writer");
        release.open();
        await settleWithin(writer, "writer");
        assert.equal(await settleWithin(switching, "the gated switch"), "switched");
        assert.deepEqual(await rowsIn(m.thread.id, "g1 before the gate"), [], "moved off the local face by the verify");
        const [moved] = await getDb().select({ channelId: messages.channelId }).from(messages).where(eq(messages.content, "g1 before the gate"));
        assert.notEqual(moved!.channelId, m.thread.id);
      }

      // (g2) A writer after the gate: refused, it polls without the shared
      //      lock (an exclusive try-lock succeeds meanwhile), then lands in
      //      canonical storage after the switch.
      {
        const m = await w.moved("after");
        let sending: Promise<{ channelId: string }> | undefined;
        let exclusiveWhilePolling: boolean | undefined;
        setOnlineDrainGateHooksForTest({
          afterGate: async () => {
            sending = createMessage(m.channel.id, "user", w.reader.id, "g2 after the gate");
            void sending.catch(() => {});
          },
          afterVerify: async () => {
            await new Promise((resolve) => setTimeout(resolve, 400));
            const tried = await withChannelConversionResourceTryLock(w.server.id, m.channel.id, async () => true);
            exclusiveWhilePolling = tried.acquired;
          },
        });
        try {
          assert.equal(await settleWithin(finishOnlineMoveSwitch(m.jobId), "the gated switch"), "switched");
        } finally {
          setOnlineDrainGateHooksForTest(null);
        }
        assert.equal(exclusiveWhilePolling, true, "a refused writer waits without holding the shared lock");
        const sent = await settleWithin(sending!, "the refused writer");
        assert.equal(sent.channelId, m.canonicalId, "stored in canonical storage after the switch");
        assert.deepEqual(await rowsIn(m.channel.id, "g2 after the gate"), []);
      }

      // (g3) A writer whose fence's first check passed before the gate: held
      //      at its shared lock's arrival until the gate commits, then refused
      //      under the lock; it waits the gate out and lands in canonical storage.
      {
        const m = await w.moved("checked-before");
        const arrived = latch();
        const gateSet = latch();
        let paused = false;
        setChannelConversionLockProbeForTest({
          serverId: w.server.id, sourceChannelId: m.channel.id,
          onArrival: async (mode) => {
            if (mode !== "shared" || paused) return;
            paused = true;
            arrived.open();
            await gateSet.opened;
          },
          onRequested: () => {}, onAcquired: () => {},
        });
        let sending: Promise<{ channelId: string }> | undefined;
        let pendingAfterVerify: boolean | undefined;
        try {
          sending = createMessage(m.channel.id, "user", w.reader.id, "g3 checked before the gate");
          void sending.catch(() => {});
          await settleWithin(arrived.opened, "the writer at its lock");
          setOnlineDrainGateHooksForTest({
            afterGate: async () => { gateSet.open(); },
            afterVerify: async () => {
              await new Promise((resolve) => setTimeout(resolve, 300));
              pendingAfterVerify = (await rowsIn(m.channel.id, "g3 checked before the gate")).length === 0
                && (await rowsIn(m.canonicalId, "g3 checked before the gate")).length === 0;
            },
          });
          assert.equal(await settleWithin(finishOnlineMoveSwitch(m.jobId), "the gated switch"), "switched");
        } finally {
          setOnlineDrainGateHooksForTest(null);
          setChannelConversionLockProbeForTest(null);
          gateSet.open();
        }
        assert.equal(pendingAfterVerify, true, "refused under the lock: nothing written while the gate holds");
        const sent = await settleWithin(sending!, "the writer checked before the gate");
        assert.equal(sent.channelId, m.canonicalId);
        assert.deepEqual(await rowsIn(m.channel.id, "g3 checked before the gate"), []);
      }

      assert.equal(await deadlocks(observer), deadlocksBefore, "no deadlock");
    } finally {
      setOnlineGatedSwitchForTest(null);
      setOnlineDrainGateHooksForTest(null);
      setChannelConversionLockProbeForTest(null);
      await observer?.end();
      if (app) await app.close();
      try {
        await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
      } finally {
        await admin.end();
      }
    }
  },
  120_000,
);
