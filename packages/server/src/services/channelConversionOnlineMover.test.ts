import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../db/index";
import {
  agents, attachments, channelConversionJobs, channelConversionPhaseLedger, channels, featureFlagRules, featureFlags,
  jointChannelServers, messages, serverMembers, servers as serversTable, tasks, userChannelReadCursors, users,
} from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { referenceAgentInboxChain } from "../test/agentInboxChainReference";
import { insertAttachmentsWithObjects } from "../test/attachmentObjectFixture";
import { onlineMoveCanonicalForRoot } from "./channelConversionReadScope";
import {
  cancelChannelConversionJob, finishOnlineMoveCancel, getChannelConversionJob, runOnlineMoveJob,
} from "./channelConversionService";
import { runOnlineMoveBatch, setOnlineMoveBatchObserverForTest, ONLINE_MOVE_BATCH_INITIAL_ROWS } from "./channelConversionOnlineMover";
import { addAgent, addHuman, createChannel, getMessageStorageChannelIdWithExecutor, getOrCreateThread } from "./channelService";
import { CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY } from "./featureFlagService";
import { createMessage } from "./messageService";
import { createServer as createServerService } from "./serverService";
import { createTaskConversationsInTransaction } from "./taskConversationService";
import { mintAgentCredential } from "./agentCredentialService";
import { createAgent } from "./agentService";
import { startOnlineMoveWithThreadsPrepared } from "../test/onlineMoveFixture";

// channel_conversion_online_move_v1, step 4: the mover moves what is still
// in the source into canonical, newest first; a cancel moves it all back,
// oldest first, and its final transaction restores the source. Unread (U3):
// during the move the badge never counts high or twice and never skips an
// unread message already moved; it is exact after the move and after a
// cancel. Lock interleavings are in channelConversionOnlineMover.realPg.test.ts.

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

function headers(token: string, serverId: string) {
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Server-Id": serverId };
}

