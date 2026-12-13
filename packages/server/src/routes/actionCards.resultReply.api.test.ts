import { fillJointMembersFromChannelHumans } from "../test/jointMemberFill";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
// The preparing agent learns how its action card resolved through a durable
// system reply in the card's thread that @mentions it: an unread personal
// mention fact (replayable) + ordinary delivery for managed agents, and the
// same durable row through /events for external agents. The reply is never a
// carrier for secret material.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { JointChannelAccessChangedError } from "../lib/channelActorPermissions";
import { withTraceRoot } from "../tracing/semanticTrace";
import { createMessage } from "../services/messageService";
import { getDb } from "../db/index";
import { actionCards, channels, inboxNotificationFacts, jointChannels, jointChannelServers, messages, serverMembers, servers, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import * as channelService from "../services/channelService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { AgentOrchestrator } from "../services/agentOrchestrator";
import { ActionCardError, postActionCardResultReply, prepareActionCard } from "../services/actionCardsService";
import { __setExternalAgentInboxChainSelectorForTests } from "../services/messageService";
import { referenceAgentInboxChain } from "../test/agentInboxChainReference";
import { createTasks } from "../services/taskService";
import { ensureTaskConversation } from "../services/taskConversationService";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

// CI has no RisingWave: serve the external inbox chain from the reference view.
__setExternalAgentInboxChainSelectorForTests(async (agentId: string) => ({
  source: "chain",
  rows: await referenceAgentInboxChain(agentId),
}));

async function seedUser(label: string) {
  const suffix = randomUUID().slice(0, 8);
  const [user] = await getDb().insert(users).values({
    email: `${label}-${suffix}@test.invalid`,
    name: `${label}-${suffix}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

function authHeaders(token: string, serverId: string) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Server-Id": serverId };
}

type Delivery = { agentId: string; payload: Record<string, unknown>; options: Record<string, unknown> | undefined };

function installRecordingOrchestrator(app: { set: (key: string, value: unknown) => void }): Delivery[] {
  const deliveries: Delivery[] = [];
  // Exactly the orchestrator surface these flows use (no catch-all: a method
  // the code starts calling must be added here, not silently answered).
  const deliverMessage = async (agentId: string, payload: Record<string, unknown>, options?: Record<string, unknown>) => {
    deliveries.push({ agentId, payload, options });
    return { status: "queued", reason: "test" };
  };
  const stub = {
    deliverMessage,
    deliverMessagesOnChannel: (
      _channelId: string,
      batch: ReadonlyArray<{ agentId: string; message: Record<string, unknown>; options?: Record<string, unknown> }>,
    ) => batch.map(({ agentId, message, options }) => deliverMessage(agentId, message, options)),
    loadDeliveryGates: async () => null,
    recordAgentRaftAction: async () => {},
  };
  app.set("agentOrchestrator", stub);
  return deliveries;
}

type EmittedEvent = { room: string; event: string; payload: { parentMessageId?: string; threadChannelId?: string; replyCount?: number; latestReply?: { id?: string } } };

function installFakeIo(app: { set: (key: string, value: unknown) => void }): EmittedEvent[] {
  const events: EmittedEvent[] = [];
  const joiner = { socketsJoin(_room: string) {} };
  app.set("io", {
    to(room: string) {
      return { emit(event: string, payload: unknown) { events.push({ room, event, payload: payload as EmittedEvent["payload"] }); } };
    },
    in() {
      return { ...joiner, in: () => joiner };
    },
  });
  return events;
}

async function findResultReply(agentName: string, threadChannelId?: string) {
  const rows = await getDb().select().from(messages).where(eq(messages.systemSubtype, "action_card.result_reply"));
  return rows.filter((row) => row.content.startsWith(`@${agentName} `) && (!threadChannelId || row.channelId === threadChannelId));
}

async function execute(baseUrl: string, messageId: string, token: string, serverId: string) {
  return fetch(`${baseUrl}/api/actions/${messageId}/execute`, {
    method: "POST",
    headers: authHeaders(token, serverId),
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ expectedState: "prepared" }),
  });
}

test("a managed preparer gets an unread @mention reply in the card thread when its card executes, and when execution fails", async ({ app }) => {
  const db = getDb();
  const owner = await seedUser("card-reply-owner");
  const server = await createServer("Card Reply", `card-reply-${randomUUID().slice(0, 8)}`, owner.id);
  const channel = await channelService.createChannel(server.id, "card-reply-room");
  await channelService.addHuman(channel.id, owner.id);
  const agent = await createAgent(server.id, "card-reply-agent", { runtime: "claude" });
  await channelService.addAgent(channel.id, agent.id);
  const deliveries = installRecordingOrchestrator(app.app);
  const events = installFakeIo(app.app);
  const token = await tokenForHuman(owner.email);

  const card = await prepareActionCard({
    serverId: server.id,
    requesterAgentId: agent.id,
    targetChannelId: channel.id,
    action: { type: "channel:create", name: "card-reply-created", visibility: "public" },
  });
  const executed = await execute(app.baseUrl, card.messageId, token, server.id);
  assert.equal(executed.status, 200, await executed.clone().text());

  const [thread] = await db.select().from(channels).where(and(eq(channels.type, "thread"), eq(channels.parentMessageId, card.messageId)));
  assert.ok(thread, "the reply opens the card's thread");
  const [reply] = await findResultReply(agent.name, thread.id);
  assert.ok(reply, "durable result reply persisted in the card thread");
  assert.match(reply.content, new RegExp(`executed by @${owner.name} on Card Reply`));
  assert.match(reply.content, /created channel #card-reply-created/);
  assert.match(reply.content, new RegExp(card.messageId.slice(0, 8)));
  // Open pages see the card's reply count change without a reload.
  const summary = events.find((event) =>
    event.event === "thread:updated"
    && event.room === `channel:${channel.id}`
    && event.payload.latestReply?.id === reply.id
  );
  assert.ok(summary, "the result reply emits thread:updated to the card's channel");
  assert.equal(summary.payload.parentMessageId, card.messageId);
  assert.equal(summary.payload.threadChannelId, thread.id);
  assert.ok((summary.payload.replyCount ?? 0) >= 1);

  const [agentFact] = await db.select().from(inboxNotificationFacts).where(and(
    eq(inboxNotificationFacts.messageId, reply.id),
    eq(inboxNotificationFacts.receiverType, "agent"),
    eq(inboxNotificationFacts.receiverId, agent.id),
  ));
  assert.ok(agentFact, "the preparer has a durable inbox fact (replayable)");
  assert.equal(agentFact.personalMention, true);
  assert.equal(agentFact.unreadEligible, true, "the reply is unread for the preparer — it must wake it");
  const confirmerFacts = await db.select().from(inboxNotificationFacts).where(and(
    eq(inboxNotificationFacts.messageId, reply.id),
    eq(inboxNotificationFacts.receiverType, "user"),
    eq(inboxNotificationFacts.receiverId, owner.id),
  ));
  assert.ok(confirmerFacts.every((fact) => fact.unreadEligible === false), "born-read for the confirming human");
  const chainRow = (await referenceAgentInboxChain(agent.id)).find((row) => row.targetId === thread.id);
  assert.ok(chainRow, "the card thread is in the agent's durable inbox chain");
  assert.ok(chainRow.unreadCount > 0 && (chainRow.latestSeq ?? 0) >= reply.seq, "the reply is durable unread for the preparer");
  assert.ok(chainRow.mentionUnread > 0, "the reply counts as an unread mention");

  const delivered = deliveries.find((delivery) => delivery.agentId === agent.id && delivery.payload.message_id === reply.id);
  assert.ok(delivered, "the managed preparer is woken with the persisted reply");
  assert.equal(delivered.payload.mentioned, true);
  assert.notEqual(delivered.options?.transient, true, "the result is not a transient notice");

  // A genuine execution failure is reported too, and the card stays pending.
  const failing = await prepareActionCard({
    serverId: server.id,
    requesterAgentId: agent.id,
    targetChannelId: channel.id,
    action: { type: "channel:create", name: "card-reply-created", visibility: "public" },
  });
  const failed = await execute(app.baseUrl, failing.messageId, token, server.id);
  assert.notEqual(failed.status, 200);
  const [failThread] = await db.select().from(channels).where(and(eq(channels.type, "thread"), eq(channels.parentMessageId, failing.messageId)));
  assert.ok(failThread);
  const [failReply] = await findResultReply(agent.name, failThread.id);
  assert.ok(failReply, "failure reply persisted in the failing card's thread");
  assert.match(failReply.content, /failed when/);
  assert.match(failReply.content, /\. The card is still open: @[\w-]+ can try again\.$/);
  // Message format slice 2 (P29): why it failed is one stored span, `reason`, between Raft's own words; nothing else is quoted.
  assert.equal(failReply.systemParts?.length, 1, JSON.stringify(failReply.systemParts));
  const [reasonSpan] = failReply.systemParts!;
  assert.equal(reasonSpan!.key, "reason");
  assert.match(failReply.content.slice(0, reasonSpan!.start), /failed when @[\w-]+ tried to execute it(?: on .+)?: $/);
  assert.match(failReply.content.slice(reasonSpan!.end), /^\. The card is still open: @[\w-]+ can try again\.$/);
  assert.ok(reasonSpan!.end > reasonSpan!.start && !/^\s|\s$/.test(failReply.content.slice(reasonSpan!.start, reasonSpan!.end)), failReply.content);
  // The executed reply above has Raft's words only: no span.
  assert.equal(reply.systemParts, null);
});

test("an external preparer of a Joint card receives the result reply through /events from the canonical thread", async ({ app }) => {
  const db = getDb();
  const hostOwner = await seedUser("card-reply-joint-host");
  const peerOwner = await seedUser("card-reply-joint-peer");
  const hostServer = await createServer("Reply Host", `reply-host-${randomUUID().slice(0, 8)}`, hostOwner.id);
  const peerServer = await createServer("Reply Peer", `reply-peer-${randomUUID().slice(0, 8)}`, peerOwner.id);
  const canonical = await channelService.createChannel(hostServer.id, "reply-joint-storage", undefined, "channel");
  const hostProjection = await channelService.createChannel(hostServer.id, "reply-joint", undefined, "joint");
  const peerProjection = await channelService.createChannel(peerServer.id, "reply-joint", undefined, "joint");
  await channelService.addHuman(hostProjection.id, hostOwner.id);
  await channelService.addHuman(peerProjection.id, peerOwner.id);
  const [joint] = await db.insert(jointChannels).values({ canonicalChannelId: canonical.id, createdByServerId: hostServer.id, createdByUserId: hostOwner.id }).returning();
  await db.insert(jointChannelServers).values([
    { jointChannelId: joint!.id, serverId: hostServer.id, localChannelId: hostProjection.id, role: "host", joinedByUserId: hostOwner.id },
    { jointChannelId: joint!.id, serverId: peerServer.id, localChannelId: peerProjection.id, role: "participant", joinedByUserId: peerOwner.id },
  ]);
  await fillJointMembersFromChannelHumans();
  // A human of the host server who is also eligible on the peer (target) server.
  const dual = await seedUser("card-reply-joint-dual");
  await db.insert(serverMembers).values([
    { serverId: hostServer.id, userId: dual.id, role: "member" },
    { serverId: peerServer.id, userId: dual.id, role: "member" },
  ]);
  await channelService.addHuman(hostProjection.id, dual.id);
  await channelService.addHuman(peerProjection.id, dual.id);

  const agent = await createAgent(peerServer.id, "ReplyExternal", { runtime: "external", model: "external" });
  await channelService.addAgent(peerProjection.id, agent.id);
  const { apiKey } = await mintAgentCredential({ agentId: agent.id, scopes: ["send", "read", "tasks"], name: "reply-external", issuedVia: "computer", createdByUserId: null });
  app.app.set("agentOrchestrator", new AgentOrchestrator());

  const prepared = await fetch(`${app.baseUrl}/internal/agent-api/prepare-action`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ target: `#${peerProjection.name}`, action: { type: "channel:create", name: "reply-joint-created" } }),
  });
  assert.equal(prepared.status, 201, await prepared.clone().text());
  const { messageId } = await prepared.json() as { messageId: string };
  // Drain the agent's own earlier activity so only new items remain.
  await fetch(`${app.baseUrl}/internal/agent-api/events`, { headers: { Authorization: `Bearer ${apiKey}` } });

  const executed = await execute(app.baseUrl, messageId, await tokenForHuman(dual.email), hostServer.id);
  assert.equal(executed.status, 200, await executed.clone().text());

  const [canonicalThread] = await db.select().from(channels).where(and(eq(channels.type, "thread"), eq(channels.parentMessageId, messageId)));
  assert.ok(canonicalThread, "canonical thread exists for the canonical carrier");
  const [reply] = await findResultReply(agent.name, canonicalThread.id);
  assert.ok(reply, "the reply persists in the canonical Joint thread");
  assert.match(reply.content, /on Reply Peer/);

  const res = await fetch(`${app.baseUrl}/internal/agent-api/events`, { headers: { Authorization: `Bearer ${apiKey}` } });
  assert.equal(res.status, 200);
  const body = await res.json() as { events: Array<{ message_id?: string; content?: string }> };
  const event = body.events.find((candidate) => candidate.message_id === reply.id);
  assert.ok(event, `external preparer must receive the result reply via /events, got ${JSON.stringify(body.events.map((e) => e.message_id))}`);
  assert.match(event.content ?? "", /created channel #reply-joint-created/);
});

// #bug-triage task #29: a joint thread's local projection has no parent
// message, so the card's membership authority resolved to null and every card
// in a joint thread was refused with 403.
test("a member can confirm an action card prepared inside a Joint thread", async ({ app }) => {
  const db = getDb();
  const hostOwner = await seedUser("card-joint-thread-host");
  const peerOwner = await seedUser("card-joint-thread-peer");
  const hostServer = await createServer("Thread Host", `thread-host-${randomUUID().slice(0, 8)}`, hostOwner.id);
  const peerServer = await createServer("Thread Peer", `thread-peer-${randomUUID().slice(0, 8)}`, peerOwner.id);
  const canonical = await channelService.createChannel(hostServer.id, "thread-joint-storage", undefined, "channel");
  const hostProjection = await channelService.createChannel(hostServer.id, "thread-joint", undefined, "joint");
  const peerProjection = await channelService.createChannel(peerServer.id, "thread-joint", undefined, "joint");
  await channelService.addHuman(hostProjection.id, hostOwner.id);
  await channelService.addHuman(peerProjection.id, peerOwner.id);
  const [joint] = await db.insert(jointChannels).values({ canonicalChannelId: canonical.id, createdByServerId: hostServer.id, createdByUserId: hostOwner.id }).returning();
  await db.insert(jointChannelServers).values([
    { jointChannelId: joint!.id, serverId: hostServer.id, localChannelId: hostProjection.id, role: "host", joinedByUserId: hostOwner.id },
    { jointChannelId: joint!.id, serverId: peerServer.id, localChannelId: peerProjection.id, role: "participant", joinedByUserId: peerOwner.id },
  ]);
  await fillJointMembersFromChannelHumans();

  const agent = await createAgent(peerServer.id, "ThreadExternal", { runtime: "external", model: "external" });
  await channelService.addAgent(peerProjection.id, agent.id);
  const { apiKey } = await mintAgentCredential({ agentId: agent.id, scopes: ["send", "read", "tasks"], name: "thread-external", issuedVia: "computer", createdByUserId: null });
  app.app.set("agentOrchestrator", new AgentOrchestrator());

  const peerToken = await tokenForHuman(peerOwner.email);
  const root = await fetch(`${app.baseUrl}/api/messages`, {
    method: "POST",
    headers: authHeaders(peerToken, peerServer.id),
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ channelId: peerProjection.id, content: "thread root" }),
  });
  assert.equal(root.status, 200, await root.clone().text());
  const { id: rootId } = await root.json() as { id: string };

  const prepared = await fetch(`${app.baseUrl}/internal/agent-api/prepare-action`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ target: `#${peerProjection.name}:${rootId.slice(0, 8)}`, action: { type: "channel:create", name: "thread-joint-created" } }),
  });
  assert.equal(prepared.status, 201, await prepared.clone().text());
  const { messageId } = await prepared.json() as { messageId: string };

  const executed = await execute(app.baseUrl, messageId, peerToken, peerServer.id);
  assert.equal(executed.status, 200, await executed.clone().text());
});

