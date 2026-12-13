import { fixturePasswordHash } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, desc, eq, isNull, sql } from "drizzle-orm";

import { AGENT_LOUNGE_FEATURE_FLAG_KEY, agentLoungeSlug, asServerId, formatAgentMessageTarget, type AgentMessageLike } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { actionCards, agentLoungeLegacyNames, agentLounges, agents, channelAgents, channelHumans, channels, featureFlagRules, featureFlags, messageMentions, messages, serverMembers, threadFollows, users } from "../db/schema";
import { createAgent, deleteAgent } from "../services/agentService";
import { AGENT_LOUNGE_JOIN_REFUSAL, cachedLoungeChannelIdsInServer, listedLoungeChannelIds, listListedLoungesInServer, LOUNGE_IDS_CACHE_TTL_MS, openOrCreateAgentLounge, type LoungeFollowMemo } from "../services/agentLoungeService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { canAgentPostToChannel, ChannelNameTakenError, createChannel, findOrCreateUserDM, getOrCreateThread, listChannelsForAgent, listListedLoungesWithoutDm, resolveAgentFacingChannelRef, resolveChannelByName, updateChannel } from "../services/channelService";
import { createMessage, resolveAgentConversationIdentity } from "../services/messageService";
import { assertActionCardWritableByUser, canPersonAnswerQuestionIn, prepareActionCard } from "../services/actionCardsService";
import { createServer } from "../services/serverService";
import { ensureTaskConversation } from "../services/taskConversationService";
import { createTasks } from "../services/taskService";
import { seedBoundGuest } from "../test/guestFixture";

// Agent Lounge v0 (#proj-chat:#15), open posting: one public channel per agent
// whose only member is that agent. Every non-guest person and every agent of
// the Server may post there without joining, and takes part through its
// threads (a top-level post follows its own thread); top-level messages reach
// only the lounge's agent. It is not in other agents' channel list; Guests
// cannot see it.
const test = createApiTest();

async function seedUser(name: string) {
  const [user] = await getDb().insert(users).values({
    email: `${name}@slock.test`,
    name,
    displayName: name,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

async function login(baseUrl: string, email: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "password123" }),
  });
  assert.equal(response.status, 200);
  return ((await response.json()) as { accessToken: string }).accessToken;
}

async function enableLoungeFlag(serverId: string) {
  await getDb().insert(featureFlags)
    .values({ key: AGENT_LOUNGE_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false })
    .onConflictDoNothing();
  await getDb().insert(featureFlagRules).values({
    id: randomUUID(),
    flagKey: AGENT_LOUNGE_FEATURE_FLAG_KEY,
    stage: "server",
    priority: 0,
    decision: "allow",
    values: [serverId],
  });
}

