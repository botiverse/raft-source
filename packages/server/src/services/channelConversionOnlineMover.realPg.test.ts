import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { getDb } from "../db/index";
import * as schema from "../db/schema";
import { channels, featureFlagRules, featureFlags, jointChannelServers, messages, serverMembers, servers, users } from "../db/schema";
import { dbTest as test } from "../test/integration/dbTest";
import { openTestApp as startTestApp } from "../test/integration/app";
import { withChannelWriterFence } from "./channelConversionFenceService";
import {
  ONLINE_MOVE_BATCH_INITIAL_ROWS, runOnlineMoveBatch, setBeforeOnlineMoveBatchCommitForTest,
} from "./channelConversionOnlineMover";
import { cancelChannelConversionJob, getChannelConversionJob, runOnlineMoveJob, startChannelToJointConversion } from "./channelConversionService";
import { addHuman, createChannel, getOrCreateThread, lockAndResolveMessageStorage, recordThreadFollow } from "./channelService";
import { CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY } from "./featureFlagService";
import { createMessage } from "./messageService";
import { executeCompatibilityReadMutation } from "./readMutationSequencer";
import { createServer as createServerService } from "./serverService";
import { startOnlineMoveWithThreadsPrepared } from "../test/onlineMoveFixture";

// The online move's mover (channel_conversion_online_move_v1, step 4) on a
// real multi-connection Postgres:
//  (a) a writer during a batch: it is not held up by the batch, and no row
//      is lost or doubled;
//  (b) a cancel half way through the move;
//  (c) resume after a crash: a batch killed mid-transaction (its backend
//      terminated), a batch over its statement time (busy, half the size
//      next), and a run stopped between batches all resume to the end;
//  (d) the mover against the real mark-read (readMutationSequencer), thread
//      and whole-scope reads, concurrently: no deadlock.

const REAL_PG_URL_ENV = "CHANNEL_CONVERSION_REAL_PG_URL";
const REAL_PG_URL = process.env[REAL_PG_URL_ENV];
const REAL_PG_REQUIRED = process.env.CHANNEL_CONVERSION_REAL_PG_REQUIRED === "1";
const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

