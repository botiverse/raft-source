import { createApiTest } from "../test/integration/apiTest";
/**
 * DM thread delivery (#triage:6c4793a3): in a 1:1 DM both people follow every
 * thread of it, so a reply with no @mention reaches the other participant the
 * way a followed-thread reply does (agent delivery, a `dm_participant` follow
 * row, a thread inbox fact), unless they explicitly unfollowed.
 * Channel threads keep the follow-only rule.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { inboxNotificationFacts, messages, notificationOutbox, threadFollows, users } from "../db/schema";
import { accessTokenForTest, fixturePasswordHash } from "../test/integration/credentials";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel, findOrCreateAgentDM, findOrCreateDM, getOrCreateThread, unfollowThread } from "../services/channelService";
import { createMessage } from "../services/messageService";
import { createServer } from "../services/serverService";
import { ensureTaskConversation } from "../services/taskConversationService";
import * as taskService from "../services/taskService";
import { waitForRequestSpans } from "../test/handlerTraceEvents";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

type Delivery = { channelId: string; agentId: string };

function installRecordingOrchestrator(app: { set: (key: string, value: unknown) => void }): Delivery[] {
  const deliveries: Delivery[] = [];
  const deliverMessage = async () => ({ status: "queued" as const });
  app.set("agentOrchestrator", {
    deliverMessage,
    deliverMessagesOnChannel: (channelId: string, batch: ReadonlyArray<{ agentId: string }>) => batch.map(({ agentId }) => {
      deliveries.push({ channelId, agentId });
      return deliverMessage();
    }),
    loadDeliveryGates: async () => null,
    recordAgentRaftAction: async () => {},
  });
  return deliveries;
}

/** Records the request spans, whose events include each inbox fact decision. */
function installTraceSink(app: { set: (key: string, value: unknown) => void }): MemoryTraceSink {
  const sink = new MemoryTraceSink();
  app.set("serverTracer", new BasicTracer({ sink }));
  return sink;
}

/** The inbox fact decision traced for one receiver of one message (suppressed facts are traced, not stored). */
async function factDecision(sink: MemoryTraceSink, messageId: string, receiverId: string) {
  const [decision] = await waitForRequestSpans(() => sink.getAllSpans().flatMap((span) => span.events).filter((event) => (
    event.name === "inbox.notification_fact.decision"
    && event.attrs?.message_id === messageId
    && event.attrs?.receiver_id === receiverId
  )));
  return decision;
}

async function setup(slug: string) {
  const [human] = await getDb().insert(users).values({
    email: `${slug}-${randomUUID()}@slock.test`,
    name: `${slug}-${randomUUID().slice(0, 8)}`,
    displayName: `${slug} human`,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date("2026-01-01T00:00:00.000Z"),
  }).returning();
  const server = await createServer(`DmThread ${slug}`, `${slug}-${randomUUID()}`, human!.id);
  const agent = await createAgent(server.id, `${slug}-bot-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  const { apiKey } = await mintAgentCredential({
    agentId: agent.id,
    scopes: ["send", "read", "tasks", "channels"],
    name: `dm-thread-${randomUUID().slice(0, 6)}`,
    issuedVia: "computer", createdByUserId: null,
  });
  const dm = await findOrCreateDM(server.id, human!.id, agent.id);
  assert.ok(dm);
  return { human: human!, server, agent, key: apiKey, dm, humanToken: await accessTokenForTest(human!.id) };
}

async function humanSend(baseUrl: string, token: string, serverId: string, channelId: string, content: string) {
  const res = await fetch(`${baseUrl}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Server-Id": serverId },
    body: JSON.stringify({ channelId, content }),
  });
  const body = await res.json() as { id?: string };
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