/** A Server with an owner, a member, a Guest, the lounge's agent and another agent (server admin role). */
async function seedWorld(baseUrl: string, options: { flag?: boolean } = {}) {
  const tag = randomUUID().slice(0, 8);
  const owner = await seedUser(`lounge-owner-${tag}`);
  const member = await seedUser(`lounge-member-${tag}`);
  const guest = await seedUser(`lounge-guest-${tag}`);
  const server = await createServer("Lounge", `lounge-${tag}`, owner.id);
  await getDb().insert(serverMembers).values({ serverId: server.id, userId: member.id, role: "member" });
  const room = await createChannel(server.id, `lounge-room-${tag}`, undefined, "channel", { type: "user", id: owner.id });
  await seedBoundGuest({ serverId: server.id, userId: guest.id, channelId: room.id });
  const host = await createAgent(server.id, `host${tag}`, { runtime: "codex" });
  const other = await createAgent(server.id, `other${tag}`, { runtime: "codex" });
  const otherKey = (await mintAgentCredential({ agentId: other.id, scopes: ["channels", "read", "send"], name: "other", issuedVia: "human", createdByUserId: owner.id })).apiKey;
  const hostKey = (await mintAgentCredential({ agentId: host.id, scopes: ["channels", "read", "send"], name: "host", issuedVia: "human", createdByUserId: owner.id })).apiKey;
  if (options.flag !== false) await enableLoungeFlag(server.id);
  const tokens = {
    owner: await login(baseUrl, owner.email),
    member: await login(baseUrl, member.email),
    guest: await login(baseUrl, guest.email),
  };
  const human = (as: keyof typeof tokens, method: string, path: string, body?: unknown) => fetch(`${baseUrl}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${tokens[as]}`, "Content-Type": "application/json", "X-Server-Id": server.id },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const agentApi = (key: string, method: string, path: string, body?: unknown) => fetch(`${baseUrl}/internal/agent-api${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { tag, owner, member, guest, server, room, host, other, otherKey, hostKey, human, agentApi };
}

type World = Awaited<ReturnType<typeof seedWorld>>;

/** A database error from the guard triggers (Drizzle wraps it; the message is on the cause). */
function guardError(pattern: RegExp) {
  return (error: unknown) => {
    const cause = (error as { cause?: { message?: string } }).cause;
    assert.match(String(cause?.message ?? error), pattern);
    return true;
  };
}

async function openLounge(world: World, as: "owner" | "member" = "member") {
  const response = await world.human(as, "POST", `/agents/${world.host.id}/lounge`);
  assert.ok(response.status === 200 || response.status === 201, `open: ${response.status}`);
  return (await response.json()) as { channel: { id: string; name: string; type: string; loungeAgentId: string }; joined: boolean; canPost: boolean };
}

test("finding (GET): the same gates as opening, the same answer once it exists, 404 agent_lounge_not_found before and after deletion, and never creates one (reverse: GET created it)", async ({ app }) => {
  const off = await seedWorld(app.baseUrl, { flag: false });
  assert.equal((await off.human("member", "GET", `/agents/${off.host.id}/lounge`)).status, 404);

  const world = await seedWorld(app.baseUrl);
  assert.equal((await world.human("guest", "GET", `/agents/${world.host.id}/lounge`)).status, 403);
  assert.equal((await world.human("member", "GET", `/agents/${randomUUID()}/lounge`)).status, 404);

  const before = await world.human("member", "GET", `/agents/${world.host.id}/lounge`);
  assert.equal(before.status, 404);
  assert.equal(((await before.json()) as { code: string }).code, "agent_lounge_not_found");
  assert.equal((await getDb().select().from(agentLounges).where(eq(agentLounges.agentId, world.host.id))).length, 0, "GET made no lounge");

  const opened = await openLounge(world);
  const found = await world.human("member", "GET", `/agents/${world.host.id}/lounge`);
  assert.equal(found.status, 200);
  assert.deepEqual(await found.json(), opened, "the same answer as opening it");

  await getDb().update(channels).set({ deletedAt: new Date() }).where(eq(channels.id, opened.channel.id));
  const gone = await world.human("member", "GET", `/agents/${world.host.id}/lounge`);
  assert.equal(gone.status, 404);
  assert.equal(((await gone.json()) as { code: string }).code, "agent_lounge_not_found");
});

test("opening: 404 with the flag off, 403 for a Guest, created once; posting joins nobody (reverse: the first post joined)", async ({ app }) => {
  const off = await seedWorld(app.baseUrl, { flag: false });
  assert.equal((await off.human("member", "POST", `/agents/${off.host.id}/lounge`)).status, 404);

  const world = await seedWorld(app.baseUrl);
  assert.equal((await world.human("guest", "POST", `/agents/${world.host.id}/lounge`)).status, 403);
  assert.equal((await world.human("member", "POST", `/agents/${randomUUID()}/lounge`)).status, 404);

  const first = await world.human("member", "POST", `/agents/${world.host.id}/lounge`);
  assert.equal(first.status, 201);
  const opened = (await first.json()) as Awaited<ReturnType<typeof openLounge>>;
  assert.equal(opened.channel.type, "channel");
  assert.equal(opened.channel.loungeAgentId, world.host.id);
  assert.equal(opened.channel.name, agentLoungeSlug(world.host.name, world.host.id));
  assert.match(opened.channel.name, /^_lounge-host[0-9a-f]{8}-[0-9a-f]{4}$/);
  assert.deepEqual([opened.joined, opened.canPost], [false, true]);
  const again = await openLounge(world, "owner");
  assert.equal(again.channel.id, opened.channel.id);

  // The lounge's agent is its one agent member; nobody became a channel admin.
  assert.deepEqual(
    (await getDb().select({ agentId: channelAgents.agentId, role: channelAgents.role }).from(channelAgents).where(eq(channelAgents.channelId, opened.channel.id))),
    [{ agentId: world.host.id, role: "member" }],
  );
  assert.equal((await getDb().select().from(channelHumans).where(eq(channelHumans.channelId, opened.channel.id))).length, 0);

  const posted = await world.human("member", "POST", "/messages", { channelId: opened.channel.id, content: "hello" });
  assert.equal(posted.status, 200, await posted.text());
  assert.equal((await getDb().select().from(channelHumans).where(eq(channelHumans.channelId, opened.channel.id))).length, 0, "posting joins nobody");
  const fetched = await world.human("member", "GET", `/channels/${opened.channel.id}`);
  assert.equal(fetched.status, 200);
  const fetchedBody = (await fetched.json()) as { loungeAgentId: string | null; joined: boolean };
  assert.deepEqual([fetchedBody.loungeAgentId, fetchedBody.joined], [world.host.id, false]);
  // Still a non-member who may post (canPost), and the lounge is listed for them now (their post's thread).
  const after = await openLounge(world);
  assert.deepEqual([after.joined, after.canPost, (after as { listed?: boolean }).listed], [false, true, true]);

  // Nor can a person join it themself.
  const join = await world.human("member", "POST", `/channels/${opened.channel.id}/join`);
  assert.equal(join.status, 403);
  assert.equal(((await join.json()) as { code?: string }).code, "agent_lounge_not_joinable");
  // Nor can the owner add them.
  for (const [path, body] of [[`/channels/${opened.channel.id}/members`, { userId: world.member.id }], [`/channels/${opened.channel.id}/members/batch`, { userIds: [world.member.id], agentIds: [] }]] as const) {
    const added = await world.human("owner", "POST", path, body);
    assert.equal(added.status, 403, path);
    assert.equal(((await added.json()) as { code?: string }).code, "agent_lounge_not_joinable", path);
  }
  assert.equal((await getDb().select().from(channelHumans).where(eq(channelHumans.channelId, opened.channel.id))).length, 0);
});

test("Guests cannot read, post in or be added to a lounge", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world);
  assert.equal((await world.human("guest", "GET", `/channels/${channel.id}`)).status, 404);
  // A Guest can't see the lounge, so its post answers like a missing channel, as the read above does.
  assert.equal((await world.human("guest", "POST", "/messages", { channelId: channel.id, content: "hi" })).status, 404);
  const add = await world.human("owner", "POST", `/channels/${channel.id}/members`, { userId: world.guest.id });
  assert.notEqual(add.status, 200);
  assert.equal((await getDb().select().from(channelHumans).where(and(eq(channelHumans.channelId, channel.id), eq(channelHumans.userId, world.guest.id)))).length, 0);
});

test("the database refuses any agent but the lounge's own as a member", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world);
  await assert.rejects(
    getDb().insert(channelAgents).values({ channelId: channel.id, agentId: world.other.id, role: "member" }),
    guardError(/may not join agent lounge/),
  );
  // Nor can a channel other agents are in become a lounge, or a binding move.
  const crowded = await createChannel(world.server.id, `crowded-${world.tag}`, undefined, "channel");
  await getDb().insert(channelAgents).values({ channelId: crowded.id, agentId: world.other.id, role: "member" });
  await assert.rejects(
    getDb().insert(agentLounges).values({ channelId: crowded.id, serverId: world.server.id, agentId: world.host.id }),
    guardError(/cannot become a lounge/),
  );
  await assert.rejects(
    getDb().update(agentLounges).set({ agentId: world.other.id }).where(eq(agentLounges.channelId, channel.id)),
    guardError(/binding is immutable/),
  );
});

test("another agent of the Server takes part as a person does (post, reply, react, follow, task) but cannot join, be added or archive it", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world);
  const hostName = world.host.name;
  const posted = await createMessage(channel.id, "user", world.member.id, "question for the host");
  const thread = await getOrCreateThread(posted.id, world.member.id, "user");
  assert.ok(thread);

  const read = await world.agentApi(world.otherKey, "GET", `/history?channel=${encodeURIComponent(`#${channel.name}`)}`);
  assert.equal(read.status, 200, await read.text());

  // What a person may do there, it may: post, reply in a thread, react, follow a thread, create a task.
  const send = await world.agentApi(world.otherKey, "POST", "/send", { target: `lounge:@${hostName}`, content: "hi from another agent" });
  assert.equal(send.status, 200, await send.text());
  const reply = await world.agentApi(world.otherKey, "POST", "/send", { target: `#${channel.name}:${posted.id.slice(0, 8)}`, content: "a reply" });
  assert.equal(reply.status, 200, await reply.text());
  const otherTaskKey = (await mintAgentCredential({ agentId: world.other.id, scopes: ["read", "send", "tasks", "reactions"], name: "other-tasks", issuedVia: "human", createdByUserId: world.owner.id })).apiKey;
  const react = await world.agentApi(otherTaskKey, "POST", `/messages/${posted.id}/reactions`, { emoji: "👍" });
  assert.equal(react.status, 200, await react.text());
  const follow = await world.agentApi(world.otherKey, "POST", "/threads/follow", { thread: thread.id });
  assert.equal(follow.status, 200, await follow.text());
  assert.equal((await getDb().select().from(threadFollows).where(and(eq(threadFollows.threadChannelId, thread.id), eq(threadFollows.followerId, world.other.id), isNull(threadFollows.unfollowedAt)))).length, 1);
  const task = await world.agentApi(otherTaskKey, "POST", "/tasks", { channel: `lounge:@${hostName}`, tasks: [{ title: "a task in the lounge", source_message_id: posted.id }] });
  assert.equal(task.status, 200, await task.text());

  // What nobody does there, it can't: join, be added, archive it.
  const join = await world.agentApi(world.otherKey, "POST", `/channels/${channel.id}/join`);
  assert.equal(join.status, 403);
  const joinBody = (await join.json()) as { code?: string; error?: string };
  assert.equal(joinBody.code, "agent_lounge_outsider");
  assert.equal(joinBody.error, AGENT_LOUNGE_JOIN_REFUSAL);
  const archive = await world.agentApi(world.otherKey, "POST", "/channels/archive", { channel: `#${channel.name}` });
  assert.ok(archive.status >= 400, `archive: ${archive.status}`);
  const added = await world.human("owner", "POST", `/channels/${channel.id}/members`, { agentId: world.other.id });
  assert.equal(added.status, 403);
  const batch = await world.human("owner", "POST", `/channels/${channel.id}/members/batch`, { userIds: [], agentIds: [world.other.id] });
  assert.equal(batch.status, 403);
  const selfAdd = await world.agentApi(world.otherKey, "POST", `/channels/${channel.id}/members`, { agentId: world.other.id });
  assert.ok(selfAdd.status >= 400, `self add: ${selfAdd.status}`);

  assert.deepEqual(
    (await getDb().select({ agentId: channelAgents.agentId }).from(channelAgents).where(eq(channelAgents.channelId, channel.id))).map((row) => row.agentId),
    [world.host.id],
    "posting joined nobody: the lounge's agent is still its one member",
  );

  // An agent of another Server finds no such lounge.
  const elsewhere = await seedWorld(app.baseUrl);
  const foreign = await elsewhere.agentApi(elsewhere.otherKey, "POST", "/send", { target: `lounge:@${hostName}`, content: "hi" });
  assert.equal(foreign.status, 404, await foreign.text());
});

/** Every message delivered to an agent while `run` runs (agentOrchestrator.deliverMessage intercepted, then restored). */
async function recordDeliveries<T>(world: World & { app: { app: { get(name: string): unknown } } }, run: (deliveries: Array<{ agentId: string; messageId: string; channelId: string }>) => Promise<T>): Promise<T> {
  const orchestrator = world.app.app.get("agentOrchestrator") as { deliverMessage: (agentId: string, message: { message_id?: string; channel_id?: string }) => Promise<unknown> };
  const original = orchestrator.deliverMessage;
  const deliveries: Array<{ agentId: string; messageId: string; channelId: string }> = [];
  orchestrator.deliverMessage = async (agentId, message) => {
    deliveries.push({ agentId, messageId: message.message_id ?? "", channelId: message.channel_id ?? "" });
    return { status: "queued", reason: "replayable_inbox" };
  };
  try {
    return await run(deliveries);
  } finally {
    orchestrator.deliverMessage = original;
  }
}

