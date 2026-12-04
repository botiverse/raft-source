import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../db/index";
import {
  agents, channelAgents, channelConversionJobs, channelConversionPhaseLedger, channelExternalInvites, channelHumans, channels, featureFlagRules, featureFlags,
  inboxNotificationFacts, jointChannelMembers, jointChannelServers, messages, notificationOutbox, serverMembers, servers as serversTable, threadFollows, users,
} from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { conversionJobView } from "./channelConversionService";
import {
  cancelChannelConversionJob, finishOnlineMoveSwitch, getChannelConversionJob, retryChannelConversionJob, runOnlineMoveJob,
  runOnlineSwitchedCleanupBatch, setBeforeOnlineMoveSwitchCommitForTest, setOnlineMoveSwitchStepObserverForTest, setOnlineSwitchedCleanupFailureForTest, setOnlineSwitchedCleanupTimeoutForTest,
  ONLINE_MOVE_FAILED_ERROR_CODE, ONLINE_MOVE_MAX_BUSY, ONLINE_MOVE_SWITCH_LATE_ROWS_MAX, ONLINE_MOVE_SWITCH_MAX_SIZE_BUSY, ONLINE_SWITCHED_CLEANUP_MAX_BUSY, ONLINE_SWITCHED_CLEANUP_MAX_FAILURES,
} from "./channelConversionService";
import { listOnlineMoveJobIds } from "./channelConversionOnlineMover";
import { OnlineMoveStartBudgetExceededError } from "./channelConversionPreparation";
import { assertChannelConversionWritable } from "./channelConversionFenceService";
import { advanceExternalConnect } from "./externalInviteConnectService";
import {
  addAgent, addHuman, canAgentAccessChannel, canUserAccessChannel, createChannel, getFollowedThreads, getMessageStorageChannelIdWithExecutor,
  getOrCreateThread, getUnreadSummary, removeHuman, getSidebarUnreadSummaryCounts, __testRisingWaveInbox, getInboxItems, getActivityUnreadTotalsBatch,
  readAgentInboxChainRows, readAgentInboxChainTargetSeqs, readAgentInboxChainTotals,
} from "./channelService";
import { CHANNEL_CONVERSION_BATCH_SIZE } from "./channelConversionResources";
import { CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY } from "./featureFlagService";
import { addHumanWithMembershipSystemMessage, createMessage } from "./messageService";
import { createServer as createServerService } from "./serverService";
import { createAgent } from "./agentService";
import { __setConversationUnreadSourceForTests, type ConversationUnreadRow } from "./conversationUnreadSource";
import { installRisingWaveReadReferences, uninstallRisingWaveReadReferences } from "../test/risingWaveReadReference";
import { drainNotificationRows } from "./notifications/dispatcher";
import { startOnlineMoveWithThreadsPrepared } from "../test/onlineMoveFixture";
import type { ActiveSpan } from "@botiverse/raft-shared";
import { runWithTraceSpan } from "../tracing/semanticTrace";

// channel_conversion_online_move_v1, step 5: the switch (finishOnlineMoveSwitch)
// makes the source joint in one small transaction once the mover moved
// everything, then the cleanup batches (online_switched) remove the cut off
// people's and agents' leftover state, then done. Lock interleavings and the
// late writer are in channelConversionOnlineSwitch.realPg.test.ts.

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