function databaseUrlFor(adminUrl: string, databaseName: string): string {
  const parsed = new URL(adminUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

function gate() {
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

async function seedFixture(prefix: string) {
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
    key: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: false, randomizationUnit: "server", salt: "mover-real-pg",
  }).onConflictDoNothing();
  await db.insert(featureFlagRules).values({ flagKey: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, stage: "server", decision: "allow", values: [server.id] });
  /** A channel with `roots` root messages and `threads` threads of two replies each, all from the owner. */
  const channel = async (name: string, roots: number, threads: number) => {
    const created = await createChannel(server.id, `${prefix}-${name}`, "online mover", "channel");
    await addHuman(created.id, owner.id);
    await addHuman(created.id, reader.id);
    const threadIds: string[] = [];
    for (let index = 0; index < roots; index += 1) await createMessage(created.id, "user", owner.id, `root ${index}`);
    for (let index = 0; index < threads; index += 1) {
      const parent = await createMessage(created.id, "user", owner.id, `parent ${index}`);
      const thread = await getOrCreateThread(parent.id, owner.id, "user");
      await createMessage(thread.id, "user", owner.id, `reply ${index}.0`);
      await createMessage(thread.id, "user", owner.id, `reply ${index}.1`);
      await recordThreadFollow("user", reader.id, thread.id, parent.id, "manual");
      threadIds.push(thread.id);
    }
    return { channel: created, threadIds };
  };
  return { owner, reader, server, channel };
}

/** Every message id under the source, its threads, the canonical channel and its threads; each must appear once. */
async function messageIdsUnder(sourceId: string, threadIds: string[], canonicalId: string | null) {
  const db = getDb();
  const canonicalThreads = canonicalId
    ? (await db.select({ id: channels.id }).from(channels).where(eq(channels.parentChannelId, canonicalId))).map((row) => row.id)
    : [];
  const sourceSideCanonicalThreads = (await db.select({ id: channels.id }).from(channels)
    .where(and(eq(channels.parentChannelId, sourceId), sql`${channels.serverId} <> (SELECT server_id FROM channels WHERE id = ${sourceId}::uuid)`))).map((row) => row.id);
  const ids = [sourceId, ...threadIds, ...(canonicalId ? [canonicalId] : []), ...canonicalThreads, ...sourceSideCanonicalThreads];
  return (await db.select({ id: messages.id }).from(messages).where(inArray(messages.channelId, ids))).map((row) => row.id);
}

async function driveToSettled(jobId: string) {
  for (let pass = 0; pass < 200; pass += 1) {
    const job = await runOnlineMoveJob(jobId, { throttleMs: 0, stopBefore: "switch" });
    if (!job || job.status !== "running" || (job.phase !== "online_prepare_threads" && job.phase !== "online_move" && job.phase !== "online_cancel")) return job!;
  }
  throw new Error("online move did not settle");
}

test.skipIf(!REAL_PG_URL && !REAL_PG_REQUIRED)(
  "real PostgreSQL: the online mover with a writer during a batch, a cancel half way, a crash and resume, and the real mark-read alongside",
  async () => {
    assert.ok(REAL_PG_URL, `${REAL_PG_URL_ENV} is required`);
    const databaseName = `slock_online_mover_${process.pid}_${randomBytes(4).toString("hex")}`;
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
      const f = await seedFixture(`mover-${randomUUID().slice(0, 8)}`);

      // (a) A writer during a batch: the batch is paused before its commit
      //     (it holds the conversion lock shared and the rows it moves); the
      //     writer takes the same lock shared, resolves the canonical route
      //     and commits without waiting. Then every row is where it should
      //     be, once.
      {
        const fixture = await f.channel("writer", ONLINE_MOVE_BATCH_INITIAL_ROWS + 10, 2);
        const job = await startOnlineMoveWithThreadsPrepared({ serverId: f.server.id, sourceChannelId: fixture.channel.id, createdByUserId: f.owner.id });
        const before = await messageIdsUnder(fixture.channel.id, fixture.threadIds, job.canonicalChannelId);
        const paused = gate();
        const release = gate();
        setBeforeOnlineMoveBatchCommitForTest(async () => { paused.open(); await release.opened; });
        let batch: ReturnType<typeof runOnlineMoveBatch> | undefined;
        const written: string[] = [];
        try {
          batch = runOnlineMoveBatch(job.id);
          void batch.catch(() => {});
          await settleWithin(paused.opened, "the batch reaching its commit");
          for (const target of [fixture.channel.id, fixture.threadIds[0]!]) {
            const id = await settleWithin(withChannelWriterFence(target, async (tx) => {
              const storage = await lockAndResolveMessageStorage(tx, target);
              const [row] = await tx.insert(messages).values({ channelId: storage, senderType: "user", senderId: f.owner.id, content: "written during a batch" }).returning({ id: messages.id });
              return row!.id;
            }), "a writer while the batch holds its rows", 5_000);
            written.push(id);
          }
        } finally {
          setBeforeOnlineMoveBatchCommitForTest(null);
          release.open();
        }
        assert.equal((await settleWithin(batch!, "batch")).kind, "moved");
        assert.equal((await driveToSettled(job.id)).phase, "online_moved");
        const after = await messageIdsUnder(fixture.channel.id, fixture.threadIds, job.canonicalChannelId);
        assert.equal(new Set(after).size, after.length, "no row twice");
        assert.deepEqual([...after].sort(), [...before, ...written].sort(), "no row lost, the writes included");
        const left = await getDb().select({ id: messages.id }).from(messages).where(inArray(messages.channelId, [fixture.channel.id, ...fixture.threadIds]));
        assert.deepEqual(left, [], "the source and its threads hold nothing");
      }

      // (b) A cancel half way through the move: everything goes back, once.
      {
        const fixture = await f.channel("cancel-half", ONLINE_MOVE_BATCH_INITIAL_ROWS * 2, 3);
        const job = await startOnlineMoveWithThreadsPrepared({ serverId: f.server.id, sourceChannelId: fixture.channel.id, createdByUserId: f.owner.id });
        const before = await messageIdsUnder(fixture.channel.id, fixture.threadIds, job.canonicalChannelId);
        assert.equal((await runOnlineMoveBatch(job.id)).kind, "moved");
        const moved = await getDb().select({ id: messages.id }).from(messages).where(eq(messages.channelId, job.canonicalChannelId!));
        assert.ok(moved.length > 0, "half way: part of it moved");
        await cancelChannelConversionJob(job.id);
        const canceled = await driveToSettled(job.id);
        assert.equal(canceled.status, "canceled");
        const after = await messageIdsUnder(fixture.channel.id, fixture.threadIds, null);
        assert.deepEqual([...after].sort(), [...before].sort(), "every row back, once");
        assert.deepEqual(await getDb().select().from(jointChannelServers).where(inArray(jointChannelServers.localChannelId, [fixture.channel.id, ...fixture.threadIds])), []);
        assert.deepEqual(await getDb().select().from(channels).where(eq(channels.id, job.canonicalChannelId!)), []);
      }

      // (c) A crash: a batch's backend is terminated mid-transaction (its
      //     moves roll back); a run stopped between batches. Both resume.
      {
        const fixture = await f.channel("crash", ONLINE_MOVE_BATCH_INITIAL_ROWS * 3, 2);
        const job = await startOnlineMoveWithThreadsPrepared({ serverId: f.server.id, sourceChannelId: fixture.channel.id, createdByUserId: f.owner.id });
        const before = await messageIdsUnder(fixture.channel.id, fixture.threadIds, job.canonicalChannelId);
        assert.equal((await runOnlineMoveBatch(job.id)).kind, "moved", "batch 1 commits; the run stops here (between batches)");
        const afterOne = (await getChannelConversionJob(job.id))!;
        setBeforeOnlineMoveBatchCommitForTest(async (tx) => { await tx.execute(sql`SELECT pg_terminate_backend(pg_backend_pid())`); });
        try {
          await assert.rejects(runOnlineMoveBatch(job.id), "batch 2 dies with its connection");
        } finally {
          setBeforeOnlineMoveBatchCommitForTest(null);
        }
        // A batch over its statement time (3 s): busy, nothing changed, the next batch half the size.
        const sizeBefore = ((await getChannelConversionJob(job.id))!.progress.onlineMover as { batchSize: number }).batchSize;
        setBeforeOnlineMoveBatchCommitForTest(async (tx) => { await tx.execute(sql`SELECT pg_sleep(4)`); });
        try {
          assert.equal((await runOnlineMoveBatch(job.id)).kind, "busy", "a statement over its time gives up the batch");
        } finally {
          setBeforeOnlineMoveBatchCommitForTest(null);
        }
        const halved = (await getChannelConversionJob(job.id))!.progress.onlineMover as { batchSize: number; batches: number; moved: number };
        assert.equal(halved.batchSize, Math.max(8, Math.floor(sizeBefore / 2)), "the next batch is half the size");
        assert.equal(halved.moved, (afterOne.progress.onlineMover as { moved: number }).moved, "the timed-out batch moved nothing");
        // The size is the only change; compare the rest.
        const afterCrash = (await getChannelConversionJob(job.id))!;
        (afterOne.progress.onlineMover as { batchSize: number }).batchSize = halved.batchSize;
        assert.deepEqual(afterCrash.progress.onlineMover, afterOne.progress.onlineMover, "the killed batch left nothing: its moves and cursor rolled back");
        assert.equal((await driveToSettled(job.id)).phase, "online_moved", "a fresh run resumes and finishes");
        const after = await messageIdsUnder(fixture.channel.id, fixture.threadIds, job.canonicalChannelId);
        assert.equal(new Set(after).size, after.length);
        assert.deepEqual([...after].sort(), [...before].sort(), "nothing lost or doubled across the crash");
      }

      // (d) The mover against the real mark-read, concurrently: a reader's
      //     thread reads and whole-scope reads while the batches run (from
      //     online_prepare_threads' batches on, and the reverse batches of a
      //     cancel). No deadlock, every read applies.
      {
        const fixture = await f.channel("mark-read", ONLINE_MOVE_BATCH_INITIAL_ROWS * 4, 6);
        const job = await startChannelToJointConversion({ serverId: f.server.id, sourceChannelId: fixture.channel.id, createdByUserId: f.owner.id });
        const deadlocksBefore = await deadlocks(observer);
        const reads = async () => {
          for (let round = 0; round < 12; round += 1) {
            const [latest] = await getDb().select({ seq: sql<string>`max(${messages.seq})::text` }).from(messages);
            for (const threadId of fixture.threadIds.slice(0, 3)) {
              await executeCompatibilityReadMutation({ serverId: f.server.id, principalId: f.reader.id, mutation: { kind: "row_read", scopeId: threadId, throughSeq: Number(latest!.seq) } });
            }
            await executeCompatibilityReadMutation({ serverId: f.server.id, principalId: f.reader.id, mutation: { kind: "global_read_all" } });
          }
        };
        const moving = (async () => {
          assert.equal((await driveToSettled(job.id)).phase, "online_moved");
          await cancelChannelConversionJob(job.id);
          assert.equal((await driveToSettled(job.id)).status, "canceled");
        })();
        await settleWithin(Promise.all([reads(), moving]), "mover and reads together", 60_000);
        assert.equal(await deadlocks(observer), deadlocksBefore, "no deadlock between the mover and mark-read");
      }
    } finally {
      setBeforeOnlineMoveBatchCommitForTest(null);
      if (app) await app.close();
      if (observer) await observer.end();
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`).catch(() => undefined);
      await admin.end();
    }
  },
  180_000,
);
