import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
// Notifications noise cut, step 1c: an agents-only system message kind
// (SYSTEM_MESSAGE_AUDIENCE) is persisted with its whole agent text, so an
// agent reads in history exactly what it was told live, and no human surface
// shows it: history, around reads, search, thread reply counts, inbox facts,
// sockets.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { inboxNotificationFacts, messages, users } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel, findOrCreateDM, getOrCreateThread, recordThreadFollow } from "../services/channelService";
import { broadcastSystemMessage, createMessage } from "../services/messageService";
import { createServer } from "../services/serverService";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

type Delivery = { agentId: string; content: string; messageId: unknown };
type EmittedEvent = { room: string; event: string; payload: unknown };

function installRecordingOrchestrator(app: { set: (key: string, value: unknown) => void }): Delivery[] {
  const deliveries: Delivery[] = [];
  const deliverMessage = async (agentId: string, payload: Record<string, unknown>) => {
    deliveries.push({ agentId, content: String(payload.content), messageId: payload.message_id });
    return { status: "queued" as const, reason: "test" };
  };
  app.set("agentOrchestrator", {
    deliverMessage,
    deliverMessagesOnChannel: (_channelId: string, batch: ReadonlyArray<{ agentId: string; message: Record<string, unknown> }>) =>
      batch.map(({ agentId, message }) => deliverMessage(agentId, message)),
    loadDeliveryGates: async () => null,
    recordAgentRaftAction: async () => {},
    // The agent update route drops its cached config.
    evictCache: () => {},
  });
  return deliveries;
}

/** Every emit to any room, so a test can say no human socket heard of a message. */
function installFakeIo(app: { set: (key: string, value: unknown) => void }): EmittedEvent[] {
  const events: EmittedEvent[] = [];
  const joiner = { socketsJoin(_room: string) {}, async fetchSockets() { return []; } };
  const emitter = (rooms: string[]) => ({
    emit(event: string, payload: unknown) {
      for (const room of rooms) events.push({ room, event, payload });
    },
    to: (room: string | string[]) => emitter([...rooms, ...(Array.isArray(room) ? room : [room])]),
  });
  app.set("io", {
    to: (room: string | string[]) => emitter(Array.isArray(room) ? room : [room]),
    in: () => ({ ...joiner, in: () => joiner }),
    local: { in: () => joiner },
  });
  return events;
}

const mentionsMessage = (events: EmittedEvent[], messageId: string) =>
  events.filter((event) => JSON.stringify(event.payload ?? null).includes(messageId));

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

function humanHeaders(token: string, serverId: string) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Server-Id": serverId };
}

async function agentKey(agentId: string) {
  const { apiKey } = await mintAgentCredential({
    agentId,
    scopes: ["send", "read", "tasks", "channels"],
    name: `agent-only-${randomUUID().slice(0, 6)}`,
    issuedVia: "computer",
    createdByUserId: null,
  });
  return apiKey;
}

async function agentHistoryText(baseUrl: string, apiKey: string, target: string) {
  const res = await fetch(`${baseUrl}/internal/agent-api/history?channel=${encodeURIComponent(target)}&limit=20&consume=false`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return text;
}

async function humanHistory(baseUrl: string, token: string, serverId: string, channelId: string) {
  const res = await fetch(`${baseUrl}/api/messages/channel/${channelId}`, { headers: humanHeaders(token, serverId) });
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json() as { messages: Array<{ id: string; content: string }> }).messages;
}

/** GET /sync for one conversation: the ids a person's client would gap-fill. */
async function humanSyncIds(baseUrl: string, token: string, serverId: string, channelId: string) {
  const res = await fetch(`${baseUrl}/api/messages/sync?since_seq=0&channel_id=${channelId}`, { headers: humanHeaders(token, serverId) });
  assert.equal(res.status, 200, await res.clone().text());
  return ((await res.json()) as Array<{ id: string }>).map((message) => message.id);
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 300));
}

