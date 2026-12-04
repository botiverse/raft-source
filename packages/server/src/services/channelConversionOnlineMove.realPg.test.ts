import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { eq, inArray, like, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { getDb } from "../db/index";
import * as schema from "../db/schema";
import {
  channelConversionJobs, channels, serverMembers, featureFlagRules, featureFlags, jointChannels, jointChannelServers, messages, servers, users,
} from "../db/schema";
import { dbTest as test } from "../test/integration/dbTest";
import { openTestApp as startTestApp } from "../test/integration/app";
import { isOnlineMoveCanonicalSql, onlineMoveCanonicalForRoot, onlineMoveJobsSql, onlineMovePairSql } from "./channelConversionReadScope";
import { cancelChannelConversionJob, ChannelConversionError, finishOnlineMoveCancel, getChannelConversionJob, startChannelToJointConversion } from "./channelConversionService";
import { runOnlineMoveBatch, setBeforeOnlineThreadsBatchCommitForTest, setOnlineThreadsBatchSizeForTest } from "./channelConversionOnlineMover";
import { withChannelWriterFence } from "./channelConversionFenceService";
import { executeCompatibilityReadMutation } from "./readMutationSequencer";
import { addHuman, createChannel, getMessageStorageChannelIdWithExecutor, getOrCreateThread, getOrCreateThreadForChannel, jointThreadProjectionRowsQuery, lockAndResolveMessageStorage, recordThreadFollow } from "./channelService";
import { CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY } from "./featureFlagService";
import { createMessage } from "./messageService";
import { createServer as createServerService } from "./serverService";
import { prepareOnlineMoveThreads, startOnlineMoveWithThreadsPrepared } from "../test/onlineMoveFixture";

// channel_conversion_online_move_v1 on a real, multi-connection Postgres
// (PGlite serializes transactions):
//  (a) the online start gives up (lock_timeout) instead of stalling writers
//      when a writer holds one of the rows it rewrites, and leaves nothing;
//  (b) a cancel changes the route back only under the source row's FOR
//      UPDATE: it waits for a writer resolving storage under FOR KEY SHARE,
//      which reads the online route, and a later writer reads the source;
//  (c) the route predicate is an index lookup (EXPLAIN).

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

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

async function settleWithin<T>(promise: Promise<T>, label: string, timeoutMs = 8_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitUntilAnyBlocked(observer: pg.Pool, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await observer.query(`
      SELECT 1 FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> pg_backend_pid()
         AND cardinality(pg_blocking_pids(pid)) > 0
       LIMIT 1`);
    if (result.rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`${label} never waited on a lock`);
}

async function waitUntilBlockedCount(observer: pg.Pool, count: number, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await observer.query(`
      SELECT count(*)::int AS blocked FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> pg_backend_pid()
         AND cardinality(pg_blocking_pids(pid)) > 0`);
    if (Number((result.rows[0] as { blocked?: number }).blocked) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`${label} never waited on a lock`);
}

async function waitUntilBlockedBy(observer: pg.Pool, blockerPid: number, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await observer.query("SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid)) LIMIT 1", [blockerPid]);
    if (result.rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`${label} never waited on a lock`);
}

async function deadlocks(observer: pg.Pool): Promise<number> {
  // Backends flush their statistics within a second of going idle.
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  await observer.query("SELECT pg_stat_clear_snapshot()");
  const result = await observer.query<{ deadlocks: string }>("SELECT deadlocks::text FROM pg_stat_database WHERE datname = current_database()");
  return Number(result.rows[0]!.deadlocks);
}

async function seedFixture(prefix: string) {
  const db = getDb();
  const [owner] = await db.insert(users).values({
    email: `${prefix}-owner@slock.test`, name: `${prefix}-owner`, displayName: `${prefix}-owner`,
    passwordHash: "not-used-by-this-test", emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServerService(`${prefix} host`, `${prefix}-host`, owner!.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  await db.insert(featureFlags).values({
    key: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: false,
    randomizationUnit: "server", salt: "online-move-real-pg",
  }).onConflictDoNothing();
  await db.insert(featureFlagRules).values({
    flagKey: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, stage: "server", decision: "allow", values: [server.id],
  });
  // A member who reads (the mark-read cases): unread in every fixture channel and its thread, which they follow.
  const [reader] = await db.insert(users).values({
    email: `${prefix}-reader@slock.test`, name: `${prefix}-reader`, displayName: `${prefix}-reader`,
    passwordHash: "not-used-by-this-test", emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: reader!.id, role: "member" });
  const channel = async (name: string) => {
    const created = await createChannel(server.id, `${prefix}-${name}`, "online move", "channel");
    await addHuman(created.id, owner!.id);
    await addHuman(created.id, reader!.id);
    const parent = await createMessage(created.id, "user", owner!.id, "parent history");
    const thread = await getOrCreateThread(parent.id, owner!.id, "user");
    await createMessage(thread.id, "user", owner!.id, "thread history");
    await recordThreadFollow("user", reader!.id, thread.id, parent.id, "manual");
    return { channel: created, parent, thread };
  };
  return { owner: owner!, reader: reader!, server, channel };
}

test.skipIf(!REAL_PG_URL && !REAL_PG_REQUIRED)(
  "real PostgreSQL: an online start aborts cleanly on a held root, a cancel changes the route under the source row lock, threads started meanwhile are not missed, and the route is an index lookup",
  async () => {
    assert.ok(REAL_PG_URL, `${REAL_PG_URL_ENV} is required`);
    const databaseName = `slock_online_move_${process.pid}_${randomBytes(4).toString("hex")}`;
    const admin = new pg.Client({ connectionString: REAL_PG_URL, application_name: "online-move-admin" });
    let setupPool: pg.Pool | undefined;
    let observer: pg.Pool | undefined;
    let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${quoteIdentifier(databaseName)}`);
      const testUrl = databaseUrlFor(REAL_PG_URL, databaseName);
      setupPool = new pg.Pool({ connectionString: testUrl, application_name: "online-move-setup", max: 2 });
      await migrate(drizzle(setupPool, { schema }), { migrationsFolder: MIGRATIONS_FOLDER });
      await setupPool.end();
      setupPool = undefined;
      app = await startTestApp(testUrl, 0, { humanActivityMuteFlagDefaultEnabled: true });
      observer = new pg.Pool({ connectionString: testUrl, application_name: "online-move-observer", max: 2 });
      const f = await seedFixture(`online-move-${randomUUID().slice(0, 8)}`);
      // The real sequencer, as the routes run it (admission, then the inline drain), for the fixture's reader.
      const markRead = async (scopeId: string) => {
        const [latest] = await getDb().select({ seq: sql<string>`max(${messages.seq})::text` }).from(messages);
        return executeCompatibilityReadMutation({ serverId: f.server.id, principalId: f.reader.id, mutation: { kind: "row_read", scopeId, throughSeq: Number(latest!.seq) } });
      };
      const markAllRead = () => executeCompatibilityReadMutation({ serverId: f.server.id, principalId: f.reader.id, mutation: { kind: "global_read_all" } });
      const cancelAndDrain = async (jobId: string) => {
        await cancelChannelConversionJob(jobId);
        for (let batch = 0; batch < 20; batch += 1) {
          const result = await runOnlineMoveBatch(jobId);
          if (result.kind === "drained") return;
          assert.equal(result.kind, "moved", `reverse batch ${batch}`);
        }
        throw new Error("the reverse batches never drained");
      };

      // (a) A transaction holds the source row FOR KEY SHARE for longer than
      //     the start may wait (a mark-read, or anything resolving storage
      //     without the conversion lock). The start gives up after its
      //     lock_timeout and leaves the channel exactly as it was.
      {
        const fixture = await f.channel("held-root");
        const holder = await observer.connect();
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT id FROM channels WHERE id = $1 FOR KEY SHARE", [fixture.channel.id]);
          const startedAt = Date.now();
          await assert.rejects(
            settleWithin(startChannelToJointConversion({ serverId: f.server.id, sourceChannelId: fixture.channel.id, createdByUserId: f.owner.id }), "online start"),
            (error: unknown) => error instanceof ChannelConversionError && error.code === "channel_conversion_online_start_busy",
          );
          const elapsed = Date.now() - startedAt;
          assert.ok(elapsed >= 1_500 && elapsed < 6_000, `the start waited its lock_timeout and gave up (${elapsed}ms)`);
        } finally {
          await holder.query("ROLLBACK");
          holder.release();
        }
        assert.deepEqual(await getDb().select().from(channelConversionJobs).where(eq(channelConversionJobs.sourceChannelId, fixture.channel.id)), [], "no job");
        assert.deepEqual(await getDb().select().from(jointChannelServers)
          .where(inArray(jointChannelServers.localChannelId, [fixture.channel.id, fixture.thread.id])), [], "no joint rows");
        assert.deepEqual(await getDb().select({ id: channels.id }).from(channels).where(like(channels.name, "joint-storage-convert-%")), [], "no canonical channel");
        const [thread] = await getDb().select().from(channels).where(eq(channels.id, fixture.thread.id));
        assert.equal(thread!.parentMessageId, fixture.parent.id, "the thread is untouched");
        const [parent] = await getDb().select({ threadId: messages.threadId }).from(messages).where(eq(messages.id, fixture.parent.id));
        assert.equal(parent!.threadId, fixture.thread.id);
        assert.equal(await onlineMoveCanonicalForRoot(getDb(), fixture.channel.id), null);
        assert.equal(await getMessageStorageChannelIdWithExecutor(getDb(), fixture.channel.id), fixture.channel.id, "the route is unchanged");
        // Nothing left behind: a start without the conflicting lock succeeds.
        const job = await startChannelToJointConversion({ serverId: f.server.id, sourceChannelId: fixture.channel.id, createdByUserId: f.owner.id });
        assert.equal(job.phase, "online_prepare_threads");
      }

      // (b) Cancel: the route goes back to the source only in the cancel's
      //     final transaction, under the source row's FOR UPDATE. While a
      //     writer holds the row FOR KEY SHARE (resolving its storage: the
      //     online route), the final transaction gives up (busy, nothing
      //     changed); once the writer committed, it restores the source.
      {
        const fixture = await f.channel("cancel");
        const job = await startOnlineMoveWithThreadsPrepared({ serverId: f.server.id, sourceChannelId: fixture.channel.id, createdByUserId: f.owner.id });
        assert.equal(job.phase, "online_move");
        await cancelAndDrain(job.id);
        const writerResolved = gate();
        const releaseWriter = gate();
        const writer = getDb().transaction(async (tx) => {
          const storage = await lockAndResolveMessageStorage(tx, fixture.channel.id);
          writerResolved.open();
          await releaseWriter.opened;
          return storage;
        });
        void writer.catch(() => {});
        try {
          await settleWithin(writerResolved.opened, "writer resolving its storage");
          assert.equal(await settleWithin(finishOnlineMoveCancel(job.id), "final transaction behind the writer"), "busy");
          const [during] = await getDb().select({ phase: channelConversionJobs.phase }).from(channelConversionJobs).where(eq(channelConversionJobs.id, job.id));
          assert.equal(during!.phase, "online_cancel", "the route did not change under the writer");
          releaseWriter.open();
          assert.equal(await settleWithin(writer, "writer"), job.canonicalChannelId, "the writer stores in the route it resolved under its lock");
          assert.equal(await settleWithin(finishOnlineMoveCancel(job.id), "final transaction"), "canceled");
        } finally {
          releaseWriter.open();
          await settleWithin(writer.catch(() => undefined), "writer cleanup");
        }
        assert.equal(await getDb().transaction((tx) => lockAndResolveMessageStorage(tx, fixture.channel.id)), fixture.channel.id, "after the cancel, the route is the source");
      }

      // (d) A thread started while a start runs is not missed. The thread's
      //     creator takes the root row FOR KEY SHARE first: here it holds it
      //     while it waits on its parent message (another connection holds
      //     that row), so the start's FOR UPDATE on the root waits for it;
      //     once the thread commits (a plain one: no move yet), the start
      //     commits without touching it, and online_prepare_threads turns it
      //     joint like every other thread.
      {
        const fixture = await f.channel("thread-vs-start");
        const parent = await createMessage(fixture.channel.id, "user", f.owner.id, "parent of a racing thread");
        const holder = await observer.connect();
        let creator: Promise<{ id: string }> | undefined;
        let start: ReturnType<typeof startChannelToJointConversion> | undefined;
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT id FROM messages WHERE id = $1 FOR UPDATE", [parent.id]);
          creator = getOrCreateThreadForChannel(fixture.channel.id, parent.id, f.owner.id, "user");
          void creator.catch(() => {});
          await waitUntilAnyBlocked(observer, "the thread creator");
          let startSettled = false;
          start = startChannelToJointConversion({ serverId: f.server.id, sourceChannelId: fixture.channel.id, createdByUserId: f.owner.id });
          void start.then(() => { startSettled = true; }, () => { startSettled = true; });
          await waitUntilBlockedCount(observer, 2, "the start behind the thread creator");
          assert.equal(startSettled, false, "the start waits for the thread's transaction");
          await holder.query("ROLLBACK");
          const thread = await settleWithin(creator, "thread creator");
          const job = await settleWithin(start, "start after the thread committed");
          assert.equal(job.phase, "online_prepare_threads");
          assert.equal((await prepareOnlineMoveThreads(job.id)).phase, "online_move");
          const [local] = await getDb().select().from(channels).where(eq(channels.id, thread.id));
          assert.equal(local!.parentMessageId, null, "the racing thread became the host's projection");
          const [projection] = await getDb().select().from(jointChannelServers).where(eq(jointChannelServers.localChannelId, thread.id));
          assert.ok(projection, "the racing thread has its joint rows");
          const [parentAfter] = await getDb().select({ threadId: messages.threadId }).from(messages).where(eq(messages.id, parent.id));
          assert.notEqual(parentAfter!.threadId, thread.id, "the parent points at the canonical thread");
        } finally {
          await holder.query("ROLLBACK").catch(() => undefined);
          holder.release();
          if (creator) await settleWithin(creator.catch(() => undefined), "creator cleanup");
          if (start) await settleWithin(start.catch(() => undefined), "start cleanup");
        }
      }

      // (e) A thread started while a cancel runs is not missed either: made
      //     joint under the root's FOR KEY SHARE (the route is canonical until
      //     the final transaction). The final transaction takes the root FOR
      //     UPDATE last, waiting at most 500 ms: it answers busy and changes
      //     nothing while the thread's transaction holds the root; once that
      //     committed, it restores the thread with the others.
      {
        const fixture = await f.channel("thread-vs-cancel");
        const parent = await createMessage(fixture.channel.id, "user", f.owner.id, "parent of a thread racing the cancel");
        const job = await startOnlineMoveWithThreadsPrepared({ serverId: f.server.id, sourceChannelId: fixture.channel.id, createdByUserId: f.owner.id });
        assert.equal(job.phase, "online_move");
        await cancelAndDrain(job.id);
        const holder = await observer.connect();
        let creator: Promise<{ id: string; canonicalThreadChannelId: string }> | undefined;
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT id FROM messages WHERE id = $1 FOR UPDATE", [parent.id]);
          creator = getOrCreateThreadForChannel(fixture.channel.id, parent.id, f.owner.id, "user");
          void creator.catch(() => {});
          await waitUntilAnyBlocked(observer, "the thread creator");
          assert.equal(await settleWithin(finishOnlineMoveCancel(job.id), "final transaction behind the thread creator"), "busy",
            "the final transaction gives up on the root the thread's transaction holds");
          const [still] = await getDb().select({ phase: channelConversionJobs.phase }).from(channelConversionJobs).where(eq(channelConversionJobs.id, job.id));
          assert.equal(still!.phase, "online_cancel", "a final transaction that gave up changed nothing");
          await holder.query("ROLLBACK");
          const thread = await settleWithin(creator, "thread creator");
          assert.notEqual(thread.id, thread.canonicalThreadChannelId, "made joint: the route was still canonical");
          assert.equal(await settleWithin(finishOnlineMoveCancel(job.id), "final transaction"), "canceled");
          const [local] = await getDb().select().from(channels).where(eq(channels.id, thread.id));
          assert.equal(local!.parentMessageId, parent.id, "the cancel restored the racing thread");
          assert.deepEqual(await getDb().select().from(channels).where(eq(channels.id, thread.canonicalThreadChannelId)), []);
          assert.deepEqual(await getDb().select().from(jointChannelServers).where(eq(jointChannelServers.localChannelId, thread.id)), []);
        } finally {
          await holder.query("ROLLBACK").catch(() => undefined);
          holder.release();
          if (creator) await settleWithin(creator.catch(() => undefined), "creator cleanup");
        }
      }

      // (f) The real mark-read (readMutationSequencer) against the online
      //     start, in both of the readers' lock orders. Read mutations take no
      //     conversion lock: one thread's read locks the thread FOR KEY SHARE,
      //     then its parent channel; a whole-scope read (global_read_all)
      //     locks the roots, then the threads. A third connection holds a row
      //     to line the two up; then it lets go. The start holds the source
      //     FOR UPDATE and no thread at all (online_prepare_threads pairs them
      //     later): no deadlock in either order (pg_stat_database.deadlocks unchanged).
      const deadlocksBefore = await deadlocks(observer);
      {
        // Thread first: the start queues for the root, then the read takes
        // the thread and queues for the root behind it.
        const fixture = await f.channel("read-vs-start-thread-first");
        const holder = await observer.connect();
        let start: ReturnType<typeof startChannelToJointConversion> | undefined;
        let read: Promise<unknown> | undefined;
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT id FROM channels WHERE id = $1 FOR UPDATE", [fixture.channel.id]);
          start = startChannelToJointConversion({ serverId: f.server.id, sourceChannelId: fixture.channel.id, createdByUserId: f.owner.id });
          void start.catch(() => {});
          await waitUntilBlockedCount(observer, 1, "the start behind the held root");
          read = markRead(fixture.thread.id);
          void read.catch(() => {});
          await waitUntilBlockedCount(observer, 2, "the thread's read behind the held root");
          await holder.query("ROLLBACK");
          assert.equal((await settleWithin(start, "start")).phase, "online_prepare_threads");
          await settleWithin(read, "thread read");
        } finally {
          await holder.query("ROLLBACK").catch(() => undefined);
          holder.release();
          if (start) await settleWithin(start.catch(() => undefined), "start cleanup");
          if (read) await settleWithin(read.catch(() => undefined), "read cleanup");
        }
      }
      {
        // Root first: a whole-scope read holds the root and queues for the
        // thread; the start queues for the root behind it.
        const fixture = await f.channel("read-vs-start-root-first");
        const holder = await observer.connect();
        let start: ReturnType<typeof startChannelToJointConversion> | undefined;
        let read: Promise<unknown> | undefined;
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT id FROM channels WHERE id = $1 FOR UPDATE", [fixture.thread.id]);
          read = markAllRead();
          void read.catch(() => {});
          await waitUntilBlockedCount(observer, 1, "the whole-scope read behind the held thread");
          start = startChannelToJointConversion({ serverId: f.server.id, sourceChannelId: fixture.channel.id, createdByUserId: f.owner.id });
          void start.catch(() => {});
          await waitUntilBlockedCount(observer, 2, "the start behind the read");
          await holder.query("ROLLBACK");
          await settleWithin(read, "whole-scope read");
          assert.equal((await settleWithin(start, "start")).phase, "online_prepare_threads");
        } finally {
          await holder.query("ROLLBACK").catch(() => undefined);
          holder.release();
          if (start) await settleWithin(start.catch(() => undefined), "start cleanup");
          if (read) await settleWithin(read.catch(() => undefined), "read cleanup");
        }
      }

      // (g) The real mark-read against the online cancel's final transaction,
      //     both orders. It takes its rows in the thread reader's order and the
      //     source last: a thread's read is never waiting on it. A whole-scope
      //     read holding the root makes it give up (busy, nothing changed)
      //     within 500 ms, and a later one goes through.
      {
        const fixture = await f.channel("read-vs-cancel-thread-first");
        const job = await startOnlineMoveWithThreadsPrepared({ serverId: f.server.id, sourceChannelId: fixture.channel.id, createdByUserId: f.owner.id });
        await cancelAndDrain(job.id);
        const holder = await observer.connect();
        let read: Promise<unknown> | undefined;
        let finish: Promise<string> | undefined;
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT id FROM channels WHERE id = $1 FOR UPDATE", [fixture.channel.id]);
          read = markRead(fixture.thread.id);
          void read.catch(() => {});
          await waitUntilBlockedCount(observer, 1, "the thread's read behind the held root (holding the thread's rows)");
          finish = finishOnlineMoveCancel(job.id);
          void finish.catch(() => {});
          await waitUntilBlockedCount(observer, 2, "the final transaction behind the thread's read");
          await holder.query("ROLLBACK");
          await settleWithin(read, "thread read");
          assert.equal(await settleWithin(finish, "final transaction"), "canceled");
        } finally {
          await holder.query("ROLLBACK").catch(() => undefined);
          holder.release();
          if (read) await settleWithin(read.catch(() => undefined), "read cleanup");
          if (finish) await settleWithin(finish.catch(() => undefined), "final cleanup");
        }
      }
      {
        const fixture = await f.channel("read-vs-cancel-root-first");
        const job = await startOnlineMoveWithThreadsPrepared({ serverId: f.server.id, sourceChannelId: fixture.channel.id, createdByUserId: f.owner.id });
        await cancelAndDrain(job.id);
        const holder = await observer.connect();
        let read: Promise<unknown> | undefined;
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT id FROM channels WHERE id = $1 FOR UPDATE", [fixture.thread.id]);
          read = markAllRead();
          void read.catch(() => {});
          await waitUntilBlockedCount(observer, 1, "the whole-scope read behind the held thread (holding the root)");
          assert.equal(await settleWithin(finishOnlineMoveCancel(job.id), "final transaction behind the read"), "busy",
            "the final transaction, not the reader, gives up");
          await holder.query("ROLLBACK");
          await settleWithin(read, "whole-scope read");
        } finally {
          await holder.query("ROLLBACK").catch(() => undefined);
          holder.release();
          if (read) await settleWithin(read.catch(() => undefined), "read cleanup");
        }
        const [still] = await getDb().select({ phase: channelConversionJobs.phase }).from(channelConversionJobs).where(eq(channelConversionJobs.id, job.id));
        assert.equal(still!.phase, "online_cancel", "the final transaction that gave up changed nothing");
        assert.equal(await finishOnlineMoveCancel(job.id), "canceled", "and a later one goes through");
      }
      assert.equal(await deadlocks(observer), deadlocksBefore, "no deadlock in any of the mark-read interleavings");

      // (h) A thread on a message sent during the move, started as a cancel
      //     commits: the creator read the parent in the canonical channel
      //     before the cancel moved it back. Under its locks it reads the
      //     parent again and starts over, making a plain thread on the host,
      //     not one on the storage server.
      {
        const fixture = await f.channel("thread-vs-cancel-moved-parent");
        const job = await startChannelToJointConversion({ serverId: f.server.id, sourceChannelId: fixture.channel.id, createdByUserId: f.owner.id });
        const canonicalId = job.canonicalChannelId!;
        const moved = await createMessage(canonicalId, "user", f.owner.id, "sent during the move");
        const other = await createMessage(canonicalId, "user", f.owner.id, "also sent during the move");
        await cancelChannelConversionJob(job.id);
        const holder = await observer.connect();
        let finish: Promise<string> | undefined;
        let creator: Promise<{ id: string; serverId: string }> | undefined;
        try {
          // Hold the final transaction after it took the root FOR UPDATE: it
          // waits to move `other` back (it drains both: no batch ran).
          await holder.query("BEGIN");
          await holder.query("SELECT 1 FROM messages WHERE id = $1 FOR SHARE", [other.id]);
          finish = finishOnlineMoveCancel(job.id);
          void finish.catch(() => {});
          await waitUntilBlockedCount(observer, 1, "the final transaction holding the root");
          creator = getOrCreateThread(moved.id, f.owner.id, "user");
          void creator.catch(() => {});
          await waitUntilBlockedCount(observer, 2, "the thread creator behind the final transaction");
          await holder.query("ROLLBACK");
          assert.equal(await settleWithin(finish, "final transaction"), "canceled");
          const thread = await settleWithin(creator, "thread creator");
          assert.equal(thread.serverId, f.server.id, "a plain thread on the host server");
          const [row] = await getDb().select().from(channels).where(eq(channels.id, thread.id));
          assert.equal(row!.serverId, f.server.id);
          assert.equal(row!.parentMessageId, moved.id);
          assert.equal(row!.parentChannelId, fixture.channel.id, "under the source, where the cancel moved its parent");
          assert.deepEqual(await getDb().select().from(jointChannelServers).where(eq(jointChannelServers.localChannelId, thread.id)), []);
        } finally {
          await holder.query("ROLLBACK").catch(() => undefined);
          holder.release();
          if (finish) await settleWithin(finish.catch(() => undefined), "final cleanup");
          if (creator) await settleWithin(creator.catch(() => undefined), "creator cleanup");
        }
      }

      // (i) Ray's invariant (online_prepare_threads): a thread's projection
      //     commits in the same transaction as its route switch, so no reader
      //     ever sees a canonical reply (or a parent pointing at a canonical
      //     thread) without the thread's mapping. Writers reply in every
      //     thread through the real writer path while the batches (3 threads
      //     each) run; a reader on another connection checks the invariant
      //     in one statement (one snapshot) over and over. Every write
      //     succeeds: before its thread's batch it is stored locally, after
      //     it canonically, never refused across it.
      {
        const fixture = await f.channel("invariant");
        const threadIds = [fixture.thread.id];
        for (let index = 0; index < 11; index += 1) {
          const parent = await createMessage(fixture.channel.id, "user", f.owner.id, `parent ${index}`);
          const thread = await getOrCreateThread(parent.id, f.owner.id, "user");
          await createMessage(thread.id, "user", f.owner.id, `history ${index}`);
          threadIds.push(thread.id);
        }
        setOnlineThreadsBatchSizeForTest(3);
        try {
          const job = await startChannelToJointConversion({ serverId: f.server.id, sourceChannelId: fixture.channel.id, createdByUserId: f.owner.id });
          assert.equal(job.phase, "online_prepare_threads");
          let preparing = true;
          let checks = 0;
          let canonicalRepliesSeen = 0;
          const reader = (async () => {
            while (preparing) {
              const result: pg.QueryResult<{ orphans: number; canonical_replies: number }> = await observer!.query<{ orphans: number; canonical_replies: number }>(`
                WITH canonical_thread AS (
                  SELECT thread.id, (EXISTS (
                    SELECT 1 FROM joint_channels authority
                      JOIN joint_channel_servers projection ON projection.joint_channel_id = authority.id
                       AND projection.server_id = $2::uuid AND projection.status = 'active'
                     WHERE authority.canonical_channel_id = thread.id)) AS mapped
                    FROM channels thread
                    JOIN servers storage ON storage.id = thread.server_id AND storage.kind = 'joint_storage'
                    JOIN messages parent ON parent.id = thread.parent_message_id AND parent.channel_id = $1::uuid
                   WHERE thread.type = 'thread')
                SELECT
                  ((SELECT count(*) FROM messages reply JOIN canonical_thread ON canonical_thread.id = reply.channel_id WHERE NOT canonical_thread.mapped)
                   + (SELECT count(*) FROM messages parent JOIN canonical_thread ON canonical_thread.id::text = parent.thread_id WHERE parent.channel_id = $1::uuid AND NOT canonical_thread.mapped))::int AS orphans,
                  (SELECT count(*) FROM messages reply JOIN canonical_thread ON canonical_thread.id = reply.channel_id)::int AS canonical_replies`,
                [fixture.channel.id, f.server.id]);
              assert.equal(result.rows[0]!.orphans, 0, "a canonical reply or parent pointer without its thread's mapping");
              canonicalRepliesSeen = Math.max(canonicalRepliesSeen, result.rows[0]!.canonical_replies);
              checks += 1;
              await new Promise((resolve) => setTimeout(resolve, 1));
            }
          })();
          const writes: Array<{ id: string; threadId: string }> = [];
          const writer = (async () => {
            for (let round = 0; preparing && round < 200; round += 1) {
              const threadId = threadIds[round % threadIds.length]!;
              const message = await createMessage(threadId, "user", f.owner.id, `reply during the phase ${round}`);
              writes.push({ id: message.id, threadId });
              await new Promise((resolve) => setTimeout(resolve, 1));
            }
          })();
          const batches = (async () => {
            try {
              for (let attempt = 0; attempt < 200; attempt += 1) {
                const result = await runOnlineMoveBatch(job.id);
                if (result.kind === "prepared_all") return;
                // Keep the check from being vacuous without depending on
                // timing: once a batch paired threads, hold the next batch
                // until the writer replied in a paired thread and the reader
                // saw that canonical reply (the batches alone can finish
                // before either got there, staging run 45067033737).
                if (result.kind === "prepared" && result.subConversations > 0 && canonicalRepliesSeen === 0) {
                  for (let wait = 0; canonicalRepliesSeen === 0; wait += 1) {
                    if (wait >= 2_000) throw new Error("the reader never saw a canonical reply after a batch paired threads");
                    await new Promise((resolve) => setTimeout(resolve, 5));
                  }
                }
                await new Promise((resolve) => setTimeout(resolve, 5));
              }
              throw new Error("online_prepare_threads did not finish");
            } finally {
              preparing = false;
            }
          })();
          await settleWithin(Promise.all([batches, writer, reader]), "batches, writer and reader together", 60_000);
          assert.ok(checks > 5, `the reader checked during the phase (${checks})`);
          assert.ok(canonicalRepliesSeen > 0, "the reader saw canonical replies (the check is not vacuous)");
          assert.ok(writes.length > 0, "the writer wrote during the phase");
          const moved = await prepareOnlineMoveThreads(job.id);
          assert.equal(moved.phase, "online_move");
          assert.equal(moved.progress.threadsPrepared, threadIds.length);
          for (const write of writes) {
            const [row] = await getDb().select({ channelId: messages.channelId }).from(messages).where(eq(messages.id, write.id));
            assert.ok(row, "every write is stored");
          }
        } finally {
          setOnlineThreadsBatchSizeForTest(null);
        }
      }

      // (j) Lock order: a writer replying in a thread while its batch pairs
      //     it, both ways round. The batch holds the source FOR KEY SHARE and
      //     its threads FOR UPDATE; a writer holds the thread FOR KEY SHARE
      //     while it resolves its storage and inserts. (j1) The batch first:
      //     the writer queues on the thread and, once the batch commits,
      //     stores canonically. (j2) The writer first (it resolved the local
      //     thread and has not committed): the batch skips that thread (SKIP
      //     LOCKED, Tenny be50147f) and pairs the channel's other thread at
      //     once, without waiting on the writer, and does not end the phase;
      //     the writer commits locally, and the next batch pairs the thread;
      //     the mover moves the reply later. No deadlock either way.
      {
        const deadlocksBeforeJ = await deadlocks(observer);
        const first = await f.channel("writer-vs-batch-batch-first");
        const firstJob = await startChannelToJointConversion({ serverId: f.server.id, sourceChannelId: first.channel.id, createdByUserId: f.owner.id });
        const paused = gate();
        const release = gate();
        setBeforeOnlineThreadsBatchCommitForTest(async () => { paused.open(); await release.opened; });
        let batch: ReturnType<typeof runOnlineMoveBatch> | undefined;
        let write: ReturnType<typeof createMessage> | undefined;
        try {
          batch = runOnlineMoveBatch(firstJob.id);
          void batch.catch(() => {});
          await settleWithin(paused.opened, "the batch holding the thread before its commit");
          write = createMessage(first.thread.id, "user", f.owner.id, "reply while the batch pairs the thread");
          void write.catch(() => {});
          await waitUntilAnyBlocked(observer, "the writer behind the batch's thread lock");
          release.open();
          assert.equal((await settleWithin(batch, "batch")).kind, "prepared_all");
          const written = await settleWithin(write, "writer after the batch");
          const [projection] = await getDb().select({ canonicalId: jointChannels.canonicalChannelId }).from(jointChannelServers)
            .innerJoin(jointChannels, eq(jointChannels.id, jointChannelServers.jointChannelId))
            .where(eq(jointChannelServers.localChannelId, first.thread.id));
          assert.ok(projection, "the batch paired the thread");
          const [row] = await getDb().select({ channelId: messages.channelId }).from(messages).where(eq(messages.id, written.id));
          assert.equal(row!.channelId, projection.canonicalId, "the reply resolved after the batch: canonical");
        } finally {
          setBeforeOnlineThreadsBatchCommitForTest(null);
          release.open();
          if (batch) await settleWithin(batch.catch(() => undefined), "batch cleanup");
          if (write) await settleWithin(write.catch(() => undefined), "writer cleanup");
        }

        const second = await f.channel("writer-vs-batch-writer-first");
        // A second thread in the same channel, which nobody holds.
        const otherParent = await createMessage(second.channel.id, "user", f.owner.id, "another parent");
        const otherThread = await getOrCreateThread(otherParent.id, f.owner.id, "user");
        const secondJob = await startChannelToJointConversion({ serverId: f.server.id, sourceChannelId: second.channel.id, createdByUserId: f.owner.id });
        const resolved = gate();
        const letCommit = gate();
        const writer = withChannelWriterFence(second.thread.id, async (tx) => {
          const storage = await lockAndResolveMessageStorage(tx, second.thread.id);
          resolved.open();
          await letCommit.opened;
          const [row] = await tx.insert(messages).values({ channelId: storage, senderType: "user", senderId: f.owner.id, content: "reply resolved before the batch" }).returning({ id: messages.id, channelId: messages.channelId });
          return row!;
        });
        void writer.catch(() => {});
        try {
          await settleWithin(resolved.opened, "the writer resolving its storage");
          const startedAt = Date.now();
          assert.equal((await settleWithin(runOnlineMoveBatch(secondJob.id), "batch beside the writer")).kind, "prepared", "the batch pairs what it can and does not end the phase");
          assert.ok(Date.now() - startedAt < 900, `no wait on the writer's thread (${Date.now() - startedAt} ms, lock_timeout is 1 s)`);
          assert.deepEqual(await getDb().select().from(jointChannelServers).where(eq(jointChannelServers.localChannelId, second.thread.id)), [], "the held thread is skipped");
          assert.equal((await getDb().select().from(jointChannelServers).where(eq(jointChannelServers.localChannelId, otherThread.id))).length, 1, "the other thread is paired at once");
          assert.equal((await getChannelConversionJob(secondJob.id))!.phase, "online_prepare_threads", "the phase waits for the skipped thread");
          letCommit.open();
          const written = await settleWithin(writer, "writer");
          assert.equal(written.channelId, second.thread.id, "resolved before the batch: the local thread");
        } finally {
          letCommit.open();
          await settleWithin(writer.catch(() => undefined), "writer cleanup");
        }
        assert.equal((await prepareOnlineMoveThreads(secondJob.id)).phase, "online_move", "the next batch pairs the thread");
        assert.equal(await deadlocks(observer), deadlocksBeforeJ, "no deadlock between writers and the batches");
      }

      // (c) The route predicate is an index lookup (planner told to avoid a
      //     sequential scan: the table is tiny here). Both indexes that can
      //     serve it do: idx_channel_conversion_jobs_phase (phase =
      //     'online_move': only in-flight online moves hold that phase) and
      //     the partial unique idx_channel_conversion_jobs_active_source (one
      //     active job per source), shown with the first dropped in a
      //     rolled-back transaction.
      {
        const explain = async (dropPhaseIndex: boolean) => {
          let plan = "";
          await getDb().transaction(async (tx) => {
            await tx.execute(sql`SET LOCAL enable_seqscan = off`);
            if (dropPhaseIndex) await tx.execute(sql`DROP INDEX idx_channel_conversion_jobs_phase`);
            const explained = await tx.execute(sql`EXPLAIN ${onlineMoveJobsSql(sql`ARRAY[${randomUUID()}::uuid]`)}`);
            plan = explained.rows.map((row) => String((row as Record<string, unknown>)["QUERY PLAN"])).join("\n");
            tx.rollback();
          }).catch((error: unknown) => {
            if (!(error instanceof Error && /rollback/i.test(error.message))) throw error;
          });
          return plan;
        };
        const plan = await explain(false);
        const activeSourcePlan = await explain(true);
        const explainSql = async (statement: ReturnType<typeof sql>) => {
          let text = "";
          await getDb().transaction(async (tx) => {
            await tx.execute(sql`SET LOCAL enable_seqscan = off`);
            const explained = await tx.execute(sql`EXPLAIN ${statement}`);
            text = explained.rows.map((row) => String((row as Record<string, unknown>)["QUERY PLAN"])).join("\n");
          });
          return text;
        };
        // The pair lookup (source or canonical) and the canonical-id check
        // (lockJointTaskWriteAuthority) read the phase index too.
        const pairPlan = await explainSql(onlineMovePairSql(sql`${randomUUID()}::uuid`));
        const canonicalPlan = await explainSql(sql`SELECT ${isOnlineMoveCanonicalSql(sql`${randomUUID()}::uuid`)}`);
        console.log(`[online move pair EXPLAIN]\n${pairPlan}\n[online move canonical check EXPLAIN]\n${canonicalPlan}`);
        // The joint thread projection lookup (every thread send's route, every
        // joint thread read) with the online-move COALESCE in its parent-joint
        // join, for a joint thread outside any online move: the jobs probe is a
        // phase-index scan per row, which finds nothing.
        const projectionThread = await f.channel("projection-explain");
        await startOnlineMoveWithThreadsPrepared({ serverId: f.server.id, sourceChannelId: projectionThread.channel.id, createdByUserId: f.owner.id });
        const built = jointThreadProjectionRowsQuery({ localThreadChannelId: projectionThread.thread.id }).toSQL();
        // Same planner setting as the other plans here, on one connection: with
        // a row or two in channel_conversion_jobs a sequential scan is cheaper,
        // and the planner took it once (staging run 45744337865, #triage:#640).
        const projectionClient = await observer.connect();
        let projectionPlan: string;
        try {
          await projectionClient.query("BEGIN");
          await projectionClient.query("SET LOCAL enable_seqscan = off");
          projectionPlan = (await projectionClient.query(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) ${built.sql}`, built.params as unknown[]))
            .rows.map((row) => String((row as Record<string, unknown>)["QUERY PLAN"])).join("\n");
        } finally {
          try {
            await projectionClient.query("ROLLBACK");
          } finally {
            projectionClient.release();
          }
        }
        console.log(`[joint thread projection lookup EXPLAIN ANALYZE, a thread in an online move]\n${projectionPlan}`);
        // The jobs probe reads an index of the in-flight jobs (the phase index, or the active-source partial one), never the table.
        assert.match(projectionPlan, /idx_channel_conversion_jobs_(phase|active_source)/, "the online-move probe reads an index");
        assert.doesNotMatch(projectionPlan, /Seq Scan on channel_conversion_jobs/);
        for (const [label, text] of [["pair", pairPlan], ["canonical check", canonicalPlan]] as const) {
          assert.match(text, /idx_channel_conversion_jobs_(phase|active_source)/, `${label} reads an index of in-flight jobs`);
          assert.doesNotMatch(text, /Seq Scan/, `${label} never scans the table`);
        }
        console.log(`[online move route EXPLAIN]\n${plan}\n[without idx_channel_conversion_jobs_phase]\n${activeSourcePlan}`);
        assert.match(plan, /Index (Only )?Scan|Bitmap Index Scan/);
        assert.doesNotMatch(plan, /Seq Scan/);
        assert.match(activeSourcePlan, /idx_channel_conversion_jobs_active_source/);
        assert.doesNotMatch(activeSourcePlan, /Seq Scan/);
      }
    } finally {
      if (app) await app.close();
      if (observer) await observer.end();
      if (setupPool) await setupPool.end();
      try {
        await admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(databaseName)}`);
      } finally {
        await admin.end();
      }
    }
  },
);