// #wg-rbac:#105: a card asked in a task conversation was answered in a new
// thread on the card message, nested under the conversation and followed by
// nobody. The reply belongs in the task conversation itself, like a thread carrier's.
test("a card asked in a task conversation gets its result reply in that conversation, not in a nested thread", async ({ app }) => {
  const db = getDb();
  const owner = await seedUser("card-task-owner");
  const server = await createServer("Card Task", `card-task-${randomUUID().slice(0, 8)}`, owner.id);
  const channel = await channelService.createChannel(server.id, "card-task-room");
  await channelService.addHuman(channel.id, owner.id);
  const agent = await createAgent(server.id, "card-task-agent", { runtime: "claude" });
  await channelService.addAgent(channel.id, agent.id);
  const created = await createTasks(channel.id, "user", owner.id, [{ title: "set up the room" }], { initiatingServerId: server.id });
  const task = created.tasks[0]!;
  const conversation = (await ensureTaskConversation(task.id, { initiatingServerId: server.id }))?.conversation;
  assert.ok(conversation, "the task has a conversation");
  const conversationId = conversation.canonicalChannelId;
  const deliveries = installRecordingOrchestrator(app.app);
  installFakeIo(app.app);
  const token = await tokenForHuman(owner.email);

  const card = await prepareActionCard({
    serverId: server.id,
    requesterAgentId: agent.id,
    targetChannelId: conversationId,
    action: { type: "channel:create", name: "card-task-created", visibility: "public" },
  });
  const executed = await execute(app.baseUrl, card.messageId, token, server.id);
  assert.equal(executed.status, 200, await executed.clone().text());

  const [reply] = await findResultReply(agent.name, conversationId);
  assert.ok(reply, "the result reply is in the task conversation");
  const nested = await db.select().from(channels).where(and(eq(channels.type, "thread"), eq(channels.parentMessageId, card.messageId)));
  assert.equal(nested.length, 0, "no thread is opened on the card message");
  assert.ok(await channelService.isAgentActivelyFollowingThread(conversationId, agent.id), "the asking agent follows the task conversation");
  const [agentFact] = await db.select().from(inboxNotificationFacts).where(and(
    eq(inboxNotificationFacts.messageId, reply.id),
    eq(inboxNotificationFacts.receiverType, "agent"),
    eq(inboxNotificationFacts.receiverId, agent.id),
  ));
  assert.ok(agentFact, "the asking agent has a durable inbox fact");
  assert.equal(agentFact.unreadEligible, true, "the reply is unread for the asking agent");
  const delivered = deliveries.find((delivery) => delivery.agentId === agent.id && delivery.payload.message_id === reply.id);
  assert.ok(delivered, "the asking agent is woken with the reply");
  assert.equal(delivered.payload.mentioned, true);
});