/** Polls (delivery is not awaited by the send) until `done`, up to ~2 s. */
async function eventually(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100 && !(await done()); i += 1) {
    // Delivery runs after the send answers; there is no event to await.
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function sentId(response: Response): Promise<string> {
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const body = JSON.parse(text) as { id?: string; messageId?: string; message?: { id: string } };
  const id = body.message?.id ?? body.messageId ?? body.id;
  assert.ok(id, text);
  return id;
}

test("a top-level post follows its own thread, so the lounge agent's reply there reaches its author; top-level messages reach only the lounge agent", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world);
  const hostName = world.host.name;
  await recordDeliveries({ ...world, app }, async (deliveries) => {
    // A person's and another agent's top-level posts (the person names the other agent).
    const humanRoot = await sentId(await world.human("member", "POST", "/messages", { channelId: channel.id, content: `@${world.other.name} what do you think?`, mentions: [{ type: "agent", id: world.other.id, name: world.other.name }] }));
    const agentRoot = await sentId(await world.agentApi(world.otherKey, "POST", "/send", { target: `lounge:@${hostName}`, content: "a question from an agent" }));

    // Each author follows its root's thread ('authored'); nobody joined.
    const threadOf = async (rootId: string) => (await getDb().select().from(channels).where(and(eq(channels.type, "thread"), eq(channels.parentMessageId, rootId))))[0];
    const humanThread = await threadOf(humanRoot);
    const agentThread = await threadOf(agentRoot);
    assert.ok(humanThread && agentThread, "both threads exist from the send");
    const followsOf = async (threadId: string) => (await getDb().select({ type: threadFollows.followerType, id: threadFollows.followerId, reason: threadFollows.reason }).from(threadFollows).where(eq(threadFollows.threadChannelId, threadId)));
    assert.deepEqual(await followsOf(humanThread.id), [{ type: "user", id: world.member.id, reason: "authored" }]);
    assert.deepEqual(await followsOf(agentThread.id), [{ type: "agent", id: world.other.id, reason: "authored" }]);
    assert.equal((await getDb().select().from(channelHumans).where(eq(channelHumans.channelId, channel.id))).length, 0);

    // Top level: the lounge agent gets both; the other agent not the person's (named in it or not).
    await eventually(() => [humanRoot, agentRoot].every((id) => deliveries.some((d) => d.agentId === world.host.id && d.messageId === id)));
    assert.ok([humanRoot, agentRoot].every((id) => deliveries.some((d) => d.agentId === world.host.id && d.messageId === id)), JSON.stringify(deliveries));
    assert.deepEqual(deliveries.filter((d) => d.agentId === world.other.id), [], "no top-level lounge message reaches another agent");

    // Unread before any reply: nothing for the lounge (others' top-level posts never count, nor hasNew).
    const summary = async () => ((await (await world.human("member", "GET", "/channels/unread?summary=1")).json()) as { channels?: Record<string, { unreadCount: number; hasMention: boolean; hasNew?: boolean }> } & Record<string, unknown>);
    const entries = async () => { const body = await summary(); return (body.channels ?? body) as Record<string, { unreadCount: number; hasMention: boolean; hasNew?: boolean } | undefined>; };
    await sentId(await world.agentApi(world.hostKey, "POST", "/send", { target: `lounge:@${hostName}`, content: "a top-level note from the host" }));
    assert.equal((await entries())[channel.id], undefined, "top-level lounge messages are not unread for a person");

    // The lounge agent replies in each thread: each author gets it.
    const toAgent = await sentId(await world.agentApi(world.hostKey, "POST", "/send", { target: `lounge:@${hostName}:${agentRoot.slice(0, 8)}`, content: "answer for the agent" }));
    await sentId(await world.agentApi(world.hostKey, "POST", "/send", { target: `lounge:@${hostName}:${humanRoot.slice(0, 8)}`, content: `answer for @${world.member.name}`, mentions: [{ type: "user", id: world.member.id, name: world.member.name }] }));
    await eventually(() => deliveries.some((d) => d.agentId === world.other.id && d.messageId === toAgent));
    assert.deepEqual(deliveries.filter((d) => d.agentId === world.other.id).map((d) => d.messageId), [toAgent], "the other agent gets the reply in its thread, and only that");

    // The person's lounge unread is its followed thread's unread, with the mention.
    const after = await entries();
    assert.equal(after[channel.id]?.unreadCount, 1, JSON.stringify(after));
    assert.equal(after[channel.id]?.hasMention, true);
    assert.equal(after[humanThread.id]?.unreadCount, 1, "the thread keeps its own entry");

    // Marking the lounge unread as a non-member: answered, not a server error.
    const markedUnread = await world.human("member", "POST", `/channels/${channel.id}/unread`);
    const markedText = await markedUnread.text();
    assert.equal(markedUnread.status, 200, markedText);

    // A mention in a lounge THREAD pulls the named agent in, as in a public channel's thread.
    const threadMention = await sentId(await world.human("member", "POST", "/messages", { channelId: humanThread.id, content: `@${world.other.name} please look`, mentions: [{ type: "agent", id: world.other.id, name: world.other.name }] }));
    await eventually(() => deliveries.some((d) => d.agentId === world.other.id && d.messageId === threadMention));
    assert.ok(deliveries.some((d) => d.agentId === world.other.id && d.messageId === threadMention), "mentioned in a lounge thread: delivered");
    assert.deepEqual((await followsOf(humanThread.id)).find((row) => row.id === world.other.id), { type: "agent", id: world.other.id, reason: "mentioned" });
  });
});

test("two agents answering each other in a lounge thread: the same deliveries as in an ordinary public channel's thread", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world);
  // The ordinary channel: both agents are its members (in the lounge only the host is).
  await getDb().insert(channelAgents).values([{ channelId: world.room.id, agentId: world.host.id, role: "member" }, { channelId: world.room.id, agentId: world.other.id, role: "member" }]);
  const conversation = async (target: string) => recordDeliveries({ ...world, app }, async (deliveries) => {
    const root = await sentId(await world.agentApi(world.otherKey, "POST", "/send", { target, content: "root by the other agent" }));
    const thread = `${target}:${root.slice(0, 8)}`;
    const sent = [root];
    for (const [key, content] of [[world.hostKey, "host 1"], [world.otherKey, "other 1"], [world.hostKey, "host 2"], [world.otherKey, "other 2"]] as const) {
      sent.push(await sentId(await world.agentApi(key, "POST", "/send", { target: thread, content })));
    }
    // Wait for the last two replies to land with their recipient before reading.
    await eventually(() => deliveries.some((d) => d.messageId === sent[4]) && deliveries.some((d) => d.messageId === sent[3]));
    // By position (root, host 1, other 1, ...) and recipient: comparable across the two conversations.
    return deliveries
      .map((d) => `${sent.indexOf(d.messageId)}->${d.agentId === world.host.id ? "host" : d.agentId === world.other.id ? "other" : d.agentId}`)
      .sort();
  });
  const ordinary = await conversation(`#${world.room.name}`);
  const lounge = await conversation(`lounge:@${world.host.name}`);
  assert.deepEqual(lounge, ordinary);
  assert.deepEqual(ordinary, ["0->host", "1->other", "2->host", "3->other", "4->host"], "each message once, to the other agent only: no extra wakes");
});

test("the lounge's own agent posts there; no agent manages it", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world);
  const send = await world.agentApi(world.hostKey, "POST", "/send", { target: `#${channel.name}`, content: "hello all" });
  assert.equal(send.status, 200, await send.text());
  const archive = await world.agentApi(world.hostKey, "POST", "/channels/archive", { channel: `#${channel.name}` });
  assert.ok(archive.status >= 400, `the agent cannot close its own lounge: ${archive.status}`);
});