async function agentPost(baseUrl: string, apiKey: string, path: string, body: unknown) {
  const res = await fetch(`${baseUrl}/internal/agent-api/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

async function follow(threadChannelId: string, followerType: "user" | "agent", followerId: string) {
  const [row] = await getDb().select().from(threadFollows).where(and(
    eq(threadFollows.threadChannelId, threadChannelId),
    eq(threadFollows.followerType, followerType),
    eq(threadFollows.followerId, followerId),
  ));
  return row ?? null;
}

async function factFor(messageId: string, receiverType: "user" | "agent", receiverId: string) {
  const [row] = await getDb().select().from(inboxNotificationFacts).where(and(
    eq(inboxNotificationFacts.messageId, messageId),
    eq(inboxNotificationFacts.receiverType, receiverType),
    eq(inboxNotificationFacts.receiverId, receiverId),
  ));
  return row ?? null;
}

test("a human's unmentioned reply in a thread on their own DM message reaches the DM's agent until it unfollows", async ({ app }) => {
  const deliveries = installRecordingOrchestrator(app.app);
  const sink = installTraceSink(app.app);
  const { human, server, agent, key, dm, humanToken } = await setup("dmt-human");
  const root = await createMessage(dm.id, "user", human.id, "please look at this");
  const thread = await getOrCreateThread(root.id, human.id, "user");

  const first = await humanSend(app.baseUrl, humanToken, server.id, thread.id, "more detail, no mention");
  assert.deepEqual(deliveries.filter((d) => d.channelId === thread.id).map((d) => d.agentId), [agent.id], "the agent gets the reply as a follower would");
  const agentFollow = await follow(thread.id, "agent", agent.id);
  assert.equal(agentFollow?.reason, "dm_participant");
  assert.equal(agentFollow?.unfollowedAt, null);
  const fact = await factFor(first.id!, "agent", agent.id);
  assert.equal(fact?.kind, "thread");
  assert.equal(fact?.personalMention, false, "delivered as a follower, not as a mention");
  assert.equal((await follow(thread.id, "user", human.id))?.reason, "replied", "the sender's own follow is unchanged");

  // (a) An explicit unfollow is kept: the next unmentioned reply does not reach the agent.
  const unfollow = await agentPost(app.baseUrl, key, "threads/unfollow", { thread: thread.id });
  assert.equal(unfollow.status, 200, JSON.stringify(unfollow.body));
  deliveries.length = 0;
  const second = await humanSend(app.baseUrl, humanToken, server.id, thread.id, "still no mention");
  assert.deepEqual(deliveries.filter((d) => d.channelId === thread.id), [], "an unfollowed DM thread is not delivered");
  assert.ok((await follow(thread.id, "agent", agent.id))?.unfollowedAt, "the reply does not undo the unfollow");
  // The agent is still a receiver candidate, marked as an explicit unfollower: traced, not stored.
  assert.equal((await factDecision(sink, second.id!, agent.id))?.attrs?.suppression_reason, "unfollowed_thread_ordinary");
  assert.equal(await factFor(second.id!, "agent", agent.id), null);
});

test("an agent's reply in a thread on its own DM message makes the DM's human a follower until they unfollow", async ({ app }) => {
  installRecordingOrchestrator(app.app);
  const sink = installTraceSink(app.app);
  const { human, agent, key, dm } = await setup("dmt-agent");
  const root = await createMessage(dm.id, "agent", agent.id, "I made a plan");

  const sent = await agentPost(app.baseUrl, key, "send", {
    target: `dm:@${human.name}:${root.id.slice(0, 8)}`,
    content: "step one is done",
    seenUpToSeq: root.seq,
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.state, "sent");
  const messageId = sent.body.messageId as string;
  const fact = await factFor(messageId, "user", human.id);
  assert.equal(fact?.kind, "thread");
  const threadId = fact!.sourceChannelId;
  assert.equal((await follow(threadId, "user", human.id))?.reason, "dm_participant");

  // (b) The person unfollows: the agent's next reply gives them no fact and no notification.
  await unfollowThread(human.id, threadId);
  const [latest] = await getDb().select({ seq: messages.seq }).from(messages).where(eq(messages.id, messageId));
  const again = await agentPost(app.baseUrl, key, "send", {
    target: `dm:@${human.name}:${root.id.slice(0, 8)}`,
    content: "step two is done",
    seenUpToSeq: latest!.seq,
  });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.state, "sent");
  const againId = again.body.messageId as string;
  assert.equal(await factFor(againId, "user", human.id), null);
  assert.equal((await factDecision(sink, againId, human.id))?.attrs?.suppression_reason, "unfollowed_thread_ordinary");
  const outbox = await getDb().select({ receiverId: notificationOutbox.receiverId }).from(notificationOutbox)
    .where(eq(notificationOutbox.messageId, againId));
  assert.deepEqual(outbox, [], "no notification for an explicit unfollower");
  assert.ok((await follow(threadId, "user", human.id))?.unfollowedAt, "the reply does not undo the unfollow");
});

test("a DM task conversation reaches the DM's agent like a DM thread", async ({ app }) => {
  const deliveries = installRecordingOrchestrator(app.app);
  const { human, server, agent, dm, humanToken } = await setup("dmt-task");
  const { tasks: [task] } = await taskService.createTasks(dm.id, "user", human.id, [{ title: "book the venue" }]);
  const ensured = await ensureTaskConversation(task!.id);
  assert.ok(ensured);
  const conversationId = ensured.conversation.canonicalChannelId;
  assert.equal(await follow(conversationId, "agent", agent.id), null, "the agent is not a follower before a reply");

  deliveries.length = 0;
  const reply = await humanSend(app.baseUrl, humanToken, server.id, conversationId, "any venue near the station, no mention");
  assert.deepEqual(deliveries.filter((d) => d.channelId === conversationId).map((d) => d.agentId), [agent.id]);
  const agentFollow = await follow(conversationId, "agent", agent.id);
  assert.equal(agentFollow?.reason, "dm_participant");
  assert.equal(agentFollow?.parentTaskId, task!.id);
  assert.equal((await factFor(reply.id!, "agent", agent.id))?.kind, "task");
});

test("an agent-agent DM thread reaches the other agent", async ({ app }) => {
  const deliveries = installRecordingOrchestrator(app.app);
  const { server, agent, key } = await setup("dmt-agents");
  const peer = await createAgent(server.id, `dmt-peer-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  const dm = await findOrCreateAgentDM(server.id, agent.id, peer.id);
  assert.ok(dm);
  const root = await createMessage(dm.id, "agent", agent.id, "my own root");

  deliveries.length = 0;
  const sent = await agentPost(app.baseUrl, key, "send", {
    target: `dm:@${peer.name}:${root.id.slice(0, 8)}`,
    content: "a follow-up, no mention",
    seenUpToSeq: root.seq,
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.state, "sent");
  const fact = await factFor(sent.body.messageId as string, "agent", peer.id);
  assert.equal(fact?.kind, "thread");
  assert.deepEqual(deliveries.filter((d) => d.channelId === fact!.sourceChannelId).map((d) => d.agentId), [peer.id]);
  assert.equal((await follow(fact!.sourceChannelId, "agent", peer.id))?.reason, "dm_participant");
});

test("a channel thread still reaches only its followers (regression guard)", async ({ app }) => {
  const deliveries = installRecordingOrchestrator(app.app);
  const { human, server, agent, humanToken } = await setup("dmt-channel");
  const channel = await createChannel(server.id, `dmt-channel-${randomUUID().slice(0, 6)}`);
  await addHuman(channel.id, human.id);
  await addAgent(channel.id, agent.id);
  const root = await createMessage(channel.id, "user", human.id, "channel root");
  const thread = await getOrCreateThread(root.id, human.id, "user");

  const reply = await humanSend(app.baseUrl, humanToken, server.id, thread.id, "channel reply, no mention");
  assert.deepEqual(deliveries.filter((d) => d.channelId === thread.id), [], "a channel member who does not follow gets nothing");
  assert.equal(await follow(thread.id, "agent", agent.id), null);
  assert.equal(await factFor(reply.id!, "agent", agent.id), null);
});
