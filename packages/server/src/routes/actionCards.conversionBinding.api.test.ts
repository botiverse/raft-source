import { createApiTest } from "../test/integration/apiTest";
// Which conversion a card posted now belongs to (postActionCard,
// actionCardPostBinding): a card posted while its source is in a conversion is
// stored frozen and bound to that job, so the cutover has it confirmed again
// and a cancel reopens it. Covers what has no fence row (an online move), a
// task conversation (scoped with its parent channel, as a thread is), and a
// channel:add_member card's two scopes (its carrier's and the channel it
// names). Asserts the stored rows; for an agent of another server, also the
// lock keys (the source's own server). A conversion start refused because a
// card in its scope is held by another active conversion is here too (the
// race of two starts: actionCardConversionBinding.realPg.test.ts).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { asServerId, type ActionCardMetadata } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { actionCards, channelConversionFences, channelConversionJobs, channels, messages, tasks } from "../db/schema";
import {
  ActionCardBoundToOtherConversionError,
  freezeActionCardsForConversion,
  lockActionCardSourceInTransaction,
  requireActionCardReconfirmationAfterCutover,
  unfreezeActionCardsAfterCancellation,
} from "../services/actionCardConversionService";
import { ActionCardError, prepareActionCard } from "../services/actionCardsService";
import { createAgent } from "../services/agentService";
import { startChannelToJointConversion } from "../services/channelConversionService";
import {
  ACTION_CARD_SOURCE_LOCK_NAMESPACE,
  CHANNEL_CONVERSION_LOCK_NAMESPACE,
  acquireChannelConversionFence,
} from "../services/channelConversionFenceService";
import * as channelService from "../services/channelService";
import { createMessage } from "../services/messageService";
import { setServerResourceLockProbeForTest } from "../services/planService";
import { createServer } from "../services/serverService";
import { seedJointChannel } from "../test/integration/jointFixture";
import { cardRow, seed, type Fixture } from "../test/actionCardFormFixture";

const test = createApiTest();

type Job = { id: string; serverId: string; sourceChannelId: string; conversionEpoch: string };

async function onlineJob(f: Fixture, sourceChannelId: string, phase: "online_move" | "online_switched" = "online_move"): Promise<Job> {
  const [job] = await getDb().insert(channelConversionJobs).values({
    serverId: f.server.id, sourceChannelId, sourceChannelType: "channel", status: "running", phase,
  }).returning();
  return { id: job!.id, serverId: f.server.id, sourceChannelId, conversionEpoch: job!.conversionEpoch };
}

async function fencedJob(f: Fixture, sourceChannelId: string): Promise<Job> {
  const [job] = await getDb().insert(channelConversionJobs).values({
    serverId: f.server.id, sourceChannelId, sourceChannelType: "channel", status: "running", phase: "prepare",
  }).returning();
  const conversion = { id: job!.id, serverId: f.server.id, sourceChannelId, conversionEpoch: job!.conversionEpoch };
  await getDb().transaction(async (tx) => {
    await acquireChannelConversionFence(tx, { jobId: job!.id, serverId: f.server.id, sourceChannelId, conversionEpoch: job!.conversionEpoch });
    await freezeActionCardsForConversion(tx, conversion);
  });
  return conversion;
}

async function room(f: Fixture, label: string) {
  const channel = await channelService.createChannel(f.server.id, `${label}-${randomUUID().slice(0, 6)}`);
  await channelService.addHuman(channel.id, f.owner.id);
  await channelService.addAgent(channel.id, f.agent.id);
  return channel;
}

async function taskConversation(f: Fixture, parentChannelId: string) {
  const [task] = await getDb().insert(tasks).values({ channelId: parentChannelId, taskNumber: 1, title: "a task", createdByType: "user", createdById: f.owner.id }).returning();
  const [conversation] = await getDb().insert(channels).values({
    serverId: f.server.id, name: `task-${randomUUID().slice(0, 6)}`, type: "task", taskId: task!.id, parentChannelId,
  }).returning();
  return conversation!;
}

const createCard = (f: Fixture, targetChannelId: string) => prepareActionCard({
  serverId: f.server.id, requesterAgentId: f.agent.id, targetChannelId,
  action: { type: "channel:create", name: `launch-${randomUUID().slice(0, 6)}`, visibility: "public" },
});