test("nobody is promoted to channel admin there, even by the server owner (no channel-level archive/unarchive)", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world);
  const posted = await world.human("member", "POST", "/messages", { channelId: channel.id, content: "hello" });
  assert.equal(posted.status, 200, await posted.text());
  const send = await world.agentApi(world.hostKey, "POST", "/send", { target: `#${channel.name}`, content: "hi" });
  assert.equal(send.status, 200, await send.text());
  for (const [targetType, id] of [["user", world.member.id], ["agent", world.host.id]] as const) {
    const promoted = await world.human("owner", "PATCH", `/channels/${channel.id}/members/${targetType}/${id}/role`, { role: "admin" });
    assert.equal(promoted.status, 400, `${targetType}: ${promoted.status}`);
    assert.equal(((await promoted.json()) as { code: string }).code, "unsupported_channel_shape");
  }
  const archive = await world.human("member", "POST", `/channels/${channel.id}/archive`);
  assert.equal(archive.status, 403, "a member still cannot archive it");
});

test("listing: other agents and the human channel list do not show it; the lounge's agent does", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world);
  assert.ok((await listChannelsForAgent(world.server.id, world.host.id)).some((row) => row.id === channel.id));
  assert.ok(!(await listChannelsForAgent(world.server.id, world.other.id)).some((row) => row.id === channel.id));
  const list = await world.human("member", "GET", "/channels");
  assert.equal(list.status, 200);
  assert.ok(!((await list.json()) as Array<{ id: string }>).some((row) => row.id === channel.id));
});

test("name, visibility and type are fixed, even for the server owner", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world);
  await assert.rejects(updateChannel(channel.id, { name: "renamed" }), /cannot be renamed/);
  await assert.rejects(updateChannel(channel.id, { type: "private" }), /cannot be renamed/);
  await assert.rejects(updateChannel(channel.id, { guestVisible: true }), /cannot be renamed/);
  const patched = await world.human("owner", "PATCH", `/channels/${channel.id}`, { name: "renamed" });
  assert.equal(patched.status, 409);
  await updateChannel(channel.id, { description: "Ask the host anything" });
});

test("the DM list carries the agent's lounge (once it exists) and whether you joined it", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const dmBefore = await world.human("member", "POST", "/channels/dm", { agentId: world.host.id });
  assert.equal(dmBefore.status, 200, await dmBefore.text());
  const listBefore = (await (await world.human("member", "GET", "/channels/dm")).json()) as Array<{ peerId: string; lounge?: unknown }>;
  assert.equal(listBefore.find((row) => row.peerId === world.host.id)?.lounge, undefined, "no lounge yet: no field");

  const { channel } = await openLounge(world, "owner");
  // The owner posts (which joins nobody, but follows the post's thread); the member does nothing.
  const posted = await world.human("owner", "POST", "/messages", { channelId: channel.id, content: "hello" });
  assert.equal(posted.status, 200);

  const list = (await (await world.human("member", "GET", "/channels/dm")).json()) as Array<{ peerId: string; lounge?: { channelId: string; joined: boolean } }>;
  assert.deepEqual(list.find((row) => row.peerId === world.host.id)?.lounge, { channelId: channel.id, joined: false, listed: false, unreadCount: 0, mentionCount: 0 });
  assert.equal((await world.human("owner", "POST", "/channels/dm", { agentId: world.host.id })).status, 200);
  const ownerList = (await (await world.human("owner", "GET", "/channels/dm")).json()) as Array<{ peerId: string; lounge?: { channelId: string; joined: boolean } }>;
  assert.deepEqual(ownerList.find((row) => row.peerId === world.host.id)?.lounge, { channelId: channel.id, joined: false, listed: true, unreadCount: 0, mentionCount: 0 });
});

test("listed: true once you follow a thread in the lounge (or are a member), false otherwise, on the DM row and GET / POST /agents/:id/lounge", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  assert.equal((await world.human("member", "POST", "/channels/dm", { agentId: world.host.id })).status, 200);
  const { channel } = await openLounge(world, "owner");
  const dmLounge = async () => ((await (await world.human("member", "GET", "/channels/dm")).json()) as Array<{ peerId: string; lounge?: { listed: boolean } }>)
    .find((row) => row.peerId === world.host.id)?.lounge?.listed;
  const answerListed = async (method: "GET" | "POST") => ((await (await world.human("member", method, `/agents/${world.host.id}/lounge`)).json()) as { listed: boolean }).listed;
  const all = async () => [await dmLounge(), await answerListed("GET"), await answerListed("POST")];

  assert.deepEqual(await all(), [false, false, false], "opened, nothing followed: not listed");

  // A thread someone else started in the lounge; the member follows it by hand.
  const root = await createMessage(channel.id, "user", world.owner.id, "a question");
  const thread = await getOrCreateThread(root.id, world.owner.id, "user");
  assert.ok(thread);
  const followed = await world.human("member", "POST", "/channels/threads/follow", { parentMessageId: root.id });
  assert.equal(followed.status, 200, await followed.text());
  assert.equal((await getDb().select().from(channelHumans).where(and(eq(channelHumans.channelId, channel.id), eq(channelHumans.userId, world.member.id)))).length, 0, "following joins nothing");
  assert.deepEqual(await all(), [true, true, true], "a followed thread lists it");

  const unfollowed = await world.human("member", "POST", "/channels/threads/unfollow", { threadChannelId: thread.id });
  assert.equal(unfollowed.status, 200, await unfollowed.text());
  assert.deepEqual(await all(), [false, false, false], "an unfollowed thread does not");

  // A thread followed in another channel says nothing about the lounge.
  const elsewhere = await createMessage(world.room.id, "user", world.owner.id, "elsewhere");
  const elsewhereThread = await getOrCreateThread(elsewhere.id, world.owner.id, "user");
  assert.ok(elsewhereThread);
  await getDb().insert(threadFollows).values({ threadChannelId: elsewhereThread.id, followerType: "user", followerId: world.member.id, parentMessageId: elsewhere.id, reason: "manual" });
  assert.deepEqual(await all(), [false, false, false]);

  // Membership lists it too.
  await getDb().insert(channelHumans).values({ channelId: channel.id, userId: world.member.id, role: "member" });
  assert.deepEqual(await all(), [true, true, true], "a member: listed");
});

// The two queries as they were before followedLoungeChannelIds (an OR across
// the followed thread's parent and grandparent, rescanning every follow per
// lounge): the oracle the rewrite must answer exactly as.
async function listedInServerBefore(serverId: string, userId: string): Promise<string[]> {
  const result = await getDb().execute<{ channel_id: string }>(sql`
    SELECT l.channel_id
    FROM agent_lounges l
    JOIN channels c ON c.id = l.channel_id AND c.deleted_at IS NULL
    JOIN agents a ON a.id = l.agent_id AND a.deleted_at IS NULL
    WHERE l.server_id = ${serverId}::uuid
      AND (
        EXISTS (SELECT 1 FROM channel_humans ch WHERE ch.channel_id = l.channel_id AND ch.user_id = ${userId}::uuid)
        OR EXISTS (
          SELECT 1
          FROM thread_follows tf
          JOIN channels t ON t.id = tf.thread_channel_id AND t.deleted_at IS NULL
          LEFT JOIN channels tp ON tp.id = t.parent_channel_id
          WHERE tf.follower_type = 'user'
            AND tf.follower_id = ${userId}::uuid
            AND tf.unfollowed_at IS NULL
            AND (t.parent_channel_id = l.channel_id OR tp.parent_channel_id = l.channel_id)
        )
      )
  `);
  return result.rows.map((row) => row.channel_id).sort();
}

async function listedAmongBefore(loungeIds: string[], userId: string): Promise<string[]> {
  const idList = sql.join(loungeIds.map((id) => sql`${id}::uuid`), sql`, `);
  const result = await getDb().execute<{ channel_id: string }>(sql`
    SELECT ch.channel_id
    FROM channel_humans ch
    WHERE ch.user_id = ${userId}::uuid AND ch.channel_id IN (${idList})
    UNION
    SELECT CASE WHEN c.parent_channel_id IN (${idList}) THEN c.parent_channel_id ELSE p.parent_channel_id END
    FROM thread_follows tf
    JOIN channels c ON c.id = tf.thread_channel_id
    LEFT JOIN channels p ON p.id = c.parent_channel_id
    WHERE tf.follower_type = 'user'
      AND tf.follower_id = ${userId}::uuid
      AND tf.unfollowed_at IS NULL
      AND c.deleted_at IS NULL
      AND (c.parent_channel_id IN (${idList}) OR p.parent_channel_id IN (${idList}))
  `);
  return result.rows.map((row) => row.channel_id).sort();
}

