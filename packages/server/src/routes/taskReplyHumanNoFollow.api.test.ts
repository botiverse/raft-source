/**
 * Step 2b (#proj-notification:#5): where task_reply_human_no_follow_v0 is on
 * for the replier's local server, a person's reply in a task conversation does
 * not follow them to it (services/taskReplyFollow.ts). The person keeps the
 * task's Activity row as its creator, its assignee or when @mentioned there;
 * an agent's reply (`raft task reply`) still follows the agent. Off: a
 * person's reply follows as before.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { TASK_REPLY_HUMAN_NO_FOLLOW_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { and, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import {
  featureFlagRules,
  featureFlags,
  jointChannels,
  jointChannelServers,
  serverMembers,
  servers,
  threadFollows,
  users,
} from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel } from "../services/channelService";
import { createServer } from "../services/serverService";
import { ensureTaskConversation, getTaskConversation } from "../services/taskConversationService";
import { createTasks } from "../services/taskService";
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

let baseUrl = "";

async function seedUser(label: string) {
  const [user] = await getDb().insert(users).values({
    email: `${label}-${randomUUID()}@slock.test`,
    name: `${label}-${randomUUID().slice(0, 6)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date("2026-01-01T00:00:00.000Z"),
  }).returning();
  return user!;
}

async function flagOn(serverId: string) {
  const db = getDb();
  await db.insert(featureFlags).values({ key: TASK_REPLY_HUMAN_NO_FOLLOW_FEATURE_FLAG_KEY, randomizationUnit: "server", salt: "test", defaultEnabled: false }).onConflictDoNothing();
  await db.insert(featureFlagRules).values({ flagKey: TASK_REPLY_HUMAN_NO_FOLLOW_FEATURE_FLAG_KEY, stage: "server", priority: 0, decision: "allow", values: [serverId] });
}

function headers(token: string, serverId: string) {
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Server-Id": serverId };
}

async function fixture(slug: string, opts: { flag: boolean }) {
  const db = getDb();
  const owner = await seedUser(`${slug}-owner`);
  const member = await seedUser(`${slug}-member`);
  const other = await seedUser(`${slug}-other`);
  const server = await createServer(`NoFollow ${slug}`, `${slug}-${randomUUID().slice(0, 8)}`, owner.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  await db.insert(serverMembers).values([
    { serverId: server.id, userId: member.id, role: "member" },
    { serverId: server.id, userId: other.id, role: "member" },
  ]);
  const channel = await createChannel(server.id, `${slug}-room`);
  for (const user of [owner, member, other]) await addHuman(channel.id, user.id);
  const agent = await createAgent(server.id, `${slug}-agent-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await addAgent(channel.id, agent.id);
  const { apiKey: agentKey } = await mintAgentCredential({
    agentId: agent.id, scopes: ["send", "read", "tasks", "channels"], name: `nofollow-${randomUUID().slice(0, 6)}`, issuedVia: "computer", createdByUserId: null,
  });
  if (opts.flag) await flagOn(server.id);
  return {
    owner, member, other, agent, agentKey, server, channel,
    tokens: { owner: await tokenForHuman(owner.email), member: await tokenForHuman(member.email), other: await tokenForHuman(other.email) },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A task the owner created, with its conversation (the owner follows it, `authored`). */
async function ownersTask(f: Fixture, title: string) {
  const { tasks: [task] } = await createTasks(f.channel.id, "user", f.owner.id, [{ title }], { initiatingServerId: f.server.id });
  const conversationId = (await ensureTaskConversation(task!.id, { initiatingServerId: f.server.id, createdByUserId: f.owner.id }))!.conversation.canonicalChannelId;
  return { task: task!, conversationId };
}

async function webReply(token: string, serverId: string, channelId: string, content: string) {
  const res = await fetch(`${baseUrl}/api/messages`, { method: "POST", headers: headers(token, serverId), body: JSON.stringify({ channelId, content }) });
  assert.equal(res.status, 200, await res.clone().text());
}