const addMemberCard = (f: Fixture, carrierChannelId: string, namedChannelId: string) => prepareActionCard({
  serverId: f.server.id, requesterAgentId: f.agent.id, targetChannelId: carrierChannelId,
  action: { type: "channel:add_member", channel: namedChannelId, humans: [f.bob.id] },
});

/** What is stored: the row's binding and freeze state, and the carrier's metadata. */
async function stored(messageId: string) {
  const row = await cardRow(messageId);
  const [message] = await getDb().select({ actionMetadata: messages.actionMetadata }).from(messages).where(eq(messages.id, messageId));
  const metadata = message!.actionMetadata as ActionCardMetadata;
  return {
    jobId: row.conversionJobId,
    epoch: row.conversionEpoch,
    source: row.conversionSourceChannelId,
    freezeState: row.freezeState,
    state: metadata.state,
    metadataJobId: metadata.conversionJobId ?? null,
    metadataEpoch: metadata.conversionEpoch ?? null,
  };
}

const boundTo = (job: Job, freezeState: "frozen" | "reconfirm_required" = "frozen", source = job.sourceChannelId) => ({
  jobId: job.id, epoch: job.conversionEpoch, source, freezeState, state: freezeState,
  metadataJobId: job.id, metadataEpoch: job.conversionEpoch,
});
const unbound = (source: string) => ({
  jobId: null, epoch: null, source, freezeState: "ready", state: "prepared", metadataJobId: null, metadataEpoch: null,
});

const cutover = (job: Job) => getDb().transaction((tx) => requireActionCardReconfirmationAfterCutover(tx, job));
const cancel = (job: Job) => getDb().transaction((tx) => unfreezeActionCardsAfterCancellation(tx, job));

test("a card posted in the source channel during an online move is bound to it: confirmed again after the switch, reopened by a cancel", async ({ app }) => {
  const f = await seed(app);
  const switched = await room(f, "switched");
  const switchedJob = await onlineJob(f, switched.id);
  const card = await createCard(f, switched.id);
  assert.deepEqual(await stored(card.messageId), boundTo(switchedJob));
  assert.equal(card.metadata.state, "frozen", "the agent's receipt says so too");
  assert.equal(await cutover(switchedJob), 1);
  assert.deepEqual(await stored(card.messageId), boundTo(switchedJob, "reconfirm_required"));

  const canceled = await room(f, "canceled");
  const canceledJob = await onlineJob(f, canceled.id);
  const reopened = await createCard(f, canceled.id);
  assert.deepEqual(await stored(reopened.messageId), boundTo(canceledJob));
  assert.equal(await cancel(canceledJob), 1);
  assert.deepEqual(await stored(reopened.messageId), { ...unbound(canceled.id), source: null });
});

test("a task conversation is scoped with its parent channel: frozen by the start, bound when posted during an online move or a fence", async ({ app }) => {
  const f = await seed(app);
  const parent = await room(f, "task-parent");
  const conversation = await taskConversation(f, parent.id);
  const before = await createCard(f, conversation.id);
  assert.deepEqual(await stored(before.messageId), unbound(parent.id), "its source is the parent channel");
  // The online move's start freezes it with the channel's other cards.
  const job = await onlineJob(f, parent.id);
  assert.equal(await getDb().transaction((tx) => freezeActionCardsForConversion(tx, job)), 1);
  assert.deepEqual(await stored(before.messageId), boundTo(job));
  const during = await createCard(f, conversation.id);
  assert.deepEqual(await stored(during.messageId), boundTo(job));
  assert.equal(await cutover(job), 2);
  for (const card of [before, during]) assert.deepEqual(await stored(card.messageId), boundTo(job, "reconfirm_required"));

  // A fenced conversion of the parent: the fence binds it.
  const fencedParent = await room(f, "task-fenced");
  const fencedConversation = await taskConversation(f, fencedParent.id);
  const fenced = await fencedJob(f, fencedParent.id);
  const card = await createCard(f, fencedConversation.id);
  assert.deepEqual(await stored(card.messageId), boundTo(fenced));
});