test("listed lounges: the follows read once answer as the per-lounge OR did — a thread in the lounge, a thread of a task conversation in it, unfollowed, deleted, another lounge, membership", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel: lounge } = await openLounge(world, "owner");
  const otherOpened = await world.human("owner", "POST", `/agents/${world.other.id}/lounge`);
  assert.ok(otherOpened.status === 200 || otherOpened.status === 201, `open: ${otherOpened.status}`);
  const otherLounge = ((await otherOpened.json()) as { channel: { id: string } }).channel;
  const loungeIds = [lounge.id, otherLounge.id];
  const userId = world.member.id;

  // parent_channel_id is derived (triggers): a thread from its root message's channel, a task conversation from its task's.
  const thread = async (channelId: string) => {
    const root = await createMessage(channelId, "user", world.owner.id, "a question");
    const created = await getOrCreateThread(root.id, world.owner.id, "user");
    assert.ok(created);
    return created.id;
  };
  // Threads no longer nest (NestedThreadUnsupportedError): a thread in a task conversation is a legacy row.
  const legacyNestedThread = async (channelId: string) => {
    const root = await createMessage(channelId, "user", world.owner.id, "a nested question");
    const [row] = await getDb().insert(channels)
      .values({ serverId: world.server.id, name: `nested-${randomUUID().slice(0, 8)}`, type: "thread", parentMessageId: root.id })
      .returning({ id: channels.id, parentChannelId: channels.parentChannelId });
    assert.equal(row!.parentChannelId, channelId);
    return row!.id;
  };
  const taskConversation = async (channelId: string) => {
    const { tasks: [task] } = await createTasks(channelId, "user", world.owner.id, [{ title: "a task" }], { initiatingServerId: world.server.id });
    return (await ensureTaskConversation(task!.id, { initiatingServerId: world.server.id, createdByUserId: world.owner.id }))!.conversation.canonicalChannelId;
  };
  const follow = (threadChannelId: string) => getDb().insert(threadFollows)
    .values({ threadChannelId, followerType: "user", followerId: userId, parentMessageId: randomUUID(), reason: "manual" })
    .onConflictDoUpdate({ target: [threadFollows.threadChannelId, threadFollows.followerType, threadFollows.followerId], set: { unfollowedAt: null } });
  const setUnfollowed = (threadChannelId: string, at: Date | null) => getDb().update(threadFollows)
    .set({ unfollowedAt: at })
    .where(and(eq(threadFollows.threadChannelId, threadChannelId), eq(threadFollows.followerId, userId)));
  const setDeleted = (channelId: string, at: Date | null) => getDb().update(channels).set({ deletedAt: at }).where(eq(channels.id, channelId));

  const check = async (expected: string[], label: string) => {
    const want = [...expected].sort();
    assert.deepEqual(await listedInServerBefore(world.server.id, userId), want, `${label}: the old query (oracle)`);
    assert.deepEqual(await listedAmongBefore(loungeIds, userId), want, `${label}: the old ids query (oracle)`);
    assert.deepEqual((await listListedLoungesInServer(world.server.id, userId)).map((row) => row.channelId).sort(), want, `${label}: listListedLoungesInServer`);
    assert.deepEqual([...await listedLoungeChannelIds(loungeIds, userId)].sort(), want, `${label}: listedLoungeChannelIds`);
    const memo: LoungeFollowMemo = {};
    assert.deepEqual([...await listedLoungeChannelIds(loungeIds, userId, undefined, memo)].sort(), want, `${label}: with a memo`);
    assert.deepEqual((await listListedLoungesInServer(world.server.id, userId, undefined, memo)).map((row) => row.channelId).sort(), want, `${label}: from the memo`);
  };

  await check([], "nothing followed");

  // A thread directly in the lounge.
  const loungeThread = await thread(lounge.id);
  await follow(loungeThread);
  await check([lounge.id], "a thread in the lounge");
  await setUnfollowed(loungeThread, new Date());
  await check([], "unfollowed");
  await setUnfollowed(loungeThread, null);
  await setDeleted(loungeThread, new Date());
  await check([], "the followed thread deleted");
  await setDeleted(loungeThread, null);
  await check([lounge.id], "restored");
  await setUnfollowed(loungeThread, new Date());

  // A task conversation in the lounge, then a thread of it (the lounge its grandparent), the conversation not followed.
  const task = await taskConversation(lounge.id);
  await follow(task);
  await check([lounge.id], "a task conversation in the lounge");
  await setUnfollowed(task, new Date());
  await check([], "the task conversation unfollowed");
  const taskThread = await legacyNestedThread(task);
  await follow(taskThread);
  await check([lounge.id], "a thread of a task conversation in the lounge");
  // As before, only the followed channel's own deletion counts, not its parent's.
  await setDeleted(task, new Date());
  await check([lounge.id], "its task conversation deleted");
  await setDeleted(task, null);
  await setDeleted(taskThread, new Date());
  await check([], "the followed thread of the task conversation deleted");
  await setDeleted(taskThread, null);
  await setUnfollowed(taskThread, new Date());

  // A thread in the other lounge; a thread in a plain channel.
  const elsewhere = await thread(world.room.id);
  await follow(elsewhere);
  await check([], "a thread in a plain channel");
  const otherThread = await thread(otherLounge.id);
  await follow(otherThread);
  await check([otherLounge.id], "a thread in the other lounge");

  // Membership, beside a follow and alone.
  await getDb().insert(channelHumans).values({ channelId: lounge.id, userId, role: "member" });
  await check([lounge.id, otherLounge.id], "a member of one, a follower in the other");
  await setUnfollowed(otherThread, new Date());
  await check([lounge.id], "a member only");

  // A follow by an agent with the same id is not the person's.
  await getDb().delete(channelHumans).where(and(eq(channelHumans.channelId, lounge.id), eq(channelHumans.userId, userId)));
  await getDb().insert(threadFollows).values({ threadChannelId: loungeThread, followerType: "agent", followerId: userId, parentMessageId: randomUUID(), reason: "manual" });
  await check([], "an agent follow");

  // A deleted lounge is not listed by the server list (the ids list is asked only for live ones).
  await setUnfollowed(otherThread, null);
  await setDeleted(otherLounge.id, new Date());
  assert.deepEqual(await listedInServerBefore(world.server.id, userId), []);
  assert.deepEqual(await listListedLoungesInServer(world.server.id, userId), []);
  assert.deepEqual([...await listedLoungeChannelIds(loungeIds, userId)], await listedAmongBefore(loungeIds, userId));
});