// The card's storage is resolved for a write (getMessageStorageChannelIdForWrite).
// A Joint thread's projection is anchored on its canonical root's thread_id; a
// root that lost it (corrupt data) left the face looking like an ordinary
// thread, and the card was stored in the face, outside the Joint.
test("an action card into a Joint thread face whose canonical root lost its thread_id is refused and stores nothing", async ({ app }) => {
  const db = getDb();
  const hostOwner = await seedUser("card-face-host");
  const peerOwner = await seedUser("card-face-peer");
  const hostServer = await createServer("Face Host", `face-host-${randomUUID().slice(0, 8)}`, hostOwner.id);
  const peerServer = await createServer("Face Peer", `face-peer-${randomUUID().slice(0, 8)}`, peerOwner.id);
  const canonical = await channelService.createChannel(hostServer.id, "face-joint-storage", undefined, "channel");
  const hostProjection = await channelService.createChannel(hostServer.id, "face-joint", undefined, "joint");
  const peerProjection = await channelService.createChannel(peerServer.id, "face-joint", undefined, "joint");
  await channelService.addHuman(hostProjection.id, hostOwner.id);
  await channelService.addHuman(peerProjection.id, peerOwner.id);
  const [joint] = await db.insert(jointChannels).values({ canonicalChannelId: canonical.id, createdByServerId: hostServer.id, createdByUserId: hostOwner.id }).returning();
  await db.insert(jointChannelServers).values([
    { jointChannelId: joint!.id, serverId: hostServer.id, localChannelId: hostProjection.id, role: "host", joinedByUserId: hostOwner.id },
    { jointChannelId: joint!.id, serverId: peerServer.id, localChannelId: peerProjection.id, role: "participant", joinedByUserId: peerOwner.id },
  ]);
  await fillJointMembersFromChannelHumans();
  const agent = await createAgent(peerServer.id, "card-face-agent", { runtime: "claude" });
  await channelService.addAgent(peerProjection.id, agent.id);
  installRecordingOrchestrator(app.app);
  installFakeIo(app.app);

  const root = await createMessage(canonical.id, "user", peerOwner.id, "joint thread root");
  const face = await channelService.getOrCreateThreadForChannel(peerProjection.id, root.id, peerOwner.id, "user");
  const canonicalThreadId = face.canonicalThreadChannelId!;
  assert.ok(canonicalThreadId && canonicalThreadId !== face.id, "the face stores in a separate canonical thread");
  const prepareIn = (targetChannelId: string, name: string) => prepareActionCard({
    serverId: peerServer.id,
    requesterAgentId: agent.id,
    targetChannelId,
    action: { type: "channel:create", name, visibility: "public" },
  });
  const storedIn = (channelIds: string[]) => db.select({ id: messages.id }).from(messages).where(inArray(messages.channelId, channelIds));

  await db.update(messages).set({ threadId: null }).where(eq(messages.id, root.id));
  // The prepare's access check (canAgentPostToChannel) reads the same
  // projection and refuses first.
  await assert.rejects(prepareIn(face.id, "card-face-refused"),
    (err: unknown) => err instanceof ActionCardError && err.code === "TARGET_NOT_ACCESSIBLE");
  // The write's own storage resolution, which the card's transaction runs
  // (and every writer under lockAndResolveMessageStorage), refuses it too:
  // the backstop if the projection goes between that check and the write.
  for (const resolve of [
    () => db.transaction((tx) => channelService.getMessageStorageChannelIdForWrite(tx, face.id)),
    () => db.transaction((tx) => channelService.lockAndResolveMessageStorage(tx, face.id)),
  ]) {
    const sink = new MemoryTraceSink();
    await assert.rejects(
      withTraceRoot(new BasicTracer({ sink }), "test.write", { surface: "server", kind: "server" }, resolve),
      JointChannelAccessChangedError,
    );
    const refused = sink.getAllSpans().flatMap((span) => span.events)
      .find((event) => event.name === "message_storage.joint_face.unresolved_refused");
    assert.deepEqual(refused?.attrs, { target_type: "thread" });
  }
  // Reads still resolve the face to itself (nothing is written through them).
  assert.equal(await channelService.getMessageStorageChannelIdWithExecutor(db, face.id), face.id);
  assert.deepEqual(await storedIn([face.id, canonicalThreadId]), [], "no carrier in the face or the canonical thread");
  assert.deepEqual(await db.select({ id: actionCards.id }).from(actionCards).where(eq(actionCards.requesterAgentId, agent.id)), [], "no card row");

  // An ordinary thread on the same server is unaffected.
  const room = await channelService.createChannel(peerServer.id, `card-face-room-${randomUUID().slice(0, 8)}`);
  await channelService.addHuman(room.id, peerOwner.id);
  await channelService.addAgent(room.id, agent.id);
  const ordinaryRoot = await createMessage(room.id, "user", peerOwner.id, "ordinary root");
  const ordinaryThread = await channelService.getOrCreateThread(ordinaryRoot.id, peerOwner.id, "user");
  const ordinaryCard = await prepareIn(ordinaryThread.id, "card-face-ordinary");
  assert.deepEqual(await storedIn([ordinaryThread.id]), [{ id: ordinaryCard.messageId }]);

  // The anchor restored, the face posts into the canonical thread again.
  await db.update(messages).set({ threadId: canonicalThreadId }).where(eq(messages.id, root.id));
  const repaired = await prepareIn(face.id, "card-face-repaired");
  assert.deepEqual(await storedIn([face.id, canonicalThreadId]), [{ id: repaired.messageId }]);
});