test("a thread whose parent already moved to the online move's canonical channel resolves to the source and binds to the job", async ({ app }) => {
  const f = await seed(app);
  const source = await room(f, "moving");
  const canonical = await room(f, "canonical");
  const [row] = await getDb().insert(channelConversionJobs).values({
    serverId: f.server.id, sourceChannelId: source.id, sourceChannelType: "channel", status: "running", phase: "online_move",
    canonicalChannelId: canonical.id,
  }).returning();
  const job: Job = { id: row!.id, serverId: f.server.id, sourceChannelId: source.id, conversionEpoch: row!.conversionEpoch };
  // The moved state: the thread's parent message lives in the canonical channel.
  const [parent] = await getDb().insert(messages).values({
    channelId: canonical.id, senderType: "user", senderId: f.owner.id, content: "moved parent", messageType: "chat",
  }).returning();
  const [thread] = await getDb().insert(channels).values({
    serverId: f.server.id, name: `thread-${randomUUID().slice(0, 6)}`, type: "thread", parentMessageId: parent!.id,
  }).returning();
  const card = await createCard(f, thread!.id);
  assert.deepEqual(await stored(card.messageId), boundTo(job), "bound to the job, its source the source channel");
  assert.equal(await cutover(job), 1);
  assert.deepEqual(await stored(card.messageId), boundTo(job, "reconfirm_required"));
});

test("channel:add_member posted in A naming B: bound to whichever of A or B converts; refused, nothing posted, when both do", async ({ app }) => {
  const f = await seed(app);
  // A (the carrier) in an online move.
  const a1 = await room(f, "carrier");
  const b1 = await room(f, "named");
  const carrierJob = await onlineJob(f, a1.id);
  const viaCarrier = await addMemberCard(f, a1.id, b1.id);
  assert.deepEqual(await stored(viaCarrier.messageId), boundTo(carrierJob), "bound to A's job, its source A");
  assert.equal(await cutover(carrierJob), 1);
  assert.deepEqual(await stored(viaCarrier.messageId), boundTo(carrierJob, "reconfirm_required"));

  // B (the channel it names) fenced.
  const a2 = await room(f, "carrier");
  const b2 = await room(f, "named");
  const namedJob = await fencedJob(f, b2.id);
  const viaNamed = await addMemberCard(f, a2.id, b2.id);
  assert.deepEqual(await stored(viaNamed.messageId), boundTo(namedJob));

  // Neither: unbound, its source the channel it names (as before).
  const a3 = await room(f, "carrier");
  const b3 = await room(f, "named");
  assert.deepEqual(await stored((await addMemberCard(f, a3.id, b3.id)).messageId), unbound(b3.id));

  // Both, different jobs: refused before anything is written.
  const a4 = await room(f, "carrier");
  const b4 = await room(f, "named");
  await onlineJob(f, a4.id);
  await fencedJob(f, b4.id);
  const cardsBefore = (await getDb().select({ id: actionCards.id }).from(actionCards)).length;
  const messagesIn = async () => (await getDb().select({ id: messages.id }).from(messages).where(eq(messages.channelId, a4.id))).length;
  const messagesBefore = await messagesIn();
  await assert.rejects(addMemberCard(f, a4.id, b4.id), (error: unknown) => {
    assert.ok(error instanceof ActionCardError);
    assert.equal(error.status, 409);
    assert.equal(error.code, "ACTION_CARD_SOURCE_CONVERTING_TWICE");
    assert.match(error.suggestedNextAction ?? "", /Retry after/);
    return true;
  });
  assert.equal((await getDb().select({ id: actionCards.id }).from(actionCards)).length, cardsBefore, "no card row");
  assert.equal(await messagesIn(), messagesBefore, "no carrier message");
});

test("after an online move's switch, and with no conversion, a card is posted ready and unbound", async ({ app }) => {
  const f = await seed(app);
  const joint = await room(f, "after-switch");
  const job = await onlineJob(f, joint.id, "online_switched");
  const after = await createCard(f, joint.id);
  assert.deepEqual(await stored(after.messageId), unbound(joint.id));
  assert.equal(await cutover(job), 0, "the switch's cutover does not take it");
  const plain = await createCard(f, f.channel.id);
  assert.deepEqual(await stored(plain.messageId), unbound(f.channel.id));
});