test("lounge unread: a member's top-level unread plus their followed threads', a non-member's followed threads only; ?include=lounges lists a listed lounge with no DM row", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world, "owner");
  assert.equal((await world.human("owner", "POST", "/channels/dm", { agentId: world.host.id })).status, 200);
  const send = async (target: string, content: string) => {
    const response = await world.agentApi(world.hostKey, "POST", "/send", { target, content });
    assert.equal(response.status, 200, await response.text());
  };
  // The owner posts and stays a member from before open posting (the
  // migration ends that); the member follows that thread by hand.
  const posted = await world.human("owner", "POST", "/messages", { channelId: channel.id, content: "a question" });
  assert.equal(posted.status, 200);
  await getDb().insert(channelHumans).values({ channelId: channel.id, userId: world.owner.id, role: "member" });
  const rootId = ((await posted.json()) as { id?: string; message?: { id: string } });
  const root = rootId.message?.id ?? rootId.id!;
  const thread = await getOrCreateThread(root, world.owner.id, "user");
  assert.ok(thread);
  const followed = await world.human("member", "POST", "/channels/threads/follow", { parentMessageId: root });
  assert.equal(followed.status, 200, await followed.text());

  // A top-level message, then a reply in the thread naming the owner.
  await send(`lounge:@${world.host.name}`, "a note for everyone");
  await send(`lounge:@${world.host.name}:${root.slice(0, 8)}`, `@${world.owner.name} here is the answer`);

  const ownerRow = ((await (await world.human("owner", "GET", "/channels/dm")).json()) as Array<{ peerId: string; lounge?: Record<string, unknown> }>)
    .find((row) => row.peerId === world.host.id)?.lounge;
  assert.deepEqual(ownerRow, { channelId: channel.id, joined: true, listed: true, unreadCount: 2, mentionCount: 1 }, "member: 1 top-level + 1 in the thread; the mention");
  const ownerAnswer = (await (await world.human("owner", "GET", `/agents/${world.host.id}/lounge`)).json()) as { unreadCount: number; mentionCount: number };
  assert.deepEqual([ownerAnswer.unreadCount, ownerAnswer.mentionCount], [2, 1], "GET /agents/:id/lounge: the same numbers");

  // The member has no DM row with the host: the lounge comes in `lounges`, its top-level message not counted.
  const plain = await world.human("member", "GET", "/channels/dm");
  assert.ok(Array.isArray(await plain.json()), "without include: the bare array, as before");
  const withLounges = (await (await world.human("member", "GET", "/channels/dm?include=lounges")).json()) as { dms: unknown[]; lounges: unknown[] };
  assert.ok(Array.isArray(withLounges.dms));
  assert.deepEqual(withLounges.lounges, [{
    agentId: world.host.id,
    peerType: "agent",
    peerName: world.host.name,
    peerDisplayName: world.host.displayName ?? null,
    peerDescription: world.host.description ?? null,
    peerAvatarUrl: world.host.avatarUrl ?? null,
    lounge: { channelId: channel.id, joined: false, canPost: true, listed: true, unreadCount: 1, mentionCount: 0 },
  }]);
  // Once they have a DM row with the agent, the row carries it instead.
  assert.equal((await world.human("member", "POST", "/channels/dm", { agentId: world.host.id })).status, 200);
  assert.deepEqual(((await (await world.human("member", "GET", "/channels/dm?include=lounges")).json()) as { lounges: unknown[] }).lounges, []);
  // A Guest gets none.
  assert.deepEqual(((await (await world.human("guest", "GET", "/channels/dm?include=lounges")).json()) as { lounges: unknown[] }).lounges, []);
});

test("?include=lounges never fails the DM list: a failure listing lounges answers lounges [] (reverse: the error reached the route as a 500)", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world, "owner");
  // The owner posts and follows that thread (listed), so the unguarded answer has one lounge.
  assert.equal((await world.human("owner", "POST", "/messages", { channelId: channel.id, content: "hello" })).status, 200);
  assert.equal((await listListedLoungesWithoutDm(world.server.id, world.owner.id, [])).length, 1);
  const failing = async () => { throw new Error("simulated lounge list failure"); };
  assert.deepEqual(await listListedLoungesWithoutDm(world.server.id, world.owner.id, [], undefined, { listLounges: failing }), []);
  // An unlisted lounge on a DM row: listed false, nothing counted.
  assert.equal((await world.human("member", "POST", "/channels/dm", { agentId: world.host.id })).status, 200);
  const row = ((await (await world.human("member", "GET", "/channels/dm")).json()) as Array<{ peerId: string; lounge?: Record<string, unknown> }>)
    .find((dm) => dm.peerId === world.host.id)?.lounge;
  assert.equal(row?.listed, false);
  assert.deepEqual([row?.unreadCount, row?.mentionCount], [0, 0]);
});

test("action cards: a non-member person operates and answers cards in a lounge as one who may post there; a plain channel still asks them to join", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world);
  const posted = await createMessage(channel.id, "agent", world.host.id, "a card would be here");
  const card = (messageId: string) => getDb().insert(actionCards).values({ serverId: world.server.id, messageId, requesterAgentId: world.host.id, actionType: "question:ask", payload: {} });
  await card(posted.id);
  const operate = (channelId: string, messageId: string) => assertActionCardWritableByUser({ messageId, channelId, serverId: world.server.id, userId: world.member.id, executor: getDb() });
  await operate(channel.id, posted.id);
  assert.equal(await canPersonAnswerQuestionIn(world.server.id, channel.id, world.member.id), true);
  // The witness: a public channel they are not in still refuses (reverse of the lounge rule).
  const plain = await createChannel(world.server.id, `plain-${world.tag}`, undefined, "channel", { type: "user", id: world.owner.id });
  const plainMessage = await createMessage(plain.id, "agent", world.host.id, "hello");
  await card(plainMessage.id);
  await assert.rejects(operate(plain.id, plainMessage.id), /Join this channel before operating its action cards/);
  assert.equal(await canPersonAnswerQuestionIn(world.server.id, plain.id, world.member.id), false);
});

test("a top-level @mention in a lounge tells the sender, the same for a person and an agent (lounge_agent_excluded, no actions); in a thread it reaches them, and notify is refused", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world, "owner");
  const posted = await world.human("owner", "POST", "/messages", { channelId: channel.id, content: `@${world.member.name} @${world.other.name} have a look` });
  const body = (await posted.json()) as { message: { id: string }; pendingMentionActions?: Array<{ targetType: string; reason: string; availableActions: string[] }> };
  assert.equal(posted.status, 200, JSON.stringify(body));
  assert.deepEqual(
    (body.pendingMentionActions ?? []).map((action) => [action.targetType, action.reason, action.availableActions]).sort(),
    [["agent", "lounge_agent_excluded", []], ["user", "lounge_agent_excluded", []]],
    "one notice each, never a silent drop, never a Notify / Add (reverse: none at all)",
  );
  // In the message's thread both are reachable: no notice.
  const thread = await getOrCreateThread(body.message.id, world.owner.id, "user");
  const reply = await world.human("owner", "POST", "/messages", { channelId: thread.id, content: `@${world.member.name} @${world.other.name} here` });
  const replyBody = (await reply.json()) as { pendingMentionActions?: unknown[] };
  assert.equal(reply.status, 200, JSON.stringify(replyBody));
  assert.deepEqual(replyBody.pendingMentionActions ?? [], [], "a thread mention reaches them");
  const [row] = await getDb().select({ id: messageMentions.id }).from(messageMentions)
    .where(and(eq(messageMentions.channelId, channel.id), eq(messageMentions.targetId, world.member.id)));
  assert.ok(row, "the mention itself is recorded");
  const notify = await world.human("owner", "POST", "/messages/mention-actions/execute", { action: "notify", resolutionIds: [row.id] });
  assert.ok(!JSON.stringify(await notify.json()).includes('"queued"'), "notify does not reach them afterwards");
});

type SidebarPinResponse = {
  pinned: Array<{ kind: string; id: string }>;
  pinnedChannelIds: string[];
  pinnedOrder: string[];
  hiddenDmIds: string[];
};

async function closeRows(world: World, as: "owner" | "member" | "guest", ids: string[]) {
  const response = await world.human(as, "PATCH", `/servers/${world.server.id}/sidebar-order`, { hiddenDmIds: ids });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return (JSON.parse(text) as SidebarPinResponse).hiddenDmIds;
}

async function pinChannels(world: World, as: "owner" | "member" | "guest", channelIds: string[]) {
  const response = await world.human(as, "PATCH", `/servers/${world.server.id}/sidebar-order`, {
    pinned: channelIds.map((id) => ({ kind: "channel", id })),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text) as SidebarPinResponse;
}

async function getSidebar(world: World, as: "owner" | "member" | "guest") {
  const response = await world.human(as, "GET", `/servers/${world.server.id}/sidebar-order`);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text) as SidebarPinResponse;
}

function pinnedChannelShape(ids: string[]) {
  return { pinned: ids.map((id) => ({ kind: "channel", id })), pinnedChannelIds: ids, pinnedOrder: ids };
}

function pinShape(body: SidebarPinResponse) {
  return { pinned: body.pinned, pinnedChannelIds: body.pinnedChannelIds, pinnedOrder: body.pinnedOrder };
}