async function seed(prefix: string, opts: { type?: "channel" | "private" } = {}) {
  const owner = await seedUser(`${prefix}-owner`);
  const member = await seedUser(`${prefix}-member`);
  const outsider = await seedUser(`${prefix}-outsider`);
  const gone = await seedUser(`${prefix}-gone`);
  const server = await createServerService(`${prefix} host`, `${prefix}-host-${randomUUID().slice(0, 6)}`, owner.id);
  const otherServer = await createServerService(`${prefix} other`, `${prefix}-other-${randomUUID().slice(0, 6)}`, gone.id);
  await getDb().update(serversTable).set({ plan: "founder" }).where(eq(serversTable.id, server.id));
  await getDb().insert(serverMembers).values([
    { serverId: server.id, userId: member.id, role: "member" },
    { serverId: server.id, userId: outsider.id, role: "member" },
  ]);
  const agent = await createAgent(server.id, `Switch${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  const offServerAgent = await createAgent(otherServer.id, `Away${randomUUID().slice(0, 6)}`, { runtime: "claude", model: "sonnet" });
  await getDb().insert(featureFlags).values({
    key: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: false, randomizationUnit: "server", salt: "switch",
  }).onConflictDoNothing();
  await getDb().insert(featureFlagRules).values({ flagKey: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, stage: "server", decision: "allow", values: [server.id] });
  const channel = await createChannel(server.id, `${prefix}-room-${randomUUID().slice(0, 6)}`, "switch me", opts.type ?? "channel");
  await addHuman(channel.id, owner.id);
  await addHuman(channel.id, member.id);
  await addAgent(channel.id, agent.id);
  // Someone no longer on the server, and an agent of another server: still in
  // the channel's membership rows (left behind), removed by the switch.
  await getDb().insert(channelHumans).values({ channelId: channel.id, userId: gone.id });
  await getDb().insert(channelAgents).values({ channelId: channel.id, agentId: offServerAgent.id });
  const roots = [];
  for (let index = 0; index < 3; index += 1) roots.push(await createMessage(channel.id, "user", member.id, `root ${index}`));
  const parent = await createMessage(channel.id, "user", owner.id, "parent history");
  const thread = await getOrCreateThread(parent.id, owner.id, "user");
  await createMessage(thread.id, "user", member.id, "thread history");
  return { owner, member, outsider, gone, server, agent, offServerAgent, channel, roots, parent, thread };
}

async function startAndMove(f: Awaited<ReturnType<typeof seed>>) {
  const job = await startOnlineMoveWithThreadsPrepared({ serverId: f.server.id, sourceChannelId: f.channel.id, createdByUserId: f.owner.id });
  assert.equal(job.phase, "online_move");
  for (let pass = 0; pass < 50; pass += 1) {
    const current = await runOnlineMoveJob(job.id, { throttleMs: 0, stopBefore: "switch" });
    if (current?.phase === "online_moved") return { job: current, canonicalId: current.canonicalChannelId!, jointId: current.jointChannelId! };
  }
  throw new Error("the move did not finish");
}

/** Left-over personal state of the outsider (a public channel's reader, cut off by the switch): a follow, an inbox fact, a queued push. */
async function seedOutsiderResidue(f: Awaited<ReturnType<typeof seed>>) {
  const message = await createMessage(f.channel.id, "user", f.member.id, "for the outsider");
  const [stored] = await getDb().select().from(messages).where(eq(messages.id, message.id));
  await getDb().insert(threadFollows).values({ threadChannelId: f.thread.id, followerType: "user", followerId: f.outsider.id, parentMessageId: f.parent.id, reason: "manual" });
  await getDb().insert(inboxNotificationFacts).values({
    receiverType: "user", receiverId: f.outsider.id, serverId: f.server.id, kind: "channel", sourceChannelId: f.channel.id,
    messageId: stored!.id, messageSeq: Number(stored!.seq), activityAt: new Date(),
  });
  const [push] = await getDb().insert(notificationOutbox).values({
    receiverType: "user", receiverId: f.outsider.id, serverId: f.server.id, kind: "channel", sourceChannelId: f.channel.id,
    messageId: stored!.id, messageSeq: Number(stored!.seq), activityAt: new Date(), status: "pending",
  } as typeof notificationOutbox.$inferInsert).returning();
  return { message: stored!, pushId: push!.id };
}

test("the switch makes the moved channel joint in one commit: type, members, route; then cleanup, then done", async ({ app: _app }) => {
  const f = await seed("switch-end");
  const s = await startAndMove(f);
  assert.ok((await listOnlineMoveJobIds(8)).includes(s.job.id), "the worker's online pass drives a moved job (the switch)");

  assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  const switched = (await getChannelConversionJob(s.job.id))!;
  assert.equal(switched.phase, "online_switched");
  assert.equal(switched.status, "running");
  assert.equal(switched.canCancel, false);
  const [source] = await getDb().select().from(channels).where(eq(channels.id, f.channel.id));
  assert.equal(source!.type, "joint");
  assert.equal(source!.guestVisible, false);
  const members = (await getDb().select({ userId: jointChannelMembers.userId }).from(jointChannelMembers)
    .where(eq(jointChannelMembers.jointChannelId, s.jointId))).map((row) => row.userId).sort();
  assert.deepEqual(members, [f.owner.id, f.member.id].sort(), "the source's server members are the joint's members");
  const humans = (await getDb().select({ userId: channelHumans.userId }).from(channelHumans).where(eq(channelHumans.channelId, f.channel.id))).map((row) => row.userId);
  assert.ok(!humans.includes(f.gone.id), "an off-server person is removed");
  const channelAgentIds = (await getDb().select({ agentId: channelAgents.agentId }).from(channelAgents).where(eq(channelAgents.channelId, f.channel.id))).map((row) => row.agentId);
  assert.deepEqual(channelAgentIds, [f.agent.id], "an off-server agent is removed");
  assert.equal(await getMessageStorageChannelIdWithExecutor(getDb(), f.channel.id), s.canonicalId, "the route: the joint projection's canonical channel");
  const audience = (switched.progress as { audienceCutover?: { lostUserIds: string[]; lostAgentIds: string[] } }).audienceCutover!;
  assert.ok(audience.lostUserIds.includes(f.outsider.id) && audience.lostUserIds.includes(f.gone.id), "a public channel's readers and the off-server person are cut off");
  assert.deepEqual(audience.lostAgentIds, [f.offServerAgent.id]);
  const ledger = await getDb().select({ phase: channelConversionPhaseLedger.phase, batchKey: channelConversionPhaseLedger.batchKey }).from(channelConversionPhaseLedger)
    .where(eq(channelConversionPhaseLedger.jobId, s.job.id));
  assert.ok(ledger.some((row) => row.phase === "online_move" && row.batchKey === "switched"));
  // Writers are admitted during the cleanup; the fenced worker leaves it alone; cancel is refused.
  await assertChannelConversionWritable(f.channel.id);
  await assert.rejects(cancelChannelConversionJob(s.job.id), /already switched channel access/);
  assert.ok((await listOnlineMoveJobIds(8)).includes(s.job.id));
  // Clients see a phase older clients know (residual_cleanup), not an unknown one.
  assert.equal(conversionJobView(switched).phase, "residual_cleanup");

  const done = await runOnlineMoveJob(s.job.id, { throttleMs: 0 });
  assert.equal(done!.phase, "done");
  assert.equal(done!.status, "done");
  assert.equal(conversionJobView(done!).phase, "done");
  assert.equal(await finishOnlineMoveSwitch(s.job.id), "idle", "a second switch does nothing");
});

test("late rows: up to the limit are moved in the switch; more send the job back to the mover", async ({ app: _app }) => {
  const f = await seed("switch-late");
  const s = await startAndMove(f);
  // Rows that landed in the source after the last batch found it empty (a
  // writer that wrote the local id: the mover does not run any more).
  await getDb().insert(messages).values(Array.from({ length: 3 }, (_, index) => ({
    channelId: f.channel.id, senderType: "user" as const, senderId: f.member.id, content: `late ${index}`, messageType: "chat" as const,
  })));
  assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  assert.equal((await getDb().select({ id: messages.id }).from(messages).where(eq(messages.channelId, f.channel.id))).length, 0, "the late rows moved in the switch");
  assert.equal((await getChannelConversionJob(s.job.id))!.progress?.onlineSwitchLateRows, 3);

  const g = await seed("switch-late-many");
  const t = await startAndMove(g);
  await getDb().insert(messages).values(Array.from({ length: ONLINE_MOVE_SWITCH_LATE_ROWS_MAX + 1 }, (_, index) => ({
    channelId: g.channel.id, senderType: "user" as const, senderId: g.member.id, content: `late ${index}`, messageType: "chat" as const,
  })));
  assert.equal(await finishOnlineMoveSwitch(t.job.id), "not_drained");
  const back = (await getChannelConversionJob(t.job.id))!;
  assert.equal(back.phase, "online_move", "back to the mover");
  const [still] = await getDb().select({ type: channels.type }).from(channels).where(eq(channels.id, g.channel.id));
  assert.equal(still!.type, "channel", "nothing switched");
  const finished = await runOnlineMoveJob(t.job.id, { throttleMs: 0 });
  assert.equal(finished!.phase, "done", "the mover takes them, then the switch and the cleanup run");
  assert.equal((await getDb().select({ id: messages.id }).from(messages).where(eq(messages.channelId, g.channel.id))).length, 0);
});

test("a writer that chose the channel's local id before the switch: a notice is stored in canonical storage, an add with its notice is refused", async ({ app: _app }) => {
  const f = await seed("switch-late-writer");
  const s = await startAndMove(f);
  const [before] = await getDb().select().from(channels).where(eq(channels.id, f.channel.id));
  assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  // broadcastSystemMessage's write (createMessage by the channel's own id) after the switch.
  const notice = await createMessage(f.channel.id, "user", "system", "a notice for the old channel", "system");
  assert.equal(notice.channelId, s.canonicalId, "stored where the joint face stores");
  assert.deepEqual(await getDb().select({ id: messages.id }).from(messages).where(eq(messages.channelId, f.channel.id)), [], "nothing on the face");
  // An add with its notice decided on the channel as it was (an ordinary one): refused, nothing written.
  await assert.rejects(addHumanWithMembershipSystemMessage({
    channel: before!, userId: f.outsider.id, userName: "outsider", causalActor: { type: "user", id: f.owner.id },
  }), (error: unknown) => (error as { code?: string }).code === "channel_conversion_in_progress");
  const added = await getDb().select().from(channelHumans).where(and(eq(channelHumans.channelId, f.channel.id), eq(channelHumans.userId, f.outsider.id)));
  assert.deepEqual(added, [], "the add rolled back");
});

test("cancel: before the switch it wins (the switch does nothing); after it, refused", async ({ app: _app }) => {
  const f = await seed("switch-cancel");
  const s = await startAndMove(f);
  await cancelChannelConversionJob(s.job.id);
  assert.equal(await finishOnlineMoveSwitch(s.job.id), "idle");
  const job = await runOnlineMoveJob(s.job.id, { throttleMs: 0 });
  assert.equal(job!.status, "canceled");
  const [source] = await getDb().select({ type: channels.type }).from(channels).where(eq(channels.id, f.channel.id));
  assert.equal(source!.type, "channel");
});

test("right after the switch, before any cleanup: a cut off person and agent see nothing of the channel (Postgres readers)", async ({ app }) => {
  const f = await seed("switch-lost");
  const residue = await seedOutsiderResidue(f);
  const s = await startAndMove(f);
  // Before the switch the outsider reads the public channel.
  assert.equal(await canUserAccessChannel(f.channel.id, f.outsider.id, f.server.id as never), true);
  assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  const token = await tokenForHuman(f.outsider.email);
  const get = (path: string) => fetch(`${app.baseUrl}${path}`, { headers: headers(token, f.server.id) });

  // Access itself (the base of channel reads, thread lists and search).
  assert.equal(await canUserAccessChannel(f.channel.id, f.outsider.id, f.server.id as never), false);
  assert.equal(await canUserAccessChannel(f.thread.id, f.outsider.id, f.server.id as never), false);
  assert.equal(await canAgentAccessChannel(f.channel.id, f.offServerAgent.id), false, "the removed off-server agent: no delivery");
  assert.equal(await canAgentAccessChannel(f.thread.id, f.offServerAgent.id), false);
  assert.equal(await canUserAccessChannel(f.channel.id, f.member.id, f.server.id as never), true, "a kept member still reads it");

  const history = await get(`/api/messages/channel/${f.channel.id}`);
  assert.ok(history.status === 403 || history.status === 404, `history: ${history.status}`);
  const permalink = await get(`/api/messages/context/${residue.message.id}`);
  assert.ok(permalink.status === 403 || permalink.status === 404, `permalink: ${permalink.status}`);
  const threads = await get(`/api/channels/${f.channel.id}/threads`);
  assert.ok(threads.status === 403 || threads.status === 404, `thread list: ${threads.status}`);
  const search = await get(`/api/search?q=${encodeURIComponent("outsider")}`);
  const searchText = await search.text();
  assert.ok(!searchText.includes(residue.message.id) && !searchText.includes(f.channel.id), "search: nothing of the channel");
  const unread = await get(`/api/channels/unread`);
  assert.ok(!(await unread.text()).includes(f.channel.id), "unread: no row for the channel");
  // Followed threads: the leftover follow lists nothing (the Postgres parent filter).
  const followed = await getFollowedThreads(f.server.id, f.outsider.id);
  assert.ok(!followed.some((thread) => thread.threadChannelId === f.thread.id || thread.parentChannelId === f.channel.id), "followed threads: the leftover follow is not listed");
  // Push queued before the switch, delivered after: suppressed for no access.
  await drainNotificationRows([residue.pushId]);
  const [push] = await getDb().select().from(notificationOutbox).where(eq(notificationOutbox.id, residue.pushId));
  assert.notEqual(push!.status, "sent", "a push queued before the switch is not delivered after it");
  assert.ok(push!.status === "revoked" || /no_access|suppressed/.test(String(push!.decision ?? "")), `push: ${push!.status} ${push!.decision}`);
});

test("the cleanup after the switch removes the cut off people's state in batches, keeps someone added back, and resumes after a crash", async ({ app: _app }) => {
  const f = await seed("switch-cleanup");
  await seedOutsiderResidue(f);
  const s = await startAndMove(f);
  assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  // A crash: the first batch fails (its transaction rolls back) and the next one starts over.
  setOnlineSwitchedCleanupFailureForTest("crash in the first batch");
  try {
    assert.equal((await runOnlineSwitchedCleanupBatch(s.job.id)).kind, "failed");
  } finally {
    setOnlineSwitchedCleanupFailureForTest(null);
  }
  assert.equal((await getChannelConversionJob(s.job.id))!.status, "running", "one failure does not fail the job");
  // The outsider is added back (a joint member again) before the cleanup reaches them.
  await addHuman(f.channel.id, f.outsider.id);
  assert.equal((await getDb().select().from(jointChannelMembers).where(and(eq(jointChannelMembers.jointChannelId, s.jointId), eq(jointChannelMembers.userId, f.outsider.id)))).length, 1, "added back: a joint member");
  const first = await runOnlineSwitchedCleanupBatch(s.job.id);
  assert.ok(first.kind === "done" || first.kind === "cleaned");
  assert.equal("evict" in first && first.evict, true, "the first batch after the switch sends the eviction again");
  for (let pass = 0; pass < 20 && (await getChannelConversionJob(s.job.id))!.phase === "online_switched"; pass += 1) {
    const next = await runOnlineSwitchedCleanupBatch(s.job.id);
    assert.ok(!("evict" in next) || next.evict === false, "only the first batch evicts");
  }
  assert.equal((await getChannelConversionJob(s.job.id))!.status, "done");
  const follows = await getDb().select().from(threadFollows).where(and(eq(threadFollows.followerId, f.outsider.id), eq(threadFollows.threadChannelId, f.thread.id)));
  assert.equal(follows[0]?.unfollowedAt ?? null, null, "someone added back keeps their follow");
  const facts = await getDb().select().from(inboxNotificationFacts).where(eq(inboxNotificationFacts.receiverId, f.outsider.id));
  assert.equal(facts.length, 1, "and their inbox fact");
});

test("the cleanup removes a cut off person's follow, inbox fact and pending push", async ({ app: _app }) => {
  const f = await seed("switch-cleanup-lost", { type: "channel" });
  const residue = await seedOutsiderResidue(f);
  const s = await startAndMove(f);
  assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  const done = await runOnlineMoveJob(s.job.id, { throttleMs: 0 });
  assert.equal(done!.status, "done");
  const [follow] = await getDb().select().from(threadFollows).where(and(eq(threadFollows.followerId, f.outsider.id), eq(threadFollows.threadChannelId, f.thread.id)));
  assert.ok(follow!.unfollowedAt, "the follow ended");
  assert.equal((await getDb().select().from(inboxNotificationFacts).where(eq(inboxNotificationFacts.receiverId, f.outsider.id))).length, 0);
  const [push] = await getDb().select().from(notificationOutbox).where(eq(notificationOutbox.id, residue.pushId));
  assert.ok(push!.status === "revoked" || push!.status !== "pending", "the queued push is revoked");
});

test("private channel: only the off-server person and agent are cut off; the server's other members never had it", async ({ app: _app }) => {
  const f = await seed("switch-private", { type: "private" });
  const s = await startAndMove(f);
  assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  const audience = ((await getChannelConversionJob(s.job.id))!.progress as { audienceCutover?: { lostUserIds: string[]; lostAgentIds: string[] } }).audienceCutover!;
  assert.deepEqual(audience.lostUserIds, [f.gone.id]);
  assert.deepEqual(audience.lostAgentIds, [f.offServerAgent.id]);
});

test("a cleanup that keeps failing ends failed with a label; Retry resumes it", async ({ app: _app }) => {
  const f = await seed("switch-cleanup-fails");
  const s = await startAndMove(f);
  assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  setOnlineSwitchedCleanupFailureForTest("cleanup keeps failing");
  try {
    for (let attempt = 0; attempt < ONLINE_SWITCHED_CLEANUP_MAX_FAILURES; attempt += 1) await runOnlineSwitchedCleanupBatch(s.job.id);
  } finally {
    setOnlineSwitchedCleanupFailureForTest(null);
  }
  const failed = (await getChannelConversionJob(s.job.id))!;
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /cleaning obsolete personal state/);
  assert.equal(conversionJobView(failed).progress?.errorCode, "channel_conversion_cleanup_failed");
  await assertChannelConversionWritable(f.channel.id);
  const resumed = await retryChannelConversionJob(s.job.id);
  assert.equal(resumed.status, "running");
  assert.equal(resumed.phase, "online_switched");
  assert.equal((await runOnlineMoveJob(s.job.id, { throttleMs: 0 }))!.status, "done");
});

// Moment 1 (Cody): right after the Postgres switch commits, the RisingWave
// serving views still answer with their rows from before it (CDC lag). Each
// view-backed reader must drop the cut off principal's rows for the channel
// by a current-authority check in Postgres. The view rows are injected here
// (stale on purpose); CDC timing is not relied on.
test("a cleanup batch that keeps running over its time ends failed with a label; a batch that commits resets the count; Retry resumes it", async ({ app: _app }) => {
  const f = await seed("switch-cleanup-busy");
  // More leftover state than one batch removes (two batches at least).
  const many = await getDb().insert(messages).values(Array.from({ length: CHANNEL_CONVERSION_BATCH_SIZE + 5 }, (_, index) => ({
    channelId: f.channel.id, senderType: "user" as const, senderId: f.member.id, content: `for the outsider ${index}`,
  }))).returning();
  await getDb().insert(inboxNotificationFacts).values(many.map((message) => ({
    receiverType: "user" as const, receiverId: f.outsider.id, serverId: f.server.id, kind: "channel" as const, sourceChannelId: f.channel.id,
    messageId: message.id, messageSeq: Number(message.seq), activityAt: new Date(),
  })));
  const s = await startAndMove(f);
  assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  const busyCount = async () => Number((await getChannelConversionJob(s.job.id))!.progress?.onlineCleanupBusy ?? 0);
  const events: Array<{ name: string; attrs?: Record<string, unknown> }> = [];
  const span = {
    context: { traceId: "cleanup-busy-trace", spanId: "cleanup-busy-span" },
    addEvent(name: string, attrs?: Record<string, unknown>) { events.push({ name, attrs }); },
    end() {},
  } as unknown as ActiveSpan;
  setOnlineSwitchedCleanupTimeoutForTest(true);
  try {
    await runWithTraceSpan(span, async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) assert.equal((await runOnlineSwitchedCleanupBatch(s.job.id)).kind, "busy");
    });
  } finally {
    setOnlineSwitchedCleanupTimeoutForTest(false);
  }
  assert.equal(await busyCount(), 3, "each batch that gave up is counted");
  const busyTraces = events.filter((event) => event.name === "server.channel_conversion.online_move.cleanup_busy");
  assert.equal(busyTraces.length, 3);
  // Its cause, not just the wrapper's class: the SQLSTATE, what it means and where the batch was.
  assert.deepEqual(
    { cause: busyTraces[0]!.attrs?.cause, pgCode: busyTraces[0]!.attrs?.pg_code, step: busyTraces[0]!.attrs?.step, root: busyTraces[0]!.attrs?.root_error_class },
    { cause: "statement_timeout", pgCode: "57014", step: "job_row", root: "Error" },
  );
  assert.equal((await runOnlineSwitchedCleanupBatch(s.job.id)).kind, "cleaned", "a batch that commits (more to clean)");
  assert.equal(await busyCount(), 0, "and resets the count");
  setOnlineSwitchedCleanupTimeoutForTest(true);
  try {
    for (let attempt = 0; attempt < ONLINE_SWITCHED_CLEANUP_MAX_BUSY; attempt += 1) await runOnlineSwitchedCleanupBatch(s.job.id);
  } finally {
    setOnlineSwitchedCleanupTimeoutForTest(false);
  }
  const failed = (await getChannelConversionJob(s.job.id))!;
  assert.equal(failed.status, "failed", "past the bound: failed, not retried forever");
  assert.match(failed.error ?? "", /cleaning obsolete personal state/);
  assert.equal(conversionJobView(failed).progress?.errorCode, "channel_conversion_cleanup_timed_out");
  const resumed = await retryChannelConversionJob(s.job.id);
  assert.equal(resumed.status, "running");
  assert.equal(Number(resumed.progress?.onlineCleanupBusy ?? 0), 0);
  assert.equal((await runOnlineMoveJob(s.job.id, { throttleMs: 0 }))!.status, "done");
});

// The external invite's hand-off (handOffExternalConnect) as the switch's last
// step: inert in production until a connect starts an online move (nothing
// sets external_connect_generation on an online job yet), so the reservation
// is written here as reserveConnection writes it.
async function reserveExternalConnect(
  f: Awaited<ReturnType<typeof seed>>, jobId: string,
  opts: { joiner: { id: string }; generation?: string; jobGeneration?: string; status?: "connecting" | "self_connecting"; origin?: "external_invite" | "self_connect" },
) {
  const generation = opts.generation ?? randomUUID();
  const target = await createServerService(`${f.server.name} joiner`, `joiner-${randomUUID().slice(0, 8)}`, opts.joiner.id);
  const status = opts.status ?? "connecting";
  const [joined] = status === "self_connecting"
    ? (await getDb().execute<{ joinedAt: string }>(sql`SELECT to_json(joined_at) #>> '{}' AS "joinedAt" FROM channel_humans
      WHERE channel_id = ${f.channel.id}::uuid AND user_id = ${opts.joiner.id}::uuid`)).rows
    : [];
  const [invite] = await getDb().insert(channelExternalInvites).values({
    channelId: f.channel.id, hostServerId: f.server.id, email: `joiner-${randomUUID().slice(0, 8)}@slock.test`, tokenHash: randomUUID(),
    invitedByUserId: f.owner.id, expiresAt: new Date(Date.now() + 86_400_000), origin: opts.origin ?? "external_invite",
    status, connectPhase: "conversion", connectServerId: target.id, connectJoinerUserId: opts.joiner.id, connectAuthorizerUserId: opts.joiner.id,
    connectConversionJobId: jobId, connectGeneration: generation, connectOutcome: "server",
    sourceState: "awaiting_joint_creation",
    ...(joined ? { selfMemberJoinedAt: sql`${joined.joinedAt}::timestamptz` as never } : {}),
  }).returning();
  await getDb().update(channelConversionJobs).set({ externalConnectGeneration: opts.jobGeneration ?? generation }).where(eq(channelConversionJobs.id, jobId));
  return { invite: invite!, target };
}

async function inviteRow(id: string) {
  return (await getDb().select().from(channelExternalInvites).where(eq(channelExternalInvites.id, id)))[0]!;
}

async function jointMember(jointId: string, userId: string) {
  return (await getDb().select().from(jointChannelMembers).where(and(eq(jointChannelMembers.jointChannelId, jointId), eq(jointChannelMembers.userId, userId))))[0] ?? null;
}

test("an external connect riding the online move: the switch hands the invite to its connection step and resolves its sources, in its commit", async ({ app: _app }) => {
  const f = await seed("switch-handoff", { type: "private" });
  const s = await startAndMove(f);
  const r = await reserveExternalConnect(f, s.job.id, { joiner: f.member });
  const steps: string[] = [];
  setOnlineMoveSwitchStepObserverForTest((step) => steps.push(step));
  try {
    assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  } finally {
    setOnlineMoveSwitchStepObserverForTest(null);
  }
  assert.equal(steps.at(-1), "external_connect", "the hand-off is the switch's last step");
  const invite = await inviteRow(r.invite.id);
  assert.equal(invite.status, "connecting");
  assert.equal(invite.connectPhase, "connection");
  assert.equal(invite.connectNextAttemptAt, null);
  const membership = await jointMember(s.jointId, f.member.id);
  assert.ok(membership, "the joiner is a joint member through the mirror");
  assert.equal(invite.sourceState, "member_at_start");
  assert.equal(invite.sourceGeneration, membership.generation, "a source of the membership the switch wrote");
  // The worker then connects the joiner's server from that row (unchanged code path).
  assert.ok(await advanceExternalConnect(r.invite.id));
  assert.equal((await inviteRow(r.invite.id)).status, "accepted");
  const projection = await getDb().select().from(jointChannelServers)
    .where(and(eq(jointChannelServers.jointChannelId, s.jointId), eq(jointChannelServers.serverId, r.target.id)));
  assert.equal(projection[0]?.status, "active", "the connecting server is in");

  // No connection riding the job: no hand-off step at all.
  const g = await seed("switch-handoff-none", { type: "private" });
  const t = await startAndMove(g);
  const none: string[] = [];
  setOnlineMoveSwitchStepObserverForTest((step) => none.push(step));
  try {
    assert.equal(await finishOnlineMoveSwitch(t.job.id), "switched");
  } finally {
    setOnlineMoveSwitchStepObserverForTest(null);
  }
  assert.ok(!none.includes("external_connect"));
});

test("the switch's hand-off: a self_connect reservation is resolved; another generation's reservation is left alone", async ({ app: _app }) => {
  const f = await seed("switch-handoff-self", { type: "private" });
  const s = await startAndMove(f);
  const r = await reserveExternalConnect(f, s.job.id, { joiner: f.member, status: "self_connecting", origin: "self_connect" });
  assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
  const invite = await inviteRow(r.invite.id);
  assert.equal(invite.connectPhase, "connection");
  assert.equal(invite.sourceState, "member_at_start");
  assert.equal(invite.sourceGeneration, (await jointMember(s.jointId, f.member.id))!.generation);

  const g = await seed("switch-handoff-stale", { type: "private" });
  const t = await startAndMove(g);
  const stale = await reserveExternalConnect(g, t.job.id, { joiner: g.member, jobGeneration: randomUUID() });
  assert.equal(await finishOnlineMoveSwitch(t.job.id), "switched");
  const untouched = await inviteRow(stale.invite.id);
  assert.equal(untouched.connectPhase, "conversion", "not this job's reservation");
  assert.equal(untouched.sourceState, "awaiting_joint_creation");
});

test("the switch and the hand-off are one commit: the hand-off busy or failing rolls the whole switch back", async ({ app: _app }) => {
  const f = await seed("switch-handoff-busy", { type: "private" });
  const s = await startAndMove(f);
  const r = await reserveExternalConnect(f, s.job.id, { joiner: f.member });
  // A trigger fails the hand-off's own invite update: as a lock wait given up (55P03), then as any other error.
  const install = async (errcode: string) => {
    await getDb().execute(sql.raw(`CREATE OR REPLACE FUNCTION switch_handoff_fail() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.connect_phase = 'connection' AND OLD.connect_phase = 'conversion' THEN
        RAISE EXCEPTION 'hand-off failed for the test' USING ERRCODE = '${errcode}';
      END IF;
      RETURN NEW;
    END $$`));
    await getDb().execute(sql.raw(`DROP TRIGGER IF EXISTS switch_handoff_fail ON channel_external_invites`));
    await getDb().execute(sql.raw(`CREATE TRIGGER switch_handoff_fail BEFORE UPDATE ON channel_external_invites FOR EACH ROW EXECUTE FUNCTION switch_handoff_fail()`));
  };
  const uninstall = async () => {
    await getDb().execute(sql.raw(`DROP TRIGGER IF EXISTS switch_handoff_fail ON channel_external_invites`));
    await getDb().execute(sql.raw(`DROP FUNCTION IF EXISTS switch_handoff_fail()`));
  };
  const nothingCommitted = async (label: string) => {
    const job = (await getChannelConversionJob(s.job.id))!;
    assert.equal(job.phase, "online_moved", `${label}: the job is back with the mover`);
    assert.equal(job.status, "running");
    const [source] = await getDb().select({ type: channels.type }).from(channels).where(eq(channels.id, f.channel.id));
    assert.equal(source!.type, "private", `${label}: the channel is not joint`);
    assert.equal(await jointMember(s.jointId, f.member.id), null, `${label}: no joint member written`);
    const invite = await inviteRow(r.invite.id);
    assert.equal(invite.status, "connecting", label);
    assert.equal(invite.connectPhase, "conversion", `${label}: the invite still waits in conversion`);
    assert.equal(invite.sourceState, "awaiting_joint_creation", label);
  };
  try {
    await install("55P03");
    assert.equal(await finishOnlineMoveSwitch(s.job.id), "busy");
    await nothingCommitted("busy");
    await install("XX000");
    await assert.rejects(finishOnlineMoveSwitch(s.job.id), (error: unknown) => /hand-off failed for the test/.test(String((error as { cause?: unknown }).cause ?? error)));
    await nothingCommitted("error");
  } finally {
    await uninstall();
  }
  assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched", "the next switch hands off");
  assert.equal((await inviteRow(r.invite.id)).connectPhase, "connection");
});

test("an emailed joiner who left the channel during the move is not admitted by the invite, and nobody who joined is admitted through it", async ({ app: _app }) => {
  const f = await seed("switch-handoff-leaver", { type: "private" });
  const s = await startAndMove(f);
  const r = await reserveExternalConnect(f, s.job.id, { joiner: f.member });
  // The equal-count swap: Alice (the emailed joiner) leaves, Bob joins, both during the move (writers are admitted).
  await removeHuman(f.channel.id, f.member.id, { self: true });
  await addHuman(f.channel.id, f.outsider.id);
  assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched", "a leaver never fails the switch");
  const invite = await inviteRow(r.invite.id);
  assert.equal(invite.connectPhase, "connection");
  assert.equal(invite.sourceState, "no_sources", "decided on her own row: never a first join");
  assert.equal(await jointMember(s.jointId, f.member.id), null);
  assert.ok(await jointMember(s.jointId, f.outsider.id), "Bob is a member through the mirror");
  const bobAdmissionsBefore = (await getDb().execute(sql`SELECT count(*)::int AS n FROM joint_channel_admissions
    WHERE joint_channel_id = ${s.jointId}::uuid AND user_id = ${f.outsider.id}::uuid AND server_id = ${r.target.id}::uuid`)).rows[0] as { n: number };
  // The worker refuses the connection (membership_changed), the invite rests; Alice is not admitted, Bob gains no source of it.
  assert.equal(await advanceExternalConnect(r.invite.id), null);
  const settled = await inviteRow(r.invite.id);
  assert.equal(settled.status, "pending", "refused: the invite rests");
  assert.equal(await jointMember(s.jointId, f.member.id), null, "Alice is not re-admitted as a first join");
  const connected = await getDb().select().from(jointChannelServers)
    .where(and(eq(jointChannelServers.jointChannelId, s.jointId), eq(jointChannelServers.serverId, r.target.id)));
  assert.deepEqual(connected, [], "her server is not connected");
  const bobAdmissions = (await getDb().execute(sql`SELECT count(*)::int AS n FROM joint_channel_admissions
    WHERE joint_channel_id = ${s.jointId}::uuid AND user_id = ${f.outsider.id}::uuid AND server_id = ${r.target.id}::uuid`)).rows[0] as { n: number };
  assert.equal(Number(bobAdmissions.n), Number(bobAdmissionsBefore.n));
  assert.equal(Number(bobAdmissions.n), 0, "Bob is not admitted through the invite");
});

describe("view rows from before the switch (RisingWave not caught up)", () => {
  afterEach(() => {
    __testRisingWaveInbox.reset();
    __setConversationUnreadSourceForTests(null);
    installRisingWaveReadReferences();
  });

  async function switchedFixture(prefix: string) {
    const f = await seed(prefix);
    const s = await startAndMove(f);
    assert.equal(await finishOnlineMoveSwitch(s.job.id), "switched");
    const other = await createChannel(f.server.id, `${prefix}-other-${randomUUID().slice(0, 6)}`, "kept", "channel");
    await addHuman(other.id, f.outsider.id);
    return { f, s, other };
  }

  function unreadRow(serverId: string, targetId: string, kind: ConversationUnreadRow["kind"], unreadCount: number, mentions = 0): ConversationUnreadRow {
    return {
      serverId, targetId, kind, subscribed: kind !== "thread" || unreadCount > 0, unreadCount, mentionUnread: mentions, totalMentions: mentions,
      hasNew: false, latestSeq: "10", latestMessageId: null, cursorPresent: false, lastReadSeq: null, readStateVersion: null,
    };
  }

  test("sidebar unread, mention flags and the per-server total drop the channel and its threads", async ({ app: _app }) => {
    const { f, other } = await switchedFixture("stale-unread");
    const stale = [
      unreadRow(f.server.id, f.channel.id, "channel", 5, 1),
      unreadRow(f.server.id, f.thread.id, "thread", 2),
      unreadRow(f.server.id, other.id, "channel", 3),
    ];
    __setConversationUnreadSourceForTests({
      summaryRows: async () => stale,
      sidebarTotals: async () => [{ serverId: f.server.id, unreadCount: 8 }],
    } as never);
    const summary = await getUnreadSummary(f.server.id, f.outsider.id);
    assert.equal(summary[f.channel.id], undefined, "no count, no mention flag for the channel");
    assert.equal(summary[f.thread.id], undefined, "nor its thread");
    assert.equal(summary[other.id]?.unreadCount, 3, "another channel is unchanged");
    const totals = await getSidebarUnreadSummaryCounts([f.server.id], f.outsider.id);
    assert.equal(totals[f.server.id], 3, "the server's total leaves the channel out");
    const memberSummary = await getUnreadSummary(f.server.id, f.member.id);
    assert.equal(memberSummary[f.channel.id]?.unreadCount, 5, "a kept member's row is untouched");
  });

  test("Activity rows, groups and totals drop the channel (serving view)", async ({ app: _app }) => {
    const { f } = await switchedFixture("stale-activity");
    uninstallRisingWaveReadReferences();
    const calls: Array<{ text: string; values: unknown[] }> = [];
    __testRisingWaveInbox.set({
      getPool: () => ({} as never),
      query: (async (_pool: unknown, text: string, values?: unknown[]) => {
        calls.push({ text, values: values ?? [] });
        if (/total_unread_count/.test(text)) {
          return { result: { rows: [{ serverId: f.server.id, parentChannelId: null, unreadCount: 9 }, { serverId: f.server.id, parentChannelId: f.channel.id, unreadCount: 2 }] } };
        }
        if (/i\.channel_id = ANY\(\$3\)/.test(text)) return { result: { rows: [{ serverId: f.server.id, unreadCount: 4 }] } };
        return { result: { rows: [{ kind: null, totalCount: 0, totalUnreadCount: 0, activeUnreadCount: 0, groupChannelIds: [], groupChannelNames: [], groupChannelTypes: [], groupCounts: [], groupLastActivityAts: [], threadParentChannelIds: null }] } };
      }) as never,
    });
    await getInboxItems(f.server.id, f.outsider.id, { filter: "all" });
    const page = calls.find((call) => /inbox|serving/i.test(call.text) && !/total_unread_count/.test(call.text))!;
    const revokedParam = page.values.find((value) => Array.isArray(value) && (value as string[]).includes(f.channel.id)) as string[] | undefined;
    assert.ok(revokedParam?.includes(f.thread.id), "the page query leaves out the channel and its threads");
    assert.match(page.text, /NOT COALESCE\(i\.channel_id = ANY/);
    const totals = await getActivityUnreadTotalsBatch([{ serverId: f.server.id }], f.outsider.id);
    assert.deepEqual(totals.get(f.server.id), { totalUnreadCount: 3, activeUnreadCount: 3 }, "the channel's 4 and its thread's 2 come out of 9");
  });

  test("agent inbox rows drop the channel for the removed off-server agent", async ({ app: _app }) => {
    const { f } = await switchedFixture("stale-agent");
    const row = (targetId: string, kind: string, parentChannelId: string | null) => ({
      target_id: targetId, storage_channel_id: targetId, kind, server_id: f.server.id, channel_name: "x", channel_type: kind === "thread" ? "thread" : "channel",
      parent_message_id: null, parent_channel_id: parentChannelId, parent_channel_name: null, parent_channel_type: null, last_read_seq: 0, unread_count: 2,
      first_unread_seq: 1, latest_seq: 2, mention_unread: 0, max_mention_seq: null, subscribed: true, offered_unread: 2, activity_seq: 2, joined_at: new Date(),
    });
    __testRisingWaveInbox.set({
      getPool: () => ({} as never),
      query: (async () => ({ result: { rows: [row(f.channel.id, "channel", null), row(f.thread.id, "thread", f.channel.id)] } })) as never,
    });
    const stale = await readAgentInboxChainRows({} as never, f.offServerAgent.id);
    assert.deepEqual(stale, [], "no row for the channel or its thread");
  });

  test("agent inbox totals and wait_for seqs leave the channel out for the removed agent of another server", async ({ app: _app }) => {
    const { f } = await switchedFixture("stale-agent-totals");
    // The agent's own server is not the one whose conversion cut it off.
    const [home] = await getDb().select({ serverId: agents.serverId }).from(agents).where(eq(agents.id, f.offServerAgent.id));
    assert.notEqual(home!.serverId, f.server.id);
    const row = (targetId: string, kind: string, parentChannelId: string | null) => ({
      target_id: targetId, storage_channel_id: targetId, kind, server_id: f.server.id, channel_name: "x", channel_type: kind === "thread" ? "thread" : "channel",
      parent_message_id: null, parent_channel_id: parentChannelId, parent_channel_name: null, parent_channel_type: null, last_read_seq: 0, unread_count: 2,
      first_unread_seq: 1, latest_seq: 2, mention_unread: 1, max_mention_seq: 2, subscribed: true, offered_unread: 2, activity_seq: 2, joined_at: new Date(),
    });
    __testRisingWaveInbox.set({
      getPool: () => ({} as never),
      query: (async (_pool: unknown, text: string) => {
        if (/count\(\*\) AS conversations/.test(text)) return { result: { rows: [{ server_id: f.server.id, conversations: 2, dms: 0, mentions: 2, messages: 4 }] } };
        if (/rw_target_latest_v4/.test(text)) return { result: { rows: [{ target_id: f.channel.id, latest_seq: 9 }] } };
        if (/SELECT target_id, latest_seq, max_mention_seq, last_read_seq/.test(text)) return { result: { rows: [{ target_id: f.channel.id, latest_seq: 9, max_mention_seq: 9, last_read_seq: 0 }] } };
        return { result: { rows: [row(f.channel.id, "channel", null), row(f.thread.id, "thread", f.channel.id)] } };
      }) as never,
    });
    assert.deepEqual(await readAgentInboxChainTotals({} as never, f.offServerAgent.id), { conversations: 0, dms: 0, mentions: 0, messages: 0 }, "totals count nothing of the channel");
    const seqs = await readAgentInboxChainTargetSeqs(f.offServerAgent.id, [f.channel.id]);
    assert.deepEqual(seqs, [{ targetId: f.channel.id, latestSeq: null, maxMentionSeq: null, lastReadSeq: 0, inAgentInbox: false, targetLatestSeq: null }], "wait_for sees no row and no progress");
  });
});

// #wg-rbac:#113 (Tenny): a switch's busy answers split by cause. Out of time
// on its own work (a statement over its time, 57014: the channel's size, the
// same on every try) it retries once, then the move runs back (failed and
// restored); waiting on a lock (55P03) it keeps the busy bound's retries.
const switchBusyJob = async (jobId: string) => {
  const job = (await getChannelConversionJob(jobId))!;
  const progress = job.progress as { onlineSwitchSizeBusy?: number; onlineMoveBusy?: number; onlineMoveFailedAt?: string; rollbackState?: string; errorCode?: string; errorClass?: string };
  return { status: job.status, phase: job.phase, sizeBusy: progress.onlineSwitchSizeBusy, lockBusy: progress.onlineMoveBusy, failedAt: typeof progress.onlineMoveFailedAt, progress };
};

test(`a switch out of time on its own work (57014) retries once, then the move runs back and ends failed, restored; a lock wait in between does not count toward it`, async ({ app: _app }) => {
  assert.equal(ONLINE_MOVE_SWITCH_MAX_SIZE_BUSY, 2, "the first try and one retry");
  const f = await seed("switch-size-busy");
  const s = await startAndMove(f);
  let throwing: "size" | "lock" | null = "size";
  setBeforeOnlineMoveSwitchCommitForTest(async () => {
    if (throwing === "size") throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
    if (throwing === "lock") throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
  });
  try {
    assert.equal(await finishOnlineMoveSwitch(s.job.id), "busy_size", "a statement over its time is the size");
    await runOnlineMoveJob(s.job.id, { throttleMs: 0 });
    assert.deepEqual((({ status, phase, sizeBusy, lockBusy }) => ({ status, phase, sizeBusy, lockBusy }))(await switchBusyJob(s.job.id)),
      { status: "running", phase: "online_moved", sizeBusy: 1, lockBusy: undefined }, "the first try: counted, the job waits for its one retry");
    throwing = "lock";
    for (let i = 0; i < 3; i += 1) await runOnlineMoveJob(s.job.id, { throttleMs: 0 });
    assert.deepEqual((({ phase, sizeBusy, lockBusy }) => ({ phase, sizeBusy, lockBusy }))(await switchBusyJob(s.job.id)),
      { phase: "online_moved", sizeBusy: 1, lockBusy: 3 }, "lock waits are counted apart");
    throwing = "size";
    await runOnlineMoveJob(s.job.id, { throttleMs: 0 });
    const turned = await switchBusyJob(s.job.id);
    assert.deepEqual({ status: turned.status, phase: turned.phase, sizeBusy: turned.sizeBusy, lockBusy: turned.lockBusy, failedAt: turned.failedAt, errorClass: turned.progress.errorClass },
      { status: "running", phase: "online_cancel", sizeBusy: 0, lockBusy: 0, failedAt: "string", errorClass: "busy_size" }, "the retry also out of time: the move runs back");
  } finally {
    setBeforeOnlineMoveSwitchCommitForTest(null);
  }
  for (let pass = 0; pass < 50 && (await getChannelConversionJob(s.job.id))!.status === "running"; pass += 1) await runOnlineMoveJob(s.job.id, { throttleMs: 0 });
  const failed = await switchBusyJob(s.job.id);
  assert.deepEqual({ status: failed.status, rollbackState: failed.progress.rollbackState, errorCode: failed.progress.errorCode },
    { status: "failed", rollbackState: "restored", errorCode: ONLINE_MOVE_FAILED_ERROR_CODE });
  const [source] = await getDb().select({ type: channels.type }).from(channels).where(eq(channels.id, f.channel.id));
  assert.equal(source!.type, "channel", "the channel is restored, not joint");
  const roots = await getDb().select({ id: messages.id }).from(messages).where(and(eq(messages.channelId, f.channel.id), inArray(messages.id, f.roots.map((root) => root.id))));
  assert.equal(roots.length, f.roots.length, "its history is back in it");
});

test(`a switch waiting on a lock (55P03) keeps the busy bound: ${ONLINE_MOVE_MAX_BUSY - 1} busy tries leave it waiting, the ${ONLINE_MOVE_MAX_BUSY}th runs it back`, async ({ app: _app }) => {
  const f = await seed("switch-lock-busy");
  const s = await startAndMove(f);
  setBeforeOnlineMoveSwitchCommitForTest(async () => { throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }); });
  try {
    assert.equal(await finishOnlineMoveSwitch(s.job.id), "busy", "a lock wait given up is not the size");
    for (let i = 0; i < ONLINE_MOVE_MAX_BUSY - 1; i += 1) await runOnlineMoveJob(s.job.id, { throttleMs: 0 });
    assert.deepEqual((({ status, phase, sizeBusy, lockBusy }) => ({ status, phase, sizeBusy, lockBusy }))(await switchBusyJob(s.job.id)),
      { status: "running", phase: "online_moved", sizeBusy: undefined, lockBusy: ONLINE_MOVE_MAX_BUSY - 1 });
    await runOnlineMoveJob(s.job.id, { throttleMs: 0 });
    const turned = await switchBusyJob(s.job.id);
    assert.deepEqual({ phase: turned.phase, failedAt: turned.failedAt, errorClass: turned.progress.errorClass }, { phase: "online_cancel", failedAt: "string", errorClass: "busy" });
  } finally {
    setBeforeOnlineMoveSwitchCommitForTest(null);
  }
});

// Tenny 863804fb: the cause is the error code only. A switch whose budget ran
// out without a statement timeout is contention or a slow database, not the
// channel's size: it counts toward the busy bound, never the size bound.
test("a switch whose budget ran out (no statement timeout) is a lock-busy, not a size-busy", async ({ app: _app }) => {
  const f = await seed("switch-budget-busy");
  const s = await startAndMove(f);
  setBeforeOnlineMoveSwitchCommitForTest(async () => { throw new OnlineMoveStartBudgetExceededError("job_update"); });
  try {
    assert.equal(await finishOnlineMoveSwitch(s.job.id), "busy", "a spent budget is not the size");
    await runOnlineMoveJob(s.job.id, { throttleMs: 0 });
    assert.deepEqual((({ status, phase, sizeBusy, lockBusy }) => ({ status, phase, sizeBusy, lockBusy }))(await switchBusyJob(s.job.id)),
      { status: "running", phase: "online_moved", sizeBusy: undefined, lockBusy: 1 });
  } finally {
    setBeforeOnlineMoveSwitchCommitForTest(null);
  }
});
