import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb } from "../db/index";
import {
  channelConversionPhaseLedger, channels, featureFlagRules, featureFlags, jointChannels, jointChannelServers, messages,
  servers as serversTable, tasks, users,
} from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash } from "../test/integration/credentials";
import { runOnlineMoveBatch, setOnlineThreadsBatchSizeForTest } from "./channelConversionOnlineMover";
import { setOnlineMoveStepObserverForTest } from "./channelConversionPreparation";
import { cancelChannelConversionJob, getChannelConversionJob, runOnlineMoveJob, startChannelToJointConversion } from "./channelConversionService";
import { addHuman, createChannel, getMessageStorageChannelIdWithExecutor, getOrCreateThread, getOrCreateThreadForChannel } from "./channelService";
import { CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY } from "./featureFlagService";
import { createMessage } from "./messageService";
import { createServer as createServerService } from "./serverService";
import { createTaskConversationsInTransaction } from "./taskConversationService";

// online_prepare_threads (#wg-rbac:#114, PR (b)): the online start pairs only
// the channel itself; the mover's batches pair the source's threads and task
// conversations (a canonical copy, the local projection and the route switch
// in one commit each), then set online_move. Lock order and Ray's invariant
// on a real Postgres: channelConversionOnlineMove.realPg.test.ts (i), (j).

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