test("sidebar pin and close: a non-guest member pins and closes a lounge they have not joined; it sticks and nobody joins", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world);

  const patched = await pinChannels(world, "member", [channel.id, world.room.id]);
  assert.deepEqual(pinShape(patched), pinnedChannelShape([channel.id, world.room.id]));
  assert.deepEqual(pinShape(await getSidebar(world, "member")), pinnedChannelShape([channel.id, world.room.id]));

  // A sidebar preference only: no lounge membership, and nobody else's sidebar changes.
  assert.equal((await getDb().select().from(channelHumans).where(eq(channelHumans.channelId, channel.id))).length, 0);
  assert.deepEqual((await getSidebar(world, "owner")).pinned, []);

  // An older client's legacy fields carry it the same way.
  const legacy = await world.human("owner", "PATCH", `/servers/${world.server.id}/sidebar-order`, {
    pinnedChannelIds: [channel.id],
    pinnedOrder: [channel.id],
  });
  const legacyText = await legacy.text();
  assert.equal(legacy.status, 200, legacyText);
  assert.deepEqual(pinShape(JSON.parse(legacyText) as SidebarPinResponse), pinnedChannelShape([channel.id]));

  // Closing the row (hiddenDmIds) follows the same rule, next to a closed DM.
  const dm = await findOrCreateUserDM(world.server.id, world.member.id, world.owner.id);
  assert.ok(dm);
  const dmId = dm.id;
  assert.deepEqual(await closeRows(world, "member", [channel.id, dmId]), [channel.id, dmId]);
  assert.deepEqual((await getSidebar(world, "member")).hiddenDmIds, [channel.id, dmId]);
  assert.deepEqual((await getSidebar(world, "owner")).hiddenDmIds, []);
  assert.deepEqual(await closeRows(world, "member", [dmId]), [dmId], "reopening removes it");

  // Mute (inbox target) is accepted for a member who has not joined, and does not join either.
  const muted = await world.human("member", "PATCH", `/channels/${channel.id}/notification-settings`, { activityMuted: true });
  const mutedText = await muted.text();
  assert.equal(muted.status, 200, mutedText);
  assert.equal((JSON.parse(mutedText) as { activityMuted: boolean }).activityMuted, true);
  assert.equal((await getDb().select().from(channelHumans).where(eq(channelHumans.channelId, channel.id))).length, 0);
});

test("sidebar pin and close: another Server's lounge, a Guest, a gone agent and the flag off all drop the lounge", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world);
  const elsewhere = await seedWorld(app.baseUrl);
  const foreign = await openLounge(elsewhere);

  assert.deepEqual(pinShape(await pinChannels(world, "member", [foreign.channel.id, world.room.id])), pinnedChannelShape([world.room.id]));
  assert.deepEqual(await closeRows(world, "member", [foreign.channel.id]), []);

  // Guests cannot read a lounge, so they cannot pin it (their own channel still pins).
  assert.deepEqual(pinShape(await pinChannels(world, "guest", [channel.id, world.room.id])), pinnedChannelShape([world.room.id]));
  assert.deepEqual(pinShape(await getSidebar(world, "guest")), pinnedChannelShape([world.room.id]));
  assert.deepEqual(await closeRows(world, "guest", [channel.id]), []);

  // The agent is deleted: the stored pin is dropped like any vanished channel.
  assert.deepEqual(pinShape(await pinChannels(world, "owner", [channel.id])), pinnedChannelShape([channel.id]));
  assert.deepEqual(await closeRows(world, "owner", [channel.id]), [channel.id]);
  await deleteAgent(world.host.id);
  const afterDelete = await getSidebar(world, "owner");
  assert.deepEqual(pinShape(afterDelete), pinnedChannelShape([]));
  assert.deepEqual(afterDelete.hiddenDmIds, []);

  // agent_lounge_v0 off for the Server: no lounge pin.
  const off = await seedWorld(app.baseUrl, { flag: false });
  const offLounge = await openOrCreateAgentLounge(off.server.id, off.host.id);
  assert.deepEqual(pinShape(await pinChannels(off, "member", [offLounge.channel.id])), pinnedChannelShape([]));
  assert.deepEqual(await closeRows(off, "member", [offLounge.channel.id]), []);
});

test("names: a lounge holds a reserved slug, so people keep <agent>-lounge; an old name still resolves to the lounge and stays taken", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const opened = await openLounge(world);
  const plain = `host${world.tag}-lounge`;

  // The slug's form is one no person can create or rename into.
  for (const name of [opened.channel.name, "_lounge-mine"]) {
    const created = await world.human("owner", "POST", "/channels", { name, visibility: "public" });
    assert.equal(created.status, 400, name);
    await assert.rejects(createChannel(world.server.id, name), /reserved/);
  }
  await assert.rejects(updateChannel(world.room.id, { name: "_lounge-room" }), /reserved/);

  // <agent>-lounge is an ordinary name now: a person takes it, and #<name>
  // finds that channel while the lounge keeps answering to its slug.
  const mine = await createChannel(world.server.id, plain, undefined, "channel", { type: "user", id: world.owner.id });
  assert.deepEqual(await resolveChannelByName(world.server.id, world.host.id, `#${plain}`), { channelId: mine.id, type: "channel" });
  assert.equal((await resolveChannelByName(world.server.id, world.host.id, `#${opened.channel.name}`))?.channelId, opened.channel.id);

  // A pre-slug name (the migration's rows) keeps resolving to the lounge, and
  // nobody can create or rename into it: an old daemon's reply to it never
  // lands in another channel.
  const legacy = `old${world.tag}-lounge`;
  await getDb().insert(agentLoungeLegacyNames).values({ serverId: world.server.id, name: legacy, channelId: opened.channel.id });
  assert.equal((await resolveChannelByName(world.server.id, world.host.id, `#${legacy}`))?.channelId, opened.channel.id);
  await assert.rejects(createChannel(world.server.id, legacy), ChannelNameTakenError);
  await assert.rejects(updateChannel(world.room.id, { name: legacy }), /already taken/);
  assert.equal((await world.human("owner", "POST", "/channels", { name: legacy, visibility: "public" })).status, 409);
});