async function agentPost(apiKey: string, path: string, body: unknown) {
  const res = await fetch(`${baseUrl}/internal/agent-api/${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const json = await res.json() as any;
  assert.equal(res.status, 200, JSON.stringify(json));
  return json;
}

/** The follower's active follow of the conversation, or null. */
async function follow(conversationId: string, followerType: "user" | "agent", followerId: string) {
  const [row] = await getDb().select({ reason: threadFollows.reason, unfollowedAt: threadFollows.unfollowedAt }).from(threadFollows).where(and(
    eq(threadFollows.threadChannelId, conversationId),
    eq(threadFollows.followerType, followerType),
    eq(threadFollows.followerId, followerId),
  ));
  return row && row.unfollowedAt == null ? row.reason : null;
}

async function taskRow(token: string, serverId: string, conversationId: string) {
  const res = await fetch(`${baseUrl}/api/channels/inbox?filter=all&limit=50`, { headers: headers(token, serverId) });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json() as { items: any[] };
  return body.items.find((item) => item.threadChannelId === conversationId) ?? null;
}

test("flag on: a person's reply does not follow them; the creator keeps the row, an agent's reply follows it, an @mention follows the mentioned", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("on", { flag: true });
  const { task, conversationId } = await ownersTask(f, "draft the launch note");

  await webReply(f.tokens.member, f.server.id, conversationId, "I have thoughts on this");
  assert.equal(await follow(conversationId, "user", f.member.id), null, "the replier does not follow");
  assert.equal(await taskRow(f.tokens.member, f.server.id, conversationId), null, "so the replier has no Activity row for it");
  assert.equal(await follow(conversationId, "user", f.owner.id), "authored", "the creator still follows");
  assert.equal((await taskRow(f.tokens.owner, f.server.id, conversationId))?.unreadCount, 1, "the creator's row counts the reply");

  await webReply(f.tokens.owner, f.server.id, conversationId, "ok, looking");
  assert.equal(await follow(conversationId, "user", f.owner.id), "authored", "the creator's own reply leaves their follow as it was");

  await agentPost(f.agentKey, "tasks/reply", { channel: `#${f.channel.name}`, task_number: task.taskNumber, content: "drafting now" });
  assert.equal(await follow(conversationId, "agent", f.agent.id), "replied", "an agent's reply still follows the agent");

  await webReply(f.tokens.member, f.server.id, conversationId, `@${f.other.name} can you check the numbers?`);
  assert.equal(await follow(conversationId, "user", f.other.id), "mentioned", "an @mention still follows the person mentioned");
  assert.ok(await taskRow(f.tokens.other, f.server.id, conversationId), "and gives them the row");
  assert.equal(await follow(conversationId, "user", f.member.id), null, "the replier still does not follow");
});

test("flag on: an agent's answer that @mentions the non-following replier gives them the row, unread 1", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("answer", { flag: true });
  const { task, conversationId } = await ownersTask(f, "what does the error mean");
  await webReply(f.tokens.member, f.server.id, conversationId, "I hit this too, any idea?");
  assert.equal(await taskRow(f.tokens.member, f.server.id, conversationId), null, "the replier has no row yet");

  await agentPost(f.agentKey, "tasks/reply", { channel: `#${f.channel.name}`, task_number: task.taskNumber, content: `@${f.member.name} it is the expired token, re-login fixes it` });
  assert.equal(await follow(conversationId, "user", f.member.id), "mentioned", "the mention follows the replier");
  const row = await taskRow(f.tokens.member, f.server.id, conversationId);
  assert.ok(row, "the agent's @mention answer gives the replier the task's row");
  assert.equal(row.unreadCount, 1, "with the answer unread");
  assert.equal(row.hasMention, true);
});

test("flag on: an assignee who replies keeps the row as the assignee; a person who unfollowed is not brought back by replying", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("assignee", { flag: true });
  const { task, conversationId } = await ownersTask(f, "fix the pricing table");
  const assigned = await fetch(`${baseUrl}/api/tasks/${task.id}/assignee`, {
    method: "PATCH", headers: headers(f.tokens.owner, f.server.id), body: JSON.stringify({ assignee: { type: "user", id: f.member.id } }),
  });
  assert.equal(assigned.status, 200, await assigned.clone().text());
  await webReply(f.tokens.member, f.server.id, conversationId, "on it");
  assert.equal(await follow(conversationId, "user", f.member.id), "assigned");

  const unfollow = await fetch(`${baseUrl}/api/channels/threads/unfollow`, {
    method: "POST", headers: headers(f.tokens.owner, f.server.id), body: JSON.stringify({ threadChannelId: conversationId }),
  });
  assert.equal(unfollow.status, 200, await unfollow.clone().text());
  await webReply(f.tokens.owner, f.server.id, conversationId, "one more thing");
  assert.equal(await follow(conversationId, "user", f.owner.id), null, "replying does not undo an unfollow");
});