/** The (server, channel) keys of the conversion and card locks `work` acquired. */
async function lockKeysTakenBy(work: () => Promise<unknown>) {
  const conversion: string[] = [];
  const card: string[] = [];
  setServerResourceLockProbeForTest((event) => {
    if (event.phase !== "acquired") return;
    if (event.namespace === CHANNEL_CONVERSION_LOCK_NAMESPACE) conversion.push(`${event.serverId}:${event.resourceKey}`);
    if (event.namespace === ACTION_CARD_SOURCE_LOCK_NAMESPACE) card.push(`${event.serverId}:${event.resourceKey}`);
  });
  try {
    await work();
  } finally {
    setServerResourceLockProbeForTest(null);
  }
  return { conversion, card };
}

test("an agent of another server posting in a joint thread whose parent already moved locks the source under the source's server, and is bound", async ({ app }) => {
  const f = await seed(app);
  const peer = await createServer("Peer", `peer-${randomUUID().slice(0, 8)}`, f.owner.id);
  const foreignAgent = await createAgent(peer.id, `far-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  const joint = await seedJointChannel({ name: `joint-${randomUUID().slice(0, 6)}`, serverIds: [f.server.id, peer.id], createdByUserId: f.owner.id });
  const peerFace = joint.projections[1]!;
  await channelService.addAgent(peerFace.id, foreignAgent.id);
  // The moved state: the thread's parent message is in the online move's canonical channel.
  const parent = await createMessage(joint.canonical.id, "user", f.owner.id, "moved parent");
  const thread = await channelService.getOrCreateThreadForChannel(peerFace.id, parent.id, foreignAgent.id, "agent");
  assert.equal(thread.serverId, peer.id, "the peer's own thread");
  const source = await room(f, "moving-host");
  const [row] = await getDb().insert(channelConversionJobs).values({
    serverId: f.server.id, sourceChannelId: source.id, sourceChannelType: "channel", status: "running", phase: "online_move",
    canonicalChannelId: joint.canonical.id,
  }).returning();
  const job: Job = { id: row!.id, serverId: f.server.id, sourceChannelId: source.id, conversionEpoch: row!.conversionEpoch };

  let messageId = "";
  const posted = await lockKeysTakenBy(async () => {
    messageId = (await prepareActionCard({
      serverId: asServerId(peer.id), requesterAgentId: foreignAgent.id, targetChannelId: thread.id, agentAuthored: true,
      action: { type: "channel:create", name: `far-${randomUUID().slice(0, 6)}`, visibility: "public" },
    })).messageId;
  });
  const conversionKey = `${f.server.id}:${source.id}`;
  const homeKey = `${peer.id}:${source.id}`;
  assert.ok(posted.conversion.includes(conversionKey), "the shared conversion lock the conversion's exclusive one excludes");
  assert.ok(posted.card.includes(conversionKey), "the card lock, under the same key");
  assert.ok(!posted.conversion.includes(homeKey) && !posted.card.includes(homeKey), "never under the posting agent's server");
  assert.deepEqual(await stored(messageId), boundTo(job), "bound to the job, frozen");
  assert.equal((await cardRow(messageId)).serverId, peer.id, "the card still acts on the preparing agent's server");

  // A later writer of the stored card (confirm, execute, withdraw) locks the same key.
  const later = await lockKeysTakenBy(() => getDb().transaction((tx) => lockActionCardSourceInTransaction(tx, messageId)));
  assert.ok(later.card.includes(conversionKey) && !later.card.includes(homeKey), `the card's later writers: ${later.card.join(", ")}`);

  assert.equal(await cutover(job), 1);
  assert.deepEqual(await stored(messageId), boundTo(job, "reconfirm_required"));
});

/** The job rows and fences a channel has (a refused start writes neither). */
async function conversionRows(channelId: string) {
  const jobs = await getDb().select({ id: channelConversionJobs.id }).from(channelConversionJobs).where(eq(channelConversionJobs.sourceChannelId, channelId));
  const fences = await getDb().select({ id: channelConversionFences.jobId }).from(channelConversionFences).where(eq(channelConversionFences.sourceChannelId, channelId));
  return { jobs: jobs.length, fences: fences.length };
}

const start = (f: Fixture, sourceChannelId: string) =>
  startChannelToJointConversion({ serverId: f.server.id, sourceChannelId, createdByUserId: f.owner.id, mode: "fenced" });

const refusedAsHeld = (holder: string) => (error: unknown) => {
  assert.ok(error instanceof ActionCardBoundToOtherConversionError, String(error));
  assert.equal(error.code, "action_card_bound_to_other_conversion");
  assert.equal(error.otherJobId, holder);
  return true;
};

/** A cancel as the job's cancel leaves it: cards reopened, the job canceled, its fence released. */
async function cancelJob(job: Job) {
  await getDb().transaction(async (tx) => {
    await unfreezeActionCardsAfterCancellation(tx, job);
    await tx.update(channelConversionJobs).set({ status: "canceled" }).where(eq(channelConversionJobs.id, job.id));
    await tx.update(channelConversionFences).set({ status: "released" }).where(eq(channelConversionFences.jobId, job.id));
  });
}

const asJob = (f: Fixture, sourceChannelId: string, row: { id: string; conversionEpoch: string }): Job =>
  ({ id: row.id, serverId: f.server.id, sourceChannelId, conversionEpoch: row.conversionEpoch });

test("an add_member card held by A's conversion refuses B's start until A ends; cancelling A then lets B take it", async ({ app }) => {
  const f = await seed(app);
  const a = await room(f, "carrier");
  const b = await room(f, "named");
  const aJob = await onlineJob(f, a.id);
  const card = await addMemberCard(f, a.id, b.id);
  assert.deepEqual(await stored(card.messageId), boundTo(aJob));

  await assert.rejects(start(f, b.id), refusedAsHeld(aJob.id));
  assert.deepEqual(await conversionRows(b.id), { jobs: 0, fences: 0 }, "nothing of B's start is written");
  assert.deepEqual(await stored(card.messageId), boundTo(aJob), "A keeps it");
  // A cancel of another job never reopens it.
  assert.equal(await cancel({ ...aJob, id: randomUUID() }), 0);
  assert.deepEqual(await stored(card.messageId), boundTo(aJob));

  // A canceled: reopened, and B's start then takes it.
  await cancelJob(aJob);
  assert.deepEqual(await stored(card.messageId), { ...unbound(a.id), source: null }, "reopened");
  const bStarted = await start(f, b.id);
  const bJob = asJob(f, b.id, (await getDb().select().from(channelConversionJobs).where(eq(channelConversionJobs.id, bStarted.id)))[0]!);
  assert.deepEqual(await stored(card.messageId), boundTo(bJob));
});

test("an add_member card held by A's conversion: A's cutover has it confirmed again, and B's start after that is not refused by it", async ({ app }) => {
  const f = await seed(app);
  const a = await room(f, "carrier");
  const b = await room(f, "named");
  const aJob = await onlineJob(f, a.id);
  const card = await addMemberCard(f, a.id, b.id);
  await assert.rejects(start(f, b.id), refusedAsHeld(aJob.id));
  assert.equal(await cutover(aJob), 1, "A's cutover still finds it");
  assert.deepEqual(await stored(card.messageId), boundTo(aJob, "reconfirm_required"));
  await getDb().update(channelConversionJobs).set({ status: "done" }).where(eq(channelConversionJobs.id, aJob.id));
  await start(f, b.id);
  assert.deepEqual(await stored(card.messageId), boundTo(aJob, "reconfirm_required"), "left as A's cutover left it");
});

test("the reverse order: B's conversion holds the card, A's start is refused until B is canceled, then A takes it", async ({ app }) => {
  const f = await seed(app);
  const a = await room(f, "carrier");
  const b = await room(f, "named");
  const bStarted = await start(f, b.id);
  const bJob = asJob(f, b.id, (await getDb().select().from(channelConversionJobs).where(eq(channelConversionJobs.id, bStarted.id)))[0]!);
  const card = await addMemberCard(f, a.id, b.id);
  assert.deepEqual(await stored(card.messageId), boundTo(bJob), "bound by B's fence at post time");

  await assert.rejects(start(f, a.id), refusedAsHeld(bJob.id));
  assert.deepEqual(await conversionRows(a.id), { jobs: 0, fences: 0 }, "nothing of A's start is written");
  assert.deepEqual(await stored(card.messageId), boundTo(bJob), "B keeps it");

  await cancelJob(bJob);
  assert.deepEqual(await stored(card.messageId), { ...unbound(b.id), source: null }, "reopened");
  const aStarted = await start(f, a.id);
  const aJob = asJob(f, a.id, (await getDb().select().from(channelConversionJobs).where(eq(channelConversionJobs.id, aStarted.id)))[0]!);
  assert.deepEqual(await stored(card.messageId), boundTo(aJob));
});