// `lounge:@<agent>`: a lounge's own address family (like `dm:@peer`), named by
// its agent's CURRENT name; the lounge channel's `#name` keeps working.
test("lounge:@agent addresses the lounge, its threads and its tasks; #name still works; an old name names nothing", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world);
  const hostName = `host${world.tag}`;
  const posted = await createMessage(channel.id, "user", world.member.id, "question for the host");
  const short = posted.id.slice(0, 8);
  const send = (key: string, target: string, content = "hi") => world.agentApi(key, "POST", "/send", { target, content });
  const okJson = async <T>(response: Response, status = 200): Promise<T> => {
    const body = await response.text();
    assert.equal(response.status, status, body);
    return JSON.parse(body) as T;
  };
  const lastMessage = async (channelId: string) => (await getDb().select().from(messages).where(eq(messages.channelId, channelId)).orderBy(desc(messages.seq)).limit(1))[0];

  // The lounge itself, by its agent's name (any case) and by its channel name.
  for (const target of [`lounge:@${hostName}`, `lounge:@${hostName.toUpperCase()}`, `#${channel.name}`]) {
    const sent = await send(world.hostKey, target, `to ${target}`);
    assert.equal(sent.status, 200, `${target}: ${await sent.text()}`);
    assert.equal((await lastMessage(channel.id))?.content, `to ${target}`, target);
  }

  // A thread in it: the reply lands in the thread under that message.
  const reply = await send(world.hostKey, `lounge:@${hostName}:${short}`, "in the thread");
  assert.equal(reply.status, 200, await reply.text());
  const [thread] = await getDb().select().from(channels).where(and(eq(channels.type, "thread"), eq(channels.parentMessageId, posted.id)));
  assert.ok(thread, "the reply opened the thread");
  assert.equal((await lastMessage(thread.id))?.content, "in the thread");

  // A thread short id from another conversation is not this lounge's thread.
  const elsewhere = await createMessage(world.room.id, "user", world.owner.id, "not in the lounge");
  await getOrCreateThread(elsewhere.id, world.owner.id, "user");
  assert.equal((await send(world.hostKey, `lounge:@${hostName}:${elsewhere.id.slice(0, 8)}`)).status, 404);

  // No such lounge: an agent without one, nobody, a malformed name.
  for (const target of [`lounge:@other${world.tag}`, "lounge:@nobody", `lounge:@${hostName}.x`]) {
    const refused = await send(world.hostKey, target);
    const body = await refused.text();
    assert.equal(refused.status, 404, `${target}: ${body}`);
    assert.equal((JSON.parse(body) as { code?: string }).code, "target_not_found", target);
  }

  // Another agent of the Server posts there too, under either address (reverse: 403).
  for (const target of [`lounge:@${hostName}`, `#${channel.name}`, `lounge:@${hostName}:${short}`]) {
    const sent = await send(world.otherKey, target);
    assert.equal(sent.status, 200, `${target}: ${await sent.text()}`);
  }
  const otherRead = await world.agentApi(world.otherKey, "GET", `/history?channel=${encodeURIComponent(`lounge:@${hostName}`)}`);
  assert.equal(otherRead.status, 200, await otherRead.text());

  // Reads name it lounge:@<agent>: the history target, its thread's, and a resolved message.
  const read = await okJson<{ target: string }>(await world.agentApi(world.hostKey, "GET", `/history?channel=${encodeURIComponent(`#${channel.name}`)}`));
  assert.equal(read.target, `lounge:@${hostName}`);
  const threadRead = await okJson<{ target: string }>(await world.agentApi(world.hostKey, "GET", `/history?channel=${encodeURIComponent(`lounge:@${hostName}:${short}`)}`));
  assert.equal(threadRead.target, `lounge:@${hostName}:${short}`);
  const resolvedMessage = (await okJson<{ message: AgentMessageLike }>(await world.agentApi(world.hostKey, "GET", `/messages/${posted.id}/resolve`))).message;
  assert.equal(resolvedMessage.lounge_agent_name, hostName);
  assert.equal(formatAgentMessageTarget(resolvedMessage), `lounge:@${hostName}`);

  // What the host is delivered carries the lounge's address too (top level and thread).
  const identity = await resolveAgentConversationIdentity(world.server.id, world.host.id, channel.id);
  assert.equal(identity?.lounge_agent_name, hostName);
  assert.equal(formatAgentMessageTarget(identity as AgentMessageLike), `lounge:@${hostName}`);
  const threadIdentity = await resolveAgentConversationIdentity(world.server.id, world.host.id, thread.id);
  assert.equal(threadIdentity?.lounge_agent_name, hostName);
  assert.equal(formatAgentMessageTarget(threadIdentity as AgentMessageLike), `lounge:@${hostName}:${short}`);
  assert.equal(await resolveAgentFacingChannelRef(world.server.id, world.other.id, channel.id), `lounge:@${hostName}`);

  // A task in the lounge is lounge:@<agent>:#N.
  const hostTaskKey = (await mintAgentCredential({ agentId: world.host.id, scopes: ["read", "send", "tasks"], name: "host-tasks", issuedVia: "human", createdByUserId: world.owner.id })).apiKey;
  const created = await okJson<{ tasks: Array<{ taskNumber: number }> }>(await world.agentApi(hostTaskKey, "POST", "/tasks", { channel: `lounge:@${hostName}`, tasks: [{ title: "lounge task", source_message_id: posted.id }] }));
  const taskNumber = created.tasks[0]!.taskNumber;
  const taskReply = await world.agentApi(hostTaskKey, "POST", "/send", { target: `lounge:@${hostName}:#${taskNumber}`, content: "on the task" });
  assert.equal(taskReply.status, 200, await taskReply.text());
  const taskPage = await okJson<{ target: string; messages: Array<{ content?: string }> }>(await world.agentApi(hostTaskKey, "GET", `/history?channel=${encodeURIComponent(`lounge:@${hostName}:#${taskNumber}`)}`));
  assert.equal(taskPage.target, `lounge:@${hostName}:#${taskNumber}`);
  assert.ok(taskPage.messages.some((message) => message.content === "on the task"));

  // Renamed: the new name works, the old one names nothing.
  const renamed = `renamed${world.tag}`;
  await getDb().update(agents).set({ name: renamed }).where(eq(agents.id, world.host.id));
  assert.equal((await send(world.hostKey, `lounge:@${renamed}`, "after rename")).status, 200);
  assert.equal((await lastMessage(channel.id))?.content, "after rename");
  assert.equal((await send(world.hostKey, `lounge:@${hostName}`)).status, 404);
  assert.equal(await resolveAgentFacingChannelRef(world.server.id, world.host.id, channel.id), `lounge:@${renamed}`);
});

test("the unread read's lounge ids: one load per server until the TTL, none in between; a lounge created in this process shows at once", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  let loads = 0;
  let now = 1_000;
  const deps = { now: () => now, load: async () => { loads += 1; return ["x"]; } };
  const serverId = `cache-${world.tag}`;
  assert.deepEqual([...await cachedLoungeChannelIdsInServer(serverId, deps)], ["x"]);
  now += LOUNGE_IDS_CACHE_TTL_MS - 1;
  await cachedLoungeChannelIdsInServer(serverId, deps);
  assert.equal(loads, 1, "within the TTL: no load");
  now += 1;
  await cachedLoungeChannelIdsInServer(serverId, deps);
  assert.equal(loads, 2, "past the TTL: loaded again");
  // Real loader: empty before, the new lounge right after it is created here.
  assert.equal((await cachedLoungeChannelIdsInServer(world.server.id)).size, 0);
  const { channel } = await openLounge(world, "owner");
  assert.ok((await cachedLoungeChannelIdsInServer(world.server.id)).has(channel.id));
});

test("an agent posting an action card at the top of another agent's lounge follows its thread, as a send does (reverse: the card path skipped the follow)", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world, "owner");
  const card = await prepareActionCard({
    serverId: asServerId(world.server.id),
    requesterAgentId: world.other.id,
    targetChannelId: channel.id,
    action: { type: "channel:create", name: `lounge-card-${world.tag}`, visibility: "public" },
  });
  const [thread] = await getDb().select({ id: channels.id }).from(channels)
    .where(and(eq(channels.parentMessageId, card.messageId), eq(channels.type, "thread")));
  assert.ok(thread, "the card's thread exists");
  const [follow] = await getDb().select({ reason: threadFollows.reason }).from(threadFollows)
    .where(and(eq(threadFollows.threadChannelId, thread.id), eq(threadFollows.followerType, "agent"), eq(threadFollows.followerId, world.other.id), isNull(threadFollows.unfollowedAt)));
  assert.equal(follow?.reason, "authored");
});

test("mark all as read in a lounge, for a person who is not a member, reads the threads they follow there (reverse: retired authorization_revoked, nothing read)", async ({ app }) => {
  const world = await seedWorld(app.baseUrl);
  const { channel } = await openLounge(world, "owner");
  const posted = await world.human("owner", "POST", "/messages", { channelId: channel.id, content: "a question" });
  assert.equal(posted.status, 200);
  const body = (await posted.json()) as { id?: string; message?: { id: string } };
  const root = body.message?.id ?? body.id!;
  assert.equal((await world.human("member", "POST", "/channels/threads/follow", { parentMessageId: root })).status, 200);
  const reply = await world.agentApi(world.hostKey, "POST", "/send", { target: `lounge:@${world.host.name}:${root.slice(0, 8)}`, content: "an answer" });
  assert.equal(reply.status, 200, await reply.text());
  const unread = async () => (((await (await world.human("member", "GET", "/channels/dm?include=lounges")).json()) as { lounges: Array<{ lounge: { unreadCount: number } }> }).lounges[0]?.lounge.unreadCount);
  assert.equal(await unread(), 1, "the member has the reply unread, as a follower and not a member");

  const readAll = await world.human("member", "POST", `/channels/${channel.id}/conversation-read-all`);
  assert.equal(readAll.status, 200, await readAll.text());
  assert.equal(await unread(), 0, "mark all as read cleared the followed thread");
  // A Guest still cannot (they cannot read a lounge at all).
  const guest = await world.human("guest", "POST", `/channels/${channel.id}/conversation-read-all`);
  assert.notEqual(guest.status, 200);
});