test("flag off: a person's reply follows them to the task conversation, as before", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("off", { flag: false });
  const { conversationId } = await ownersTask(f, "same as ever");
  await webReply(f.tokens.member, f.server.id, conversationId, "chiming in");
  assert.equal(await follow(conversationId, "user", f.member.id), "replied");
  assert.ok(await taskRow(f.tokens.member, f.server.id, conversationId), "the replier has the row");
});

test("joint task, flag on for the replier's server only: the peer's reply does not follow, a host person's reply does", async ({ app }) => {
  baseUrl = app.baseUrl;
  const db = getDb();
  const hostOwner = await seedUser("j-host-owner");
  const hostMember = await seedUser("j-host-member");
  const peerOwner = await seedUser("j-peer-owner");
  const hostServer = await createServer("NoFollow Host", `jhost-${randomUUID().slice(0, 6)}`, hostOwner.id);
  const peerServer = await createServer("NoFollow Peer", `jpeer-${randomUUID().slice(0, 6)}`, peerOwner.id);
  for (const id of [hostServer.id, peerServer.id]) await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, id));
  await db.insert(serverMembers).values({ serverId: hostServer.id, userId: hostMember.id, role: "member" });
  const storage = await createChannel(hostServer.id, "jroom-storage", undefined, "channel");
  const hostProjection = await createChannel(hostServer.id, "jroom", undefined, "joint");
  const peerProjection = await createChannel(peerServer.id, "jroom", undefined, "joint");
  const [joint] = await db.insert(jointChannels).values({ canonicalChannelId: storage.id, createdByServerId: hostServer.id, createdByUserId: hostOwner.id }).returning();
  await db.insert(jointChannelServers).values([
    { jointChannelId: joint!.id, serverId: hostServer.id, localChannelId: hostProjection.id, role: "host", joinedByUserId: hostOwner.id },
    { jointChannelId: joint!.id, serverId: peerServer.id, localChannelId: peerProjection.id, role: "participant", joinedByUserId: peerOwner.id },
  ]);
  await addHuman(hostProjection.id, hostOwner.id);
  await addHuman(hostProjection.id, hostMember.id);
  await addHuman(peerProjection.id, peerOwner.id);
  await flagOn(peerServer.id);

  const { tasks: [task] } = await createTasks(storage.id, "user", hostOwner.id, [{ title: "joint copy" }], { initiatingServerId: hostServer.id });
  await ensureTaskConversation(task!.id, { initiatingServerId: hostServer.id, createdByUserId: hostOwner.id });
  const conversation = (await getTaskConversation(task!.id))!;
  const peerLocal = conversation.localByServer.get(peerServer.id)!.localChannelId;
  const hostLocal = conversation.localByServer.get(hostServer.id)!.localChannelId;

  await webReply(await tokenForHuman(peerOwner.email), peerServer.id, peerLocal, "peer side reply");
  assert.equal(await follow(peerLocal, "user", peerOwner.id), null, "the peer's reply does not follow (flag on for the peer server)");

  await webReply(await tokenForHuman(hostMember.email), hostServer.id, hostLocal, "host side reply");
  assert.equal(await follow(hostLocal, "user", hostMember.id), "replied", "the host server's flag is off: its person still follows");
});

test("finding: an agent's claim and status change are not unread on a following person's task row", async ({ app }) => {
  baseUrl = app.baseUrl;
  const f = await fixture("lifecycle", { flag: true });
  const { task, conversationId } = await ownersTask(f, "ship it");
  await webReply(f.tokens.owner, f.server.id, conversationId, "here is the plan");
  assert.equal((await taskRow(f.tokens.owner, f.server.id, conversationId))?.unreadCount, 0);
  await agentPost(f.agentKey, "tasks/claim", { channel: `#${f.channel.name}`, task_numbers: [task.taskNumber] });
  await agentPost(f.agentKey, "tasks/update-status", { channel: `#${f.channel.name}`, task_number: task.taskNumber, status: "in_review" });
  const row = await taskRow(f.tokens.owner, f.server.id, conversationId);
  assert.ok(row, "the creator has the task's row");
  // Lifecycle lines count as unread for following agents (they wake them), not
  // for a person (countsTowardTaskConversationUnread): the row's latest
  // activity and preview move to the line, its unread stays 0.
  assert.equal(row.unreadCount, 0, "lifecycle lines are not unread for a person");
  assert.equal(row.latestActivitySenderId, "system", "the row's latest activity is the lifecycle line");
});