async function seedUser(email: string, name: string) {
  const [user] = await getDb().insert(users).values({
    email, name, displayName: name, passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

/** A channel with `threadCount` threads (one reply each) and `taskConversationCount` tasks with a conversation (one reply each). */
async function seed(prefix: string, threadCount: number, taskConversationCount: number) {
  const owner = await seedUser(`${prefix}-owner@slock.test`, `${prefix}-owner`);
  const server = await createServerService(`${prefix} host`, `${prefix}-host`, owner.id);
  await getDb().update(serversTable).set({ plan: "founder" }).where(eq(serversTable.id, server.id));
  await getDb().insert(featureFlags).values({
    key: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: false, randomizationUnit: "server", salt: "online-move",
  }).onConflictDoNothing();
  await getDb().insert(featureFlagRules).values({
    flagKey: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, stage: "server", decision: "allow", values: [server.id],
  });
  const channel = await createChannel(server.id, `${prefix}-room`, "prepare threads", "channel");
  await addHuman(channel.id, owner.id);
  const threads: Array<{ id: string; parentId: string; replyId: string }> = [];
  for (let index = 0; index < threadCount; index += 1) {
    const parent = await createMessage(channel.id, "user", owner.id, `parent ${index}`);
    const thread = await getOrCreateThread(parent.id, owner.id, "user");
    const reply = await createMessage(thread.id, "user", owner.id, `reply ${index}`);
    threads.push({ id: thread.id, parentId: parent.id, replyId: reply.id });
  }
  const taskConversations: Array<{ id: string; taskId: string; replyId: string }> = [];
  for (let index = 0; index < taskConversationCount; index += 1) {
    const [task] = await getDb().insert(tasks).values({
      channelId: channel.id, taskNumber: index + 1, title: `task ${index}`, createdByType: "user", createdById: owner.id,
    }).returning();
    const created = await createTaskConversationsInTransaction(getDb(), {
      tasks: [{ id: task!.id, channelId: channel.id }],
      storageChannel: { id: channel.id, serverId: server.id, type: "channel" },
      initiatingServerId: server.id,
      createdByUserId: owner.id,
    });
    const id = created.get(task!.id)!.canonicalChannelId;
    const reply = await createMessage(id, "user", owner.id, `task reply ${index}`);
    taskConversations.push({ id, taskId: task!.id, replyId: reply.id });
  }
  return { owner, server, channel, threads, taskConversations };
}

const start = (f: Awaited<ReturnType<typeof seed>>) =>
  startChannelToJointConversion({ serverId: f.server.id, sourceChannelId: f.channel.id, createdByUserId: f.owner.id });

async function channelOf(messageId: string) {
  const [row] = await getDb().select({ channelId: messages.channelId }).from(messages).where(eq(messages.id, messageId));
  return row?.channelId;
}

/** The host's active projections of these local channels: local id to canonical id. */
async function pairsOf(localIds: string[]) {
  const rows = await getDb().select({ localId: jointChannelServers.localChannelId, canonicalId: jointChannels.canonicalChannelId })
    .from(jointChannelServers).innerJoin(jointChannels, eq(jointChannels.id, jointChannelServers.jointChannelId))
    .where(and(inArray(jointChannelServers.localChannelId, localIds), eq(jointChannelServers.status, "active")));
  return new Map(rows.map((row) => [row.localId, row.canonicalId]));
}

/** One online_prepare_threads batch (or whatever the job's phase is), retried on a busy answer. */
async function oneBatch(jobId: string) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const result = await runOnlineMoveBatch(jobId);
    if (result.kind !== "busy") return result;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("the batch stayed busy");
}

/** Drives the job (mover, switch, cleanup) until it is no longer running. */
async function driveToEnd(jobId: string) {
  for (let pass = 0; pass < 100; pass += 1) {
    const job = await runOnlineMoveJob(jobId, { throttleMs: 0 });
    if (!job || job.status !== "running") return job!;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("the online move did not finish");
}

test("the start does no per-thread step and ends in online_prepare_threads; driving it pairs every thread and task conversation and moves everything", async ({ app: _app }) => {
  // More than one batch (128) of subconversations.
  const f = await seed(`prep-e2e-${randomUUID().slice(0, 8)}`, 131, 3);
  const steps: string[] = [];
  setOnlineMoveStepObserverForTest((step) => steps.push(step));
  let job;
  try {
    job = await start(f);
  } finally {
    setOnlineMoveStepObserverForTest(null);
  }
  assert.equal(job.phase, "online_prepare_threads");
  assert.equal(job.status, "running");
  assert.deepEqual(steps, [
    // The pre-job checks, each a step of the start's budget (timed, capped).
    "source_lookup", "lounge_check", "joint_admission", "active_job_check", "eligibility_check", "source_lock", "scope_size_check", "upload_check", "job_insert",
    "freeze_action_cards", "phase_commit",
    "prepare", "prepare_tasks", "high_water",
  ], "only the channel's own steps: no lock_subconversations, threads, task_conversations or projection_map");
  assert.equal(job.progress.threadsPrepared, 0);
  assert.equal(job.progress.threadProjectionMap, undefined, "no mapping in the job's progress");
  const localIds = [...f.threads.map((thread) => thread.id), ...f.taskConversations.map((conversation) => conversation.id)];
  assert.equal((await pairsOf(localIds)).size, 0, "the start pairs no thread and no task conversation");
  assert.equal(await getMessageStorageChannelIdWithExecutor(getDb(), f.channel.id), job.canonicalChannelId, "the parent route is canonical already");

  // Two batches pair the subconversations (128, then 6 and none left).
  assert.equal((await oneBatch(job.id)).kind, "prepared");
  const half = (await getChannelConversionJob(job.id))!;
  assert.equal(half.phase, "online_prepare_threads");
  assert.equal(half.progress.threadsPrepared, 128);
  assert.equal(typeof half.progress.threadCursor, "string");
  assert.equal((await oneBatch(job.id)).kind, "prepared_all");
  const prepared = (await getChannelConversionJob(job.id))!;
  assert.equal(prepared.phase, "online_move");
  assert.equal(prepared.progress.threadsPrepared, 134);
  assert.equal(prepared.progress.threadCursor, undefined, "the cursor is dropped once all are prepared");
  for (const id of localIds) assert.equal(JSON.stringify(prepared.progress).includes(id), false, "no subconversation id in the job's progress");

  const done = await driveToEnd(job.id);
  assert.equal(done.state, "succeeded", `${done.status}/${done.phase}`);
  const pairs = await pairsOf(localIds);
  assert.equal(pairs.size, localIds.length, "every thread and task conversation is paired");
  for (const thread of f.threads) {
    const canonicalId = pairs.get(thread.id)!;
    const [local] = await getDb().select({ parentMessageId: channels.parentMessageId }).from(channels).where(eq(channels.id, thread.id));
    assert.equal(local!.parentMessageId, null, "the local thread is the host's projection");
    const [parent] = await getDb().select({ threadId: messages.threadId, channelId: messages.channelId }).from(messages).where(eq(messages.id, thread.parentId));
    assert.equal(parent!.threadId, canonicalId, "the parent points at the canonical thread");
    assert.equal(parent!.channelId, job.canonicalChannelId, "the parent moved");
    assert.equal(await channelOf(thread.replyId), canonicalId, "the reply moved to the canonical thread");
  }
  for (const conversation of f.taskConversations) {
    const [task] = await getDb().select({ conversationChannelId: tasks.conversationChannelId, channelId: tasks.channelId }).from(tasks).where(eq(tasks.id, conversation.taskId));
    assert.equal(task!.conversationChannelId, pairs.get(conversation.id));
    assert.equal(task!.channelId, job.canonicalChannelId);
    assert.equal(await channelOf(conversation.replyId), pairs.get(conversation.id));
  }
  const left = await getDb().select({ id: messages.id }).from(messages).where(inArray(messages.channelId, [f.channel.id, ...localIds]));
  assert.deepEqual(left, [], "the source and its local faces hold nothing");
  const ledger = await getDb().select({ batchKey: channelConversionPhaseLedger.batchKey }).from(channelConversionPhaseLedger)
    .where(and(eq(channelConversionPhaseLedger.jobId, job.id), eq(channelConversionPhaseLedger.phase, "online_prepare_threads")));
  assert.deepEqual(ledger.map((row) => row.batchKey).sort(), ["prepared", "prepared_all", "threads:0", "threads:128"]);
});

test("during online_prepare_threads a reply to a thread not paired yet lands locally and moves later; after its batch it goes canonical", async ({ app: _app }) => {
  const f = await seed(`prep-reply-${randomUUID().slice(0, 8)}`, 3, 0);
  const [first, , last] = [...f.threads].sort((a, b) => a.id.localeCompare(b.id));
  setOnlineThreadsBatchSizeForTest(1);
  try {
    const job = await start(f);
    const early = await createMessage(first!.id, "user", f.owner.id, "before its batch");
    assert.equal(await channelOf(early.id), first!.id, "no pair yet: the local thread");
    assert.equal((await oneBatch(job.id)).kind, "prepared");
    const pairs = await pairsOf(f.threads.map((thread) => thread.id));
    assert.deepEqual([...pairs.keys()], [first!.id], "the batch paired the first thread in id order");
    const after = await createMessage(first!.id, "user", f.owner.id, "after its batch");
    assert.equal(await channelOf(after.id), pairs.get(first!.id), "paired: the canonical thread");
    const notYet = await createMessage(last!.id, "user", f.owner.id, "the last thread, not paired yet");
    assert.equal(await channelOf(notYet.id), last!.id, "still local");

    const done = await driveToEnd(job.id);
    assert.equal(done.state, "succeeded", `${done.status}/${done.phase}`);
    const finalPairs = await pairsOf(f.threads.map((thread) => thread.id));
    assert.equal(await channelOf(early.id), finalPairs.get(first!.id), "the early local reply was moved");
    assert.equal(await channelOf(after.id), finalPairs.get(first!.id));
    assert.equal(await channelOf(notYet.id), finalPairs.get(last!.id), "the local reply to the last thread was moved");
    const copies = await getDb().select({ id: messages.id }).from(messages).where(inArray(messages.content, ["before its batch", "after its batch", "the last thread, not paired yet"]));
    assert.equal(copies.length, 3, "each reply once");
  } finally {
    setOnlineThreadsBatchSizeForTest(null);
  }
});

test("a thread created during online_prepare_threads is paired once, and one without a pair sorting before the cursor is not skipped", async ({ app: _app }) => {
  const f = await seed(`prep-new-${randomUUID().slice(0, 8)}`, 2, 0);
  const oldMessage = await createMessage(f.channel.id, "user", f.owner.id, "old message, no thread yet");
  const plainParent = await createMessage(f.channel.id, "user", f.owner.id, "parent of a plain thread made behind the cursor");
  setOnlineThreadsBatchSizeForTest(1);
  try {
    const job = await start(f);
    // A thread opened during the phase gets its pair at once.
    const opened = await getOrCreateThreadForChannel(f.channel.id, oldMessage.id, f.owner.id, "user");
    assert.equal(opened.created, true);
    assert.equal((await pairsOf([opened.id])).get(opened.id), opened.canonicalThreadChannelId, "paired when it was created");
    assert.equal((await oneBatch(job.id)).kind, "prepared");
    const cursor = (await getChannelConversionJob(job.id))!.progress.threadCursor!;
    // A plain thread (no pair) whose id sorts before the cursor.
    let behindId = randomUUID();
    while (behindId >= cursor) behindId = randomUUID();
    await getDb().insert(channels).values({ id: behindId, serverId: f.server.id, name: `thread-${plainParent.id.slice(0, 8)}`, type: "thread", parentMessageId: plainParent.id });
    await getDb().update(messages).set({ threadId: behindId }).where(eq(messages.id, plainParent.id));

    let result;
    for (let batch = 0; batch < 10; batch += 1) {
      result = await oneBatch(job.id);
      if (result.kind === "prepared_all") break;
    }
    assert.equal(result!.kind, "prepared_all");
    const prepared = (await getChannelConversionJob(job.id))!;
    assert.equal(prepared.progress.threadsPrepared, 3, "the two old threads and the one behind the cursor; the opened one was not prepared again");
    const pairs = await pairsOf([...f.threads.map((thread) => thread.id), opened.id, behindId]);
    assert.equal(pairs.size, 4, "every thread paired, the one behind the cursor too");
    for (const parentId of [oldMessage.id, plainParent.id]) {
      const canonicalThreads = await getDb().select({ id: channels.id }).from(channels)
        .where(and(eq(channels.parentMessageId, parentId), eq(channels.type, "thread"), isNull(channels.deletedAt)));
      assert.equal(canonicalThreads.length, 1, "one canonical thread per parent");
    }
    const projections = await getDb().select({ id: jointChannelServers.jointChannelId }).from(jointChannelServers).where(eq(jointChannelServers.localChannelId, opened.id));
    assert.equal(projections.length, 1, "the opened thread has one projection, not two");
    const done = await driveToEnd(job.id);
    assert.equal(done.state, "succeeded", `${done.status}/${done.phase}`);
  } finally {
    setOnlineThreadsBatchSizeForTest(null);
  }
});

test("a cancel in the middle of online_prepare_threads restores the source exactly: paired and unpaired threads and task conversations", async ({ app: _app }) => {
  const f = await seed(`prep-cancel-${randomUUID().slice(0, 8)}`, 3, 2);
  const localIds = [...f.threads.map((thread) => thread.id), ...f.taskConversations.map((conversation) => conversation.id)];
  setOnlineThreadsBatchSizeForTest(2);
  try {
    const job = await start(f);
    const canonicalId = job.canonicalChannelId!;
    assert.equal((await oneBatch(job.id)).kind, "prepared");
    const pairs = await pairsOf(localIds);
    assert.equal(pairs.size, 2, "half way: two paired, three not");
    const replies: Array<{ id: string; localId: string }> = [];
    for (const localId of localIds) {
      const reply = await createMessage(localId, "user", f.owner.id, `during the phase ${localId}`);
      assert.equal(await channelOf(reply.id), pairs.get(localId) ?? localId, "canonical once paired, local before");
      replies.push({ id: reply.id, localId });
    }
    // A root message stored in canonical during the phase (as a send there is).
    const [rootSend] = await getDb().insert(messages).values({ channelId: canonicalId, senderType: "user", senderId: f.owner.id, content: "root during the phase" }).returning();

    assert.equal((await cancelChannelConversionJob(job.id)).phase, "online_cancel");
    const canceled = await driveToEnd(job.id);
    assert.equal(canceled.status, "canceled");
    assert.equal(canceled.phase, "done");
    assert.equal(await getMessageStorageChannelIdWithExecutor(getDb(), f.channel.id), f.channel.id, "the route is the source again");
    assert.equal((await pairsOf(localIds)).size, 0, "no projection is left");
    assert.deepEqual(await getDb().select().from(channels).where(inArray(channels.id, [canonicalId, ...pairs.values()])), [], "the canonical channel and the canonical copies are gone");
    for (const thread of f.threads) {
      const [local] = await getDb().select({ parentMessageId: channels.parentMessageId, parentChannelId: channels.parentChannelId }).from(channels).where(eq(channels.id, thread.id));
      assert.equal(local!.parentMessageId, thread.parentId, "the local thread has its parent");
      assert.equal(local!.parentChannelId, f.channel.id);
      const [parent] = await getDb().select({ threadId: messages.threadId, channelId: messages.channelId }).from(messages).where(eq(messages.id, thread.parentId));
      assert.deepEqual(parent, { threadId: thread.id, channelId: f.channel.id });
      assert.equal(await channelOf(thread.replyId), thread.id);
    }
    for (const conversation of f.taskConversations) {
      const [task] = await getDb().select({ conversationChannelId: tasks.conversationChannelId, channelId: tasks.channelId }).from(tasks).where(eq(tasks.id, conversation.taskId));
      assert.deepEqual(task, { conversationChannelId: conversation.id, channelId: f.channel.id }, "the task and its own conversation as before");
      const [local] = await getDb().select({ parentChannelId: channels.parentChannelId }).from(channels).where(eq(channels.id, conversation.id));
      assert.equal(local!.parentChannelId, f.channel.id);
      assert.equal(await channelOf(conversation.replyId), conversation.id);
    }
    for (const reply of replies) assert.equal(await channelOf(reply.id), reply.localId, "a reply sent during the phase is in its local conversation");
    assert.equal(await channelOf(rootSend!.id), f.channel.id, "a root message stored in canonical is back in the source");
    const strays = await getDb().execute(sql`SELECT count(*)::int AS count FROM ${jointChannels} WHERE created_by_server_id = ${f.server.id}`);
    assert.equal((strays.rows[0] as { count: number }).count, 0, "no joint record left");
  } finally {
    setOnlineThreadsBatchSizeForTest(null);
  }
});

test("the batch finds subconversations by parent_channel_id, and one the exhaustive scope sees but that selection misses fails the batch instead of ending the phase without it", async ({ app: _app }) => {
  // Ray 9f19f946: the batch selects by the subconversation's own
  // parent_channel_id (its cost is this channel's, not the server's threads);
  // the exhaustive scope (by parent message, by task) decides when the phase
  // may end. A thread's parent_channel_id is enforced by trigger (0297: always
  // its parent message's channel). A task conversation's is derived only when
  // NULL (0423: a joint projection may name another channel), so it is the
  // one that could drift; it must then fail the batch, not be left unpaired.
  const f = await seed(`by-parent-${randomUUID().slice(0, 8)}`, 2, 2);
  const elsewhere = await createChannel(f.server.id, `${f.channel.name}-elsewhere`, "another channel", "channel");
  const job = await start(f);
  const [drifted, kept] = f.taskConversations;
  await getDb().update(channels).set({ parentChannelId: elsewhere.id }).where(eq(channels.id, drifted!.id));
  setOnlineThreadsBatchSizeForTest(1);
  try {
    // Batches pair everything the selection sees: both threads and the other task conversation...
    for (let batch = 0; batch < f.threads.length + 1; batch += 1) {
      assert.equal((await oneBatch(job.id)).kind, "prepared", `batch ${batch}`);
    }
    // ...then the exhaustive check finds the drifted one: an error, not the end of the phase.
    await assert.rejects(runOnlineMoveBatch(job.id), /parent_channel_id is not the source/);
  } finally {
    setOnlineThreadsBatchSizeForTest(null);
  }
  assert.equal((await getChannelConversionJob(job.id))!.phase, "online_prepare_threads");
  const pairs = await pairsOf([...f.threads.map((thread) => thread.id), drifted!.id, kept!.id]);
  assert.equal(pairs.has(drifted!.id), false);
  assert.equal(pairs.size, f.threads.length + 1);
});

type PgliteLike = {
  query: (...args: unknown[]) => Promise<unknown>;
  transaction: <T>(fn: (tx: PgliteLike) => Promise<T>, ...rest: unknown[]) => Promise<T>;
};

/** Counts the statements run in getDb() transactions (PGlite hands each one a tx-scoped client), as readMutationSequencer.batchStatements.test.ts. */
async function countStatements<T>(fn: () => Promise<T>): Promise<{ result: T; statements: number }> {
  const client = (getDb() as unknown as { $client: PgliteLike }).$client;
  const originalTransaction = client.transaction.bind(client);
  let statements = 0;
  client.transaction = (async <R,>(inner: (tx: PgliteLike) => Promise<R>, ...rest: unknown[]) => originalTransaction(async (tx: PgliteLike) => {
    const originalQuery = tx.query.bind(tx);
    tx.query = ((...args: unknown[]) => {
      statements += 1;
      return originalQuery(...args);
    }) as PgliteLike["query"];
    return inner(tx);
  }, ...rest)) as PgliteLike["transaction"];
  try {
    return { result: await fn(), statements };
  } finally {
    client.transaction = originalTransaction;
  }
}

test("an online_prepare_threads batch runs a fixed number of statements however many threads and task conversations it pairs", async ({ app: _app }) => {
  // Two full batches (locked = limit, so neither runs the short batch's
  // exhaustive check), each with threads and task conversations: 2 + 2, then 9 + 3.
  const small = await seed(`prep-count-s-${randomUUID().slice(0, 8)}`, 2, 2);
  const large = await seed(`prep-count-l-${randomUUID().slice(0, 8)}`, 9, 3);
  const smallJob = await start(small);
  const largeJob = await start(large);
  try {
    setOnlineThreadsBatchSizeForTest(4);
    const smallRun = await countStatements(() => oneBatch(smallJob.id));
    setOnlineThreadsBatchSizeForTest(12);
    const largeRun = await countStatements(() => oneBatch(largeJob.id));
    assert.equal(smallRun.result.kind, "prepared");
    assert.equal(largeRun.result.kind, "prepared");
    assert.equal((await pairsOf([...small.threads.map((t) => t.id), ...small.taskConversations.map((c) => c.id)])).size, 4);
    assert.equal((await pairsOf([...large.threads.map((t) => t.id), ...large.taskConversations.map((c) => c.id)])).size, 12);
    assert.ok(smallRun.statements > 0, "the counter saw the batch");
    assert.equal(largeRun.statements, smallRun.statements, "12 subconversations cost the statements 4 do: no per-thread statement");
  } finally {
    setOnlineThreadsBatchSizeForTest(null);
  }
});

test("a set-based batch writes, for threads and task conversations alike, the rows the per-item preparation wrote", async ({ app: _app }) => {
  const f = await seed(`prep-rows-${randomUUID().slice(0, 8)}`, 3, 2);
  const job = await start(f);
  const canonicalChannelId = job.canonicalChannelId!;
  const [canonicalChannel] = await getDb().select({ serverId: channels.serverId }).from(channels).where(eq(channels.id, canonicalChannelId));
  const storageServerId = canonicalChannel!.serverId;
  const localIds = [...f.threads.map((thread) => thread.id), ...f.taskConversations.map((conversation) => conversation.id)];
  const before = new Map((await getDb().select().from(channels).where(inArray(channels.id, localIds))).map((row) => [row.id, row]));
  const result = await oneBatch(job.id);
  assert.equal(result.kind, "prepared_all");
  const pairs = await pairsOf(localIds);
  assert.equal(pairs.size, localIds.length);

  for (const thread of f.threads) {
    const local = before.get(thread.id)!;
    const canonicalId = pairs.get(thread.id)!;
    const [canonical] = await getDb().select().from(channels).where(eq(channels.id, canonicalId));
    assert.equal(canonical!.serverId, storageServerId);
    assert.equal(canonical!.name, `thread-${thread.parentId.slice(0, 8)}`);
    assert.equal(canonical!.description, local.description);
    assert.equal(canonical!.type, "thread");
    assert.equal(canonical!.parentMessageId, thread.parentId);
    assert.equal(canonical!.parentChannelId, f.channel.id, "derived from the parent message, still in the source");
    assert.equal(canonical!.taskId, null);
    assert.equal(canonical!.createdAt.getTime(), local.createdAt.getTime());
    const [detached] = await getDb().select({ parentMessageId: channels.parentMessageId }).from(channels).where(eq(channels.id, thread.id));
    assert.equal(detached!.parentMessageId, null, "the local thread is detached");
    const [parent] = await getDb().select({ threadId: messages.threadId }).from(messages).where(eq(messages.id, thread.parentId));
    assert.equal(parent!.threadId, canonicalId);
  }
  for (const conversation of f.taskConversations) {
    const local = before.get(conversation.id)!;
    const canonicalId = pairs.get(conversation.id)!;
    const [canonical] = await getDb().select().from(channels).where(eq(channels.id, canonicalId));
    assert.equal(canonical!.serverId, storageServerId);
    assert.equal(canonical!.name, `task-${conversation.taskId.slice(0, 8)}`);
    assert.equal(canonical!.description, local.description);
    assert.equal(canonical!.type, "task");
    assert.equal(canonical!.taskId, conversation.taskId);
    assert.equal(canonical!.parentMessageId, null);
    assert.equal(canonical!.parentChannelId, canonicalChannelId);
    assert.equal(canonical!.createdAt.getTime(), local.createdAt.getTime());
    const [detached] = await getDb().select({ parentChannelId: channels.parentChannelId }).from(channels).where(eq(channels.id, conversation.id));
    assert.equal(detached!.parentChannelId, f.channel.id);
    const [task] = await getDb().select({ conversationChannelId: tasks.conversationChannelId }).from(tasks).where(eq(tasks.id, conversation.taskId));
    assert.equal(task!.conversationChannelId, canonicalId);
  }
  const joints = await getDb().select({
    canonicalChannelId: jointChannels.canonicalChannelId, createdByServerId: jointChannels.createdByServerId,
    createdByUserId: jointChannels.createdByUserId, status: jointChannels.status,
    serverId: jointChannelServers.serverId, localChannelId: jointChannelServers.localChannelId, role: jointChannelServers.role,
    projectionStatus: jointChannelServers.status, joinedByUserId: jointChannelServers.joinedByUserId,
  }).from(jointChannelServers).innerJoin(jointChannels, eq(jointChannels.id, jointChannelServers.jointChannelId))
    .where(inArray(jointChannelServers.localChannelId, localIds));
  assert.equal(joints.length, localIds.length, "one joint record and one host projection per subconversation");
  for (const joint of joints) {
    assert.deepEqual(joint, {
      canonicalChannelId: pairs.get(joint.localChannelId), createdByServerId: f.server.id, createdByUserId: f.owner.id, status: "active",
      serverId: f.server.id, localChannelId: joint.localChannelId, role: "host", projectionStatus: "active", joinedByUserId: f.owner.id,
    });
  }
  const ledger = await getDb().select({ batchKey: channelConversionPhaseLedger.batchKey, sourceCount: channelConversionPhaseLedger.sourceCount, targetCount: channelConversionPhaseLedger.targetCount })
    .from(channelConversionPhaseLedger)
    .where(and(eq(channelConversionPhaseLedger.jobId, job.id), eq(channelConversionPhaseLedger.batchKey, "threads:0")));
  assert.deepEqual(ledger, [{ batchKey: "threads:0", sourceCount: 5, targetCount: 5 }]);
});