async function seedUser(label: string) {
  const suffix = randomUUID().slice(0, 8);
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@slock.test`, name: `${label}${suffix}`, displayName: label,
    passwordHash: await fixturePasswordHash("password123"), emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

async function seed(prefix: string, opts: { rootMessages?: number; type?: "channel" | "private" } = {}) {
  const owner = await seedUser(`${prefix}-owner`);
  const member = await seedUser(`${prefix}-member`);
  const server = await createServerService(`${prefix} host`, `${prefix}-host-${randomUUID().slice(0, 6)}`, owner.id);
  await getDb().update(serversTable).set({ plan: "founder" }).where(eq(serversTable.id, server.id));
  await getDb().insert(serverMembers).values({ serverId: server.id, userId: member.id, role: "member" });
  const agent = await createAgent(server.id, `Mover${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  await getDb().insert(featureFlags).values({
    key: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: false, randomizationUnit: "server", salt: "mover",
  }).onConflictDoNothing();
  await getDb().insert(featureFlagRules).values({ flagKey: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, stage: "server", decision: "allow", values: [server.id] });
  const channel = await createChannel(server.id, `${prefix}-room-${randomUUID().slice(0, 6)}`, "move me", opts.type ?? "channel");
  await addHuman(channel.id, owner.id);
  await addHuman(channel.id, member.id);
  await addAgent(channel.id, agent.id);
  const roots: Array<{ id: string; seq: number }> = [];
  for (let index = 0; index < (opts.rootMessages ?? 3); index += 1) {
    const message = await createMessage(channel.id, "user", member.id, `root ${index}`);
    roots.push({ id: message.id, seq: Number(message.seq) });
  }
  const parent = await createMessage(channel.id, "user", owner.id, "parent history");
  const thread = await getOrCreateThread(parent.id, owner.id, "user");
  const reply = await createMessage(thread.id, "user", member.id, "thread history");
  const [task] = await getDb().insert(tasks).values({
    channelId: channel.id, taskNumber: 1, title: "old task", createdByType: "user", createdById: owner.id, ownConversation: true,
  }).returning();
  const created = await createTaskConversationsInTransaction(getDb(), {
    tasks: [{ id: task!.id, channelId: channel.id }],
    storageChannel: { id: channel.id, serverId: server.id, type: "channel" },
    initiatingServerId: server.id,
    createdByUserId: owner.id,
  });
  const taskConversationId = created.get(task!.id)!.canonicalChannelId;
  const taskReply = await createMessage(taskConversationId, "user", member.id, "task conversation history");
  const [attachment] = await insertAttachmentsWithObjects(getDb(), {
    messageId: reply.id, channelId: thread.id, uploaderId: member.id, uploaderType: "user",
    filename: "notes.txt", mimeType: "text/plain", sizeBytes: 4, storageKey: `test/${randomUUID()}`,
  });
  return { owner, member, server, agent, channel, roots, parent, thread, reply, task: task!, taskConversationId, taskReply, attachment: attachment! };
}

async function start(f: Awaited<ReturnType<typeof seed>>) {
  const job = await startOnlineMoveWithThreadsPrepared({ serverId: f.server.id, sourceChannelId: f.channel.id, createdByUserId: f.owner.id });
  assert.equal(job.phase, "online_move");
  const [canonicalThread] = await getDb().select().from(channels).where(and(eq(channels.parentMessageId, f.parent.id), eq(channels.type, "thread")));
  const [task] = await getDb().select().from(tasks).where(eq(tasks.id, f.task.id));
  return { job, canonicalId: job.canonicalChannelId!, canonicalThreadId: canonicalThread!.id, canonicalConversationId: task!.conversationChannelId! };
}

async function drive(jobId: string) {
  for (let pass = 0; pass < 100; pass += 1) {
    const job = await runOnlineMoveJob(jobId, { throttleMs: 0, stopBefore: "switch" });
    if (!job || job.status !== "running" || (job.phase !== "online_prepare_threads" && job.phase !== "online_move" && job.phase !== "online_cancel")) return job!;
  }
  throw new Error("online move did not settle");
}

async function channelOf(messageId: string) {
  const [row] = await getDb().select({ channelId: messages.channelId }).from(messages).where(eq(messages.id, messageId));
  return row?.channelId;
}

async function messageIdsIn(channelIds: string[]) {
  return (await getDb().select({ id: messages.id }).from(messages).where(inArray(messages.channelId, channelIds))).map((row) => row.id);
}

async function send(baseUrl: string, token: string, serverId: string, body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/api/messages`, { method: "POST", headers: headers(token, serverId), body: JSON.stringify(body) });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return JSON.parse(text) as { id: string; channelId: string };
}

async function listIds(baseUrl: string, token: string, serverId: string, channelId: string) {
  const res = await fetch(`${baseUrl}/api/messages/channel/${channelId}?limit=200`, { headers: headers(token, serverId) });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return (JSON.parse(text) as { messages: Array<{ id: string }> }).messages.map((message) => message.id);
}

test("forward: the mover moves the source, its threads and task conversations into canonical, newest first, then parks the job in online_moved", async ({ app }) => {
  const f = await seed("mover-forward", { rootMessages: ONLINE_MOVE_BATCH_INITIAL_ROWS + 8 });
  const s = await start(f);
  const token = await tokenForHuman(f.owner.email);
  const before = await listIds(app.baseUrl, token, f.server.id, f.channel.id);

  // One batch: the newest ONLINE_MOVE_BATCH_INITIAL_ROWS messages, the oldest stay.
  const first = await runOnlineMoveBatch(s.job.id);
  assert.equal(first.kind, "moved");
  const stillInSource = (await getDb().select({ seq: messages.seq }).from(messages).where(eq(messages.channelId, f.channel.id))).map((row) => Number(row.seq));
  const inCanonical = (await getDb().select({ seq: messages.seq }).from(messages).where(eq(messages.channelId, s.canonicalId))).map((row) => Number(row.seq));
  assert.ok(stillInSource.length > 0 && inCanonical.length > 0, "one batch moved part of the source");
  assert.ok(Math.max(...stillInSource) < Math.min(...inCanonical), "newest first: everything moved is newer than everything left");
  // Reads see every message exactly once, wherever it is.
  const during = await listIds(app.baseUrl, token, f.server.id, f.channel.id);
  assert.deepEqual([...during].sort(), [...before].sort(), "the list during the move: nothing lost, nothing twice");

  const parked = await drive(s.job.id);
  assert.equal(parked.phase, "online_moved");
  assert.equal(parked.status, "running");
  assert.deepEqual(await messageIdsIn([f.channel.id, f.thread.id, f.taskConversationId]), [], "the source and its local faces hold nothing");
  assert.equal(await channelOf(f.reply.id), s.canonicalThreadId, "thread replies moved to the canonical thread");
  assert.equal(await channelOf(f.taskReply.id), s.canonicalConversationId, "task conversation replies moved to the canonical conversation");
  assert.equal(await channelOf(f.parent.id), s.canonicalId);
  const [taskRow] = await getDb().select({ channelId: tasks.channelId }).from(tasks).where(eq(tasks.id, f.task.id));
  assert.equal(taskRow!.channelId, s.canonicalId, "tasks moved");
  const [attachmentRow] = await getDb().select({ channelId: attachments.channelId }).from(attachments).where(eq(attachments.id, f.attachment.id));
  assert.equal(attachmentRow!.channelId, s.canonicalThreadId, "attachments moved with their thread");
  const [canonicalThread] = await getDb().select({ parentChannelId: channels.parentChannelId }).from(channels).where(eq(channels.id, s.canonicalThreadId));
  assert.equal(canonicalThread!.parentChannelId, s.canonicalId, "the canonical thread followed its parent message");
  const mover = (parked.progress as { onlineMover?: { batches: number; moved: number; cursor: unknown; finishedAt?: string } }).onlineMover;
  assert.ok(mover && mover.batches >= 2 && mover.moved > 0 && mover.cursor && mover.finishedAt);
  const ledger = await getDb().select({ batchKey: channelConversionPhaseLedger.batchKey }).from(channelConversionPhaseLedger)
    .where(and(eq(channelConversionPhaseLedger.jobId, s.job.id), eq(channelConversionPhaseLedger.phase, "online_move")));
  assert.ok(ledger.some((row) => row.batchKey === "forward:0:messages") && ledger.some((row) => row.batchKey === "moved_all"));
  assert.deepEqual([...await listIds(app.baseUrl, token, f.server.id, f.channel.id)].sort(), [...before].sort(), "after the move: the same messages");

  // (i) Parked in online_moved: the route is still canonical and a send is readable.
  assert.equal(await onlineMoveCanonicalForRoot(getDb(), f.channel.id), s.canonicalId);
  assert.equal(await getMessageStorageChannelIdWithExecutor(getDb(), f.channel.id), s.canonicalId);
  const parkedSend = await send(app.baseUrl, token, f.server.id, { channelId: f.channel.id, content: "sent while parked" });
  assert.equal(await channelOf(parkedSend.id), s.canonicalId);
  assert.ok((await listIds(app.baseUrl, token, f.server.id, f.channel.id)).includes(parkedSend.id), "readable while parked");
  const parkedReply = await send(app.baseUrl, token, f.server.id, { channelId: f.thread.id, content: "reply while parked" });
  assert.equal(await channelOf(parkedReply.id), s.canonicalThreadId);
  assert.equal((await runOnlineMoveBatch(s.job.id)).kind, "idle", "the mover leaves a parked job alone");
});

test("cancel: batches move everything back oldest first; the final transaction drains late sends and replies, exactly once, and restores the source", async ({ app }) => {
  const f = await seed("mover-cancel", { rootMessages: ONLINE_MOVE_BATCH_INITIAL_ROWS + 8 });
  const s = await start(f);
  const token = await tokenForHuman(f.owner.email);
  assert.equal((await runOnlineMoveBatch(s.job.id)).kind, "moved", "half way through the move");
  const during = await send(app.baseUrl, token, f.server.id, { channelId: f.channel.id, content: "sent during the move" });
  const before = await listIds(app.baseUrl, token, f.server.id, f.channel.id);

  const turned = await cancelChannelConversionJob(s.job.id);
  assert.equal(turned.phase, "online_cancel");
  assert.equal(await onlineMoveCanonicalForRoot(getDb(), f.channel.id), s.canonicalId, "the route stays canonical while the batches run back");
  // Back, oldest first: the first reverse batch moves the oldest of the canonical side.
  const seqsBefore = (await getDb().select({ seq: messages.seq }).from(messages).where(eq(messages.channelId, s.canonicalId))).map((row) => Number(row.seq)).sort((a, b) => a - b);
  assert.equal((await runOnlineMoveBatch(s.job.id)).kind, "moved");
  const seqsAfter = (await getDb().select({ seq: messages.seq }).from(messages).where(eq(messages.channelId, s.canonicalId))).map((row) => Number(row.seq)).sort((a, b) => a - b);
  assert.ok(seqsAfter.length === 0 || seqsAfter[0]! > seqsBefore[0]!, "the oldest moved back first");
  // A send during the cancel still goes to canonical and is moved back.
  const duringCancel = await send(app.baseUrl, token, f.server.id, { channelId: f.channel.id, content: "sent during the cancel" });
  assert.equal(await channelOf(duringCancel.id), s.canonicalId);
  let result = await runOnlineMoveBatch(s.job.id);
  for (let i = 0; i < 20 && result.kind === "moved"; i += 1) result = await runOnlineMoveBatch(s.job.id);
  assert.equal(result.kind, "drained");

  // (ii)/(iii) A send and a thread reply after the last empty scan, before the final transaction's exclusive lock.
  const late = await send(app.baseUrl, token, f.server.id, { channelId: f.channel.id, content: "after the last scan" });
  const lateReply = await send(app.baseUrl, token, f.server.id, { channelId: f.thread.id, content: "reply after the last scan" });
  assert.equal(await channelOf(late.id), s.canonicalId);
  assert.equal(await channelOf(lateReply.id), s.canonicalThreadId);
  assert.equal(await finishOnlineMoveCancel(s.job.id), "canceled");

  const job = (await getChannelConversionJob(s.job.id))!;
  assert.equal(job.status, "canceled");
  assert.equal((job.progress as { onlineCancelDrained?: number }).onlineCancelDrained, 2, "the final transaction moved the two late rows");
  assert.equal(await channelOf(late.id), f.channel.id, "the late send is back in the source");
  assert.equal(await channelOf(lateReply.id), f.thread.id, "the late reply is back in the local thread");
  for (const id of [during.id, duringCancel.id]) assert.equal(await channelOf(id), f.channel.id);
  assert.deepEqual(await getDb().select().from(channels).where(inArray(channels.id, [s.canonicalId, s.canonicalThreadId, s.canonicalConversationId])), []);
  assert.deepEqual(await getDb().select().from(jointChannelServers).where(inArray(jointChannelServers.localChannelId, [f.channel.id, f.thread.id, f.taskConversationId])), []);
  assert.equal(await getMessageStorageChannelIdWithExecutor(getDb(), f.channel.id), f.channel.id, "the route is the source again");
  const [thread] = await getDb().select().from(channels).where(eq(channels.id, f.thread.id));
  assert.equal(thread!.parentMessageId, f.parent.id);
  const [taskRow] = await getDb().select().from(tasks).where(eq(tasks.id, f.task.id));
  assert.equal(taskRow!.channelId, f.channel.id);
  assert.equal(taskRow!.conversationChannelId, f.taskConversationId);
  assert.equal(await channelOf(f.taskReply.id), f.taskConversationId);
  const after = await listIds(app.baseUrl, token, f.server.id, f.channel.id);
  assert.deepEqual([...after].sort(), [...before, duringCancel.id, late.id].sort(), "every message once, in the source");
  const threadAfter = await listIds(app.baseUrl, token, f.server.id, f.thread.id);
  assert.equal(threadAfter.filter((id) => id === lateReply.id).length, 1, "the late reply once, in the local thread");
});

test("cancel: more than the final transaction may drain changes nothing and leaves it to more batches", async ({ app }) => {
  assert.ok(app.baseUrl);
  const f = await seed("mover-not-drained", { rootMessages: 3 });
  const s = await start(f);
  assert.equal((await drive(s.job.id)).phase, "online_moved");
  await cancelChannelConversionJob(s.job.id);
  // Before any reverse batch the canonical side holds every row: still within the bound here,
  // so make it hold more than the bound by writing straight into canonical.
  const many = Array.from({ length: 300 }, (_, index) => ({ channelId: s.canonicalId, senderType: "user" as const, senderId: f.member.id, content: `bulk ${index}` }));
  await getDb().insert(messages).values(many);
  assert.equal(await finishOnlineMoveCancel(s.job.id), "not_drained");
  assert.equal((await getChannelConversionJob(s.job.id))!.phase, "online_cancel", "nothing changed");
  assert.equal((await drive(s.job.id)).status, "canceled");
  assert.equal((await messageIdsIn([s.canonicalId])).length, 0);
  assert.equal((await getDb().select({ id: messages.id }).from(messages).where(eq(messages.channelId, f.channel.id))).length, 3 + 1 + 300);
});

/** The rows a viewer's badge must agree with: their unread in the source and canonical, by the unread rule. */
async function trueUnread(viewer: { kind: "agent" | "user"; id: string }, channelIds: string[], cursor: number) {
  const rows = await getDb().select({ seq: messages.seq, senderType: messages.senderType, senderId: messages.senderId, channelId: messages.channelId })
    .from(messages).where(and(inArray(messages.channelId, channelIds), sql`${messages.seq} > ${cursor}`));
  return rows.filter((row) => !(row.senderType === viewer.kind && row.senderId === viewer.id)).map((row) => ({ seq: Number(row.seq), channelId: row.channelId }));
}

test("U3: during the move the badge is never high and never doubled, and its first unread never skips a moved unread message; exact after the move and after a cancel", async ({ app }) => {
  assert.ok(app.baseUrl);
  const f = await seed("mover-unread", { rootMessages: ONLINE_MOVE_BATCH_INITIAL_ROWS * 2 + 5 });
  const s = await start(f);
  const check = async (label: string, exact: boolean) => {
    const row = (await referenceAgentInboxChain(f.agent.id)).find((candidate) => candidate.targetId === f.channel.id);
    const unread = await trueUnread({ kind: "agent", id: f.agent.id }, [f.channel.id, s.canonicalId], 0);
    const count = row?.unreadCount ?? 0;
    assert.ok(count <= unread.length, `${label}: never high (${count} > ${unread.length})`);
    const moved = unread.filter((message) => message.channelId === s.canonicalId).map((message) => message.seq);
    if (moved.length > 0) {
      assert.ok(row?.firstUnreadSeq != null, `${label}: an unread message is in canonical, so there is a first unread`);
      assert.ok(row!.firstUnreadSeq! <= Math.min(...moved), `${label}: the first unread never points past a moved unread message`);
    }
    if (exact) {
      assert.equal(count, unread.length, `${label}: exact`);
      assert.equal(row?.firstUnreadSeq ?? null, unread.length ? Math.min(...unread.map((message) => message.seq)) : null, `${label}: first unread exact`);
    }
  };
  await check("before the first batch", false);
  for (let batch = 0; batch < 20; batch += 1) {
    const result = await runOnlineMoveBatch(s.job.id);
    await check(`after batch ${batch}`, false);
    if (result.kind !== "moved") break;
  }
  assert.equal((await getChannelConversionJob(s.job.id))!.phase, "online_moved");
  await check("after the move", true);
  // Human sidebar badge, exact after the move.
  const memberUnread = async () => {
    const res = await fetch(`${app.baseUrl}/api/channels/unread`, { headers: headers(await tokenForHuman(f.owner.email), f.server.id) });
    const body = await res.json() as Record<string, number>;
    return body[f.channel.id] ?? 0;
  };
  const ownerTrue = await trueUnread({ kind: "user", id: f.owner.id }, [f.channel.id, s.canonicalId], 0);
  assert.equal(await memberUnread(), ownerTrue.length, "a person's sidebar count is exact after the move");

  await cancelChannelConversionJob(s.job.id);
  for (let batch = 0; batch < 20; batch += 1) {
    const result = await runOnlineMoveBatch(s.job.id);
    await check(`after reverse batch ${batch}`, false);
    if (result.kind !== "moved") break;
  }
  assert.equal(await finishOnlineMoveCancel(s.job.id), "canceled");
  await check("after the cancel", true);
  assert.equal(await memberUnread(), ownerTrue.length, "a person's sidebar count is exact after the cancel");
});

test("U3, Cody's fixture: the viewer's newest batch is all their own; one older unread waits in the source until its batch moves it", async ({ app }) => {
  assert.ok(app.baseUrl);
  const f = await seed("mover-cody", { rootMessages: 0 });
  const older = await createMessage(f.channel.id, "user", f.member.id, "older, unread for the agent");
  for (let index = 0; index < ONLINE_MOVE_BATCH_INITIAL_ROWS + 4; index += 1) await createMessage(f.channel.id, "agent", f.agent.id, `own ${index}`);
  // Everything else the seed wrote (parent, replies) is read; only `older` is unread for the agent.
  await getDb().execute(sql`INSERT INTO agent_channel_read_cursors (agent_id, channel_id, last_read_seq, updated_at)
    VALUES (${f.agent.id}, ${f.channel.id}, 0, now()) ON CONFLICT DO NOTHING`);
  const s = await start(f);
  const badge = async () => (await referenceAgentInboxChain(f.agent.id)).find((row) => row.targetId === f.channel.id)?.unreadCount ?? 0;
  const truth = (await trueUnread({ kind: "agent", id: f.agent.id }, [f.channel.id, s.canonicalId], 0)).length;
  assert.ok(truth >= 1);
  const timeline: Array<{ batch: number; badge: number; olderMoved: boolean; ms: number }> = [];
  const startedAt = performance.now();
  timeline.push({ batch: -1, badge: await badge(), olderMoved: (await channelOf(older.id)) === s.canonicalId, ms: 0 });
  for (let batch = 0; batch < 20; batch += 1) {
    const result = await runOnlineMoveBatch(s.job.id);
    timeline.push({ batch, badge: await badge(), olderMoved: (await channelOf(older.id)) === s.canonicalId, ms: Math.round(performance.now() - startedAt) });
    if (result.kind !== "moved") break;
  }
  console.log(`[U3 Cody fixture] badge per batch (truth ${truth}): ${JSON.stringify(timeline)}`);
  const missing = timeline.filter((point) => !point.olderMoved);
  assert.ok(missing.every((point) => point.badge < truth), "while the older unread is still in the source the badge misses it (never high)");
  const firstWithOlder = timeline.find((point) => point.olderMoved);
  assert.ok(firstWithOlder, "the older unread moves");
  assert.ok(firstWithOlder.badge >= 1, "the badge shows once the older unread is moved");
  assert.equal(timeline.at(-1)!.badge, truth, "exact after the move");
  void userChannelReadCursors;
});

test("Tenny (c): a card sent during the move (stored in canonical) is updated by its sender; agent reactions on it work for a member and refuse an outsider", async ({ app }) => {
  const f = await seed("mover-card", { type: "private", rootMessages: 1 });
  const s = await start(f);
  const key = (await mintAgentCredential({ agentId: f.agent.id, scopes: ["send", "read", "tasks", "reactions"], name: "mover-card", issuedVia: "computer", createdByUserId: null })).apiKey;
  const outsider = await createAgent(f.server.id, `Outsider${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  const outsiderKey = (await mintAgentCredential({ agentId: outsider.id, scopes: ["send", "read", "reactions"], name: "mover-card-out", issuedVia: "computer", createdByUserId: null })).apiKey;
  const call = async (apiKey: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${app.baseUrl}/internal/agent-api${path}`, {
      method, headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const card = (state: string) => ({
    version: 1, root: "root",
    elements: { root: { type: "Stack", props: {}, children: ["state"] }, state: { type: "Badge", props: { text: state } } },
  });
  const [channelRow] = await getDb().select({ name: channels.name }).from(channels).where(eq(channels.id, f.channel.id));
  const sent = await call(key, "POST", "/v2/send", { target: `#${channelRow!.name}`, card: card("In review") });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const messageId = sent.body.messageId as string;
  assert.equal(await channelOf(messageId), s.canonicalId, "stored in canonical during the move");
  const updated = await call(key, "PUT", `/messages/${messageId}/card`, { card: card("Testing") });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.revision, 2);
  const reacted = await call(key, "POST", `/messages/${messageId}/reactions`, { emoji: "👍" });
  assert.equal(reacted.status, 200, JSON.stringify(reacted.body));
  const refused = await call(outsiderKey, "POST", `/messages/${messageId}/reactions`, { emoji: "👍" });
  assert.ok(refused.status === 403 || refused.status === 404, `an agent outside the private source is refused, got ${refused.status}`);
  // After the move, the same.
  assert.equal((await drive(s.job.id)).phase, "online_moved");
  assert.equal((await call(key, "PUT", `/messages/${messageId}/card`, { card: card("Done") })).status, 200);
  void agents;
  void channelConversionJobs;
});