test("an unfollow reason is in agents' thread history, verbatim, and on no human surface", async ({ app }) => {
  const deliveries = installRecordingOrchestrator(app.app);
  const events = installFakeIo(app.app);
  const owner = await seedUser("agent-only-owner");
  const server = await createServer("Agent Only", `agent-only-${randomUUID().slice(0, 8)}`, owner.id);
  const channel = await createChannel(server.id, `agent-only-${randomUUID().slice(0, 6)}`);
  await addHuman(channel.id, owner.id);
  const leaver = await createAgent(server.id, `leaver-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  const stayer = await createAgent(server.id, `stayer-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await addAgent(channel.id, leaver.id);
  await addAgent(channel.id, stayer.id);
  const leaverKey = await agentKey(leaver.id);
  const stayerKey = await agentKey(stayer.id);
  const ownerToken = await tokenForHuman(owner.email);

  const parent = await createMessage(channel.id, "user", owner.id, "who takes this?");
  const thread = await getOrCreateThread(parent.id, owner.id, "user");
  const reply = await createMessage(thread.id, "user", owner.id, "a person's reply");
  await recordThreadFollow("user", owner.id, thread.id, parent.id, "manual", { joinedThroughSeq: "latest" });
  const target = `#${channel.name}:${parent.id.slice(0, 8)}`;
  for (const key of [leaverKey, stayerKey]) {
    const followed = await fetch(`${app.baseUrl}/internal/agent-api/threads/follow`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ thread: target }),
    });
    assert.equal(followed.status, 200, await followed.text());
  }

  const reason = "handed off to the owner; ping @stayer for the rest";
  const unfollow = await fetch(`${app.baseUrl}/internal/agent-api/threads/unfollow`, {
    method: "POST",
    headers: { Authorization: `Bearer ${leaverKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ thread: target, reason }),
  });
  assert.equal(unfollow.status, 200, await unfollow.text());
  await settle();

  const [notice] = await getDb().select().from(messages)
    .where(and(eq(messages.channelId, thread.id), eq(messages.systemSubtype, "channel.self_unfollow_thread")));
  assert.ok(notice, "the notice is persisted");
  const text = `@${leaver.name} stopped following this thread: ${reason}`;
  assert.equal(notice!.content, text);

  // Agents: the thread history carries the whole text. It is `skip` (no inbox
  // fact): nobody is woken, so there is no live copy that could differ.
  const stayerHistory = await agentHistoryText(app.baseUrl, stayerKey, target);
  assert.ok(stayerHistory.includes(JSON.stringify(text).slice(1, -1)), stayerHistory.slice(0, 2000));
  assert.deepEqual(deliveries.filter((delivery) => delivery.messageId === notice!.id), []);

  // People: history, around read, search, reply count, inbox facts, sockets.
  const history = await humanHistory(app.baseUrl, ownerToken, server.id, thread.id);
  assert.deepEqual(history.map((message) => message.id), [reply.id]);
  assert.deepEqual(await humanSyncIds(app.baseUrl, ownerToken, server.id, thread.id), [reply.id]);
  const context = await fetch(`${app.baseUrl}/api/messages/context/${notice!.id}`, { headers: humanHeaders(ownerToken, server.id) });
  assert.equal(context.status, 404);
  const replyContext = await fetch(`${app.baseUrl}/api/messages/context/${reply.id}`, { headers: humanHeaders(ownerToken, server.id) });
  assert.equal(replyContext.status, 200);
  const replyContextBody = await replyContext.json() as { messages: Array<{ id: string }> };
  assert.ok(!replyContextBody.messages.some((message) => message.id === notice!.id), "not a neighbour either");
  const search = await fetch(`${app.baseUrl}/api/messages/search?q=${encodeURIComponent("handed")}`, { headers: humanHeaders(ownerToken, server.id) });
  assert.equal(search.status, 200);
  const searchBody = await search.json() as { results: Array<{ id: string }> };
  assert.ok(!searchBody.results.some((result) => result.id === notice!.id));
  const threads = await fetch(`${app.baseUrl}/api/channels/${channel.id}/threads?parentMessageIds=${parent.id}`, { headers: humanHeaders(ownerToken, server.id) });
  assert.equal(threads.status, 200, await threads.clone().text());
  const summaries = await threads.json() as Record<string, { replyCount: number; lastReplyAt: string | null; unreadCount: number; firstUnreadMessageId: string | null; followed: boolean }>;
  assert.equal(summaries[parent.id]?.replyCount, 1, JSON.stringify(summaries));
  assert.equal(summaries[parent.id]?.followed, true);
  assert.equal(summaries[parent.id]?.unreadCount, 0, "the person's thread chip has nothing unread");
  assert.equal(summaries[parent.id]?.firstUnreadMessageId, null);
  assert.equal(new Date(summaries[parent.id]!.lastReplyAt!).getTime(), reply.createdAt.getTime(), "the last reply is the person's");
  const humanFacts = await getDb().select().from(inboxNotificationFacts)
    .where(and(eq(inboxNotificationFacts.messageId, notice!.id), eq(inboxNotificationFacts.receiverType, "user")));
  assert.deepEqual(humanFacts, []);
  assert.deepEqual(mentionsMessage(events, notice!.id), [], "no socket event names it (message:new, thread:updated)");
});

test("a role change: the person sees the notice; the agent gets notice and hint, the hint persisted as it was delivered", async ({ app }) => {
  const deliveries = installRecordingOrchestrator(app.app);
  const events = installFakeIo(app.app);
  const owner = await seedUser("role-hint-owner");
  const server = await createServer("Role Hint", `role-hint-${randomUUID().slice(0, 8)}`, owner.id);
  const agent = await createAgent(server.id, `role-hint-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  const key = await agentKey(agent.id);
  const ownerToken = await tokenForHuman(owner.email);

  const promote = await fetch(`${app.baseUrl}/api/agents/${agent.id}`, {
    method: "PATCH",
    headers: humanHeaders(ownerToken, server.id),
    body: JSON.stringify({ serverRole: "admin" }),
  });
  assert.equal(promote.status, 200, await promote.text());
  await settle();

  const dm = await findOrCreateDM(server.id, owner.id, agent.id);
  assert.ok(dm);
  const rows = await getDb().select().from(messages)
    .where(and(eq(messages.channelId, dm!.id), eq(messages.messageType, "system")))
    .orderBy(messages.seq);
  const hint = rows.find((row) => row.systemSubtype === "agent.server_role_hint");
  const notice = rows.find((row) => row.systemSubtype === "agent.server_role_changed");
  assert.ok(hint && notice, JSON.stringify(rows.map((row) => row.systemSubtype)));
  assert.match(hint!.content, /^Your server role is now admin; .*`raft server info`/);
  assert.ok(!notice!.content.includes("raft server info"), "the notice carries no agent hint");
  assert.ok(notice!.seq > hint!.seq, "the notice stays the DM's latest message");

  // The agent: both live, the hint's live text is its persisted text, and its
  // DM history has both.
  const toAgent = deliveries.filter((delivery) => delivery.agentId === agent.id);
  assert.deepEqual(new Set(toAgent.map((delivery) => delivery.messageId)), new Set([hint!.id, notice!.id]));
  assert.equal(toAgent.length, 2);
  assert.equal(toAgent.find((delivery) => delivery.messageId === hint!.id)!.content, hint!.content);
  const agentHistory = await agentHistoryText(app.baseUrl, key, `dm:@${owner.name}`);
  for (const row of [hint!, notice!]) {
    assert.ok(agentHistory.includes(JSON.stringify(row.content).slice(1, -1)), agentHistory.slice(0, 2000));
  }
  const [agentFact] = await getDb().select().from(inboxNotificationFacts)
    .where(and(eq(inboxNotificationFacts.messageId, hint!.id), eq(inboxNotificationFacts.receiverId, agent.id)));
  assert.equal(agentFact?.unreadEligible, true, "unread for the agent");

  // The person: the notice only.
  const history = await humanHistory(app.baseUrl, ownerToken, server.id, dm!.id);
  assert.ok(history.some((message) => message.id === notice!.id));
  assert.ok(!history.some((message) => message.id === hint!.id));
  const synced = await humanSyncIds(app.baseUrl, ownerToken, server.id, dm!.id);
  assert.ok(synced.includes(notice!.id) && !synced.includes(hint!.id), JSON.stringify(synced));
  const humanFacts = await getDb().select().from(inboxNotificationFacts)
    .where(and(eq(inboxNotificationFacts.messageId, hint!.id), eq(inboxNotificationFacts.receiverType, "user")));
  assert.deepEqual(humanFacts, []);
  assert.ok(mentionsMessage(events, notice!.id).some((event) => event.event === "message:new"), "the notice reaches the person's socket");
  assert.deepEqual(mentionsMessage(events, hint!.id), [], "the hint reaches no socket");

  // An agents-only row as the DM's newest message: the DM list still previews the notice.
  await broadcastSystemMessage(app.app.get("io") as never, app.app.get("agentOrchestrator") as never, dm!.id, "a later agents-only hint", {
    inboxFactPolicy: { mode: "record", producer: "agent.server_role_hint", reason: "test", causalActor: { type: "user", id: owner.id } },
    targetAgentIds: [agent.id],
  });
  const dmList = await fetch(`${app.baseUrl}/api/channels/dm`, { headers: humanHeaders(ownerToken, server.id) });
  assert.equal(dmList.status, 200);
  const dmRow = (await dmList.json() as Array<{ id: string; lastMessagePreview?: string | null }>).find((row) => row.id === dm!.id);
  assert.ok(dmRow, "the DM is listed");
  assert.equal(dmRow!.lastMessagePreview, notice!.content);
});