// The reply addresses whoever asked by handle (`@name`), where the conversation's agents read it: only a live account
// is addressed (platform/actors.ts isLiveAgentRow, isLiveUserRow). An agent whose server was closed keeps its row
// (`deleted_at` NULL), a retired person keeps theirs: neither is written as a handle.
test("no result reply addresses a requester that is not a live account: an agent of a closed server, a retired person", async ({ app }) => {
  const db = getDb();
  const owner = await seedUser("card-reply-live-owner");
  const server = await createServer("Card Reply Live", `card-reply-live-${randomUUID().slice(0, 8)}`, owner.id);
  const channel = await channelService.createChannel(server.id, "card-reply-live-room");
  await channelService.addHuman(channel.id, owner.id);
  const agent = await createAgent(server.id, "card-reply-live-agent", { runtime: "claude" });
  await channelService.addAgent(channel.id, agent.id);
  const asker = await seedUser("card-reply-live-asker");
  await db.insert(serverMembers).values({ serverId: server.id, userId: asker.id, role: "member" });
  await channelService.addHuman(channel.id, asker.id);
  installRecordingOrchestrator(app.app);
  installFakeIo(app.app);

  const prepare = () => prepareActionCard({ serverId: server.id, requesterAgentId: agent.id, targetChannelId: channel.id, action: { type: "channel:create", name: `live-${randomUUID().slice(0, 8)}`, visibility: "public" } });
  const reply = (messageId: string, outcome: Parameters<typeof postActionCardResultReply>[0]["outcome"]) => postActionCardResultReply({
    io: app.app.get("io"), orchestrator: app.app.get("agentOrchestrator"), messageId, confirmerUserId: owner.id, outcome,
  });
  const repliesIn = async (messageId: string) => {
    const [thread] = await db.select().from(channels).where(and(eq(channels.type, "thread"), eq(channels.parentMessageId, messageId)));
    return thread ? db.select().from(messages).where(and(eq(messages.channelId, thread.id), eq(messages.systemSubtype, "action_card.result_reply"))) : [];
  };
  const failed = (action: unknown) => ({ kind: "failed" as const, action: action as never, reason: "the name is taken" });

  // The agent that asked: its server closed since, then reopened.
  const byAgent = await prepare();
  const [stored] = await db.select({ actionMetadata: messages.actionMetadata }).from(messages).where(eq(messages.id, byAgent.messageId));
  const action = (stored!.actionMetadata as { action: unknown }).action;
  await db.update(servers).set({ deletedAt: new Date() }).where(eq(servers.id, server.id));
  await reply(byAgent.messageId, failed(action));
  assert.deepEqual(await repliesIn(byAgent.messageId), [], "nothing is written to an agent of a closed server");
  await db.update(servers).set({ deletedAt: null }).where(eq(servers.id, server.id));
  await reply(byAgent.messageId, failed(action));
  assert.equal((await repliesIn(byAgent.messageId)).filter((row) => row.content.startsWith(`@${agent.name} `)).length, 1, "reopened: the agent is a live account again");

  // The person who asked: retired since, then not.
  const byPerson = await prepare();
  await db.update(actionCards).set({ requesterAgentId: null, requesterUserId: asker.id }).where(eq(actionCards.messageId, byPerson.messageId));
  await db.update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, asker.id));
  await reply(byPerson.messageId, { kind: "expired" });
  assert.deepEqual(await repliesIn(byPerson.messageId), [], "nothing is written to a retired person");
  await db.update(users).set({ retiredAt: null, retiredReason: null }).where(eq(users.id, asker.id));
  await reply(byPerson.messageId, { kind: "expired" });
  assert.equal((await repliesIn(byPerson.messageId)).filter((row) => row.content.includes(`@${asker.name}`)).length, 1);
});
