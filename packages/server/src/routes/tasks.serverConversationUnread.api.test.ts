import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
/**
 * Tasks board unread marker (#triage:#751): a GET /api/tasks/server page
 * carries `conversationUnreadCount` on each task whose conversation the viewer
 * actively follows — Activity's count for that conversation (chat messages
 * from others after the viewer's read cursor; lifecycle lines never count) —
 * and leaves it out for a task the viewer does not follow and on the legacy
 * full list. Reading the conversation (POST /channels/:id/read) clears it.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { serverMembers, servers, threadFollows, users } from "../db/schema";
import { createAgent } from "../services/agentService";
import { acceptJointChannelInvite, addHuman, createChannel, createJointChannel } from "../services/channelService";
import { createMessage } from "../services/messageService";
import { createServer } from "../services/serverService";
import { createTasks } from "../services/taskService";
import { ensureTaskConversation } from "../services/taskConversationService";
import { installFakeIo } from "./channels.api.fixtures";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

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

type BoardTask = { id: string; conversationUnreadCount?: number };

test("tasks board: conversationUnreadCount for followed task conversations, cleared on read", async ({ app }) => {
  installFakeIo(app.app);
  const db = getDb();
  const owner = await seedUser("tbu-owner");
  const viewer = await seedUser("tbu-viewer");
  const server = await createServer("Tasks board unread", `tbu-${randomUUID().slice(0, 8)}`, owner.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  await db.insert(serverMembers).values({ serverId: server.id, userId: viewer.id, role: "member" });
  const channel = await createChannel(server.id, `tbu-room-${randomUUID().slice(0, 6)}`);
  await addHuman(channel.id, owner.id);
  await addHuman(channel.id, viewer.id);
  const agent = await createAgent(server.id, `tbu-agent-${randomUUID().slice(0, 6)}`, { runtime: "codex" });

  // The viewer creates (and so follows) `followed`; the owner creates `other`.
  const followed = (await createTasks(channel.id, "user", viewer.id, [{ title: "followed task" }], { initiatingServerId: server.id })).tasks[0]!;
  const other = (await createTasks(channel.id, "user", owner.id, [{ title: "not followed by the viewer" }], { initiatingServerId: server.id })).tasks[0]!;
  const followedConversation = (await ensureTaskConversation(followed.id, { initiatingServerId: server.id }))?.conversation;
  const otherConversation = (await ensureTaskConversation(other.id, { initiatingServerId: server.id }))?.conversation;
  assert.ok(followedConversation && otherConversation);
  const followedId = followedConversation.canonicalChannelId;
  const [follow] = await db.select().from(threadFollows).where(and(
    eq(threadFollows.threadChannelId, followedId),
    eq(threadFollows.followerType, "user"),
    eq(threadFollows.followerId, viewer.id),
  ));
  assert.equal(follow?.reason, "authored", "the creator follows the task conversation");

  const token = await tokenForHuman(viewer.email);
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Server-Id": server.id };
  const page = async (query = "limit=50&detail=summary") => {
    const response = await fetch(`${app.baseUrl}/api/tasks/server?${query}`, { headers });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json() as { tasks: BoardTask[] };
    return new Map(body.tasks.map((task) => [task.id, task]));
  };

  // Followed, nothing new yet: 0, present. Not followed: absent.
  let tasks = await page();
  assert.equal(tasks.get(followed.id)?.conversationUnreadCount, 0);
  assert.equal(tasks.get(other.id)?.conversationUnreadCount, undefined, "a task the viewer does not follow carries no unread");

  // Two replies from the agent, one of the viewer's own, and a lifecycle line.
  await createMessage(followedId, "agent", agent.id, "first update");
  await createMessage(followedId, "user", viewer.id, "my own reply");
  await createMessage(followedId, "agent", agent.id, "moved to in progress", "system");
  const last = await createMessage(followedId, "agent", agent.id, "second update");
  await createMessage(otherConversation.canonicalChannelId, "agent", agent.id, "news the viewer does not follow");

  tasks = await page();
  assert.equal(tasks.get(followed.id)?.conversationUnreadCount, 2, "others' chat replies count; own and lifecycle lines do not");
  assert.equal(tasks.get(other.id)?.conversationUnreadCount, undefined);
  // Every paginated board shape carries it (sorted walk too), never the legacy full list.
  assert.equal((await page("limit=50&sort=activity")).get(followed.id)?.conversationUnreadCount, 2);
  assert.equal((await page("")).get(followed.id)?.conversationUnreadCount, undefined, "the legacy full list is unchanged");
  // Only paginated pages compute it: a read without `limit` lists every task
  // on the server (Tenny, #triage:#751).
  assert.equal((await page("detail=summary")).get(followed.id)?.conversationUnreadCount, undefined, "no limit: not computed");

  // Reading the conversation (what opening it does) clears it.
  const read = await fetch(`${app.baseUrl}/api/channels/${followedId}/read`, {
    method: "POST",
    headers,
    body: JSON.stringify({ seq: Number(last.seq) }),
  });
  assert.equal(read.status, 200, await read.clone().text());
  assert.equal((await page()).get(followed.id)?.conversationUnreadCount, 0, "read: no unread");

  // Unfollowing removes it.
  const unfollow = await fetch(`${app.baseUrl}/api/channels/threads/unfollow`, {
    method: "POST",
    headers,
    body: JSON.stringify({ threadChannelId: followedId }),
  });
  assert.equal(unfollow.status, 200, await unfollow.clone().text());
  await createMessage(followedId, "agent", agent.id, "after the unfollow");
  assert.equal((await page()).get(followed.id)?.conversationUnreadCount, undefined, "unfollowed: no unread");
});

test("tasks board on a joint channel: the follow and read cursor are on the viewer's local conversation, the messages on the canonical one", async ({ app }) => {
  installFakeIo(app.app);
  const db = getDb();
  const prefix = `tbuj-${randomUUID().slice(0, 8)}`;
  const hostOwner = await seedUser(`${prefix}-host`);
  const targetOwner = await seedUser(`${prefix}-target`);
  const hostServer = await createServer(`${prefix} host`, `${prefix}-host`, hostOwner.id);
  const targetServer = await createServer(`${prefix} target`, `${prefix}-target`, targetOwner.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, hostServer.id));
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, targetServer.id));
  const hosted = await createJointChannel({
    hostServerId: hostServer.id,
    createdByUserId: hostOwner.id,
    name: `${prefix}-room`,
    jointInvites: [{ targetServerSlug: targetServer.slug, invitedPeople: [targetOwner.email] }],
  });
  const targetProjection = await acceptJointChannelInvite({
    inviteId: hosted.invites[0]!.id,
    targetServerId: targetServer.id,
    acceptedByUserId: targetOwner.id,
  });
  const hostToken = await tokenForHuman(hostOwner.email);
  const targetToken = await tokenForHuman(targetOwner.email);
  const headersFor = (token: string, serverId: string) => ({ "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Server-Id": serverId });
  const hostHeaders = headersFor(hostToken, hostServer.id);
  const targetHeaders = headersFor(targetToken, targetServer.id);

  // The host's owner creates the task (and follows it on the host's local conversation).
  const created = await fetch(`${app.baseUrl}/api/tasks/channel/${hosted.channel.id}`, {
    method: "POST", headers: hostHeaders, body: JSON.stringify({ tasks: [{ title: "joint task" }] }),
  });
  assert.equal(created.status, 200, await created.clone().text());
  const taskId = (await created.json() as { tasks: Array<{ id: string }> }).tasks[0]!.id;
  const open = async (headers: Record<string, string>) => {
    const res = await fetch(`${app.baseUrl}/api/tasks/${taskId}/conversation`, { method: "POST", headers });
    assert.equal(res.status, 200, await res.clone().text());
    return await res.json() as { conversationChannelId: string; canonicalConversationChannelId: string };
  };
  const hostFace = await open(hostHeaders);
  const targetFace = await open(targetHeaders);
  assert.equal(targetProjection.type, "joint");
  assert.notEqual(targetFace.conversationChannelId, hostFace.conversationChannelId, "each server has its own local conversation");

  const hostBoard = async () => {
    const res = await fetch(`${app.baseUrl}/api/tasks/server?limit=50&detail=summary`, { headers: hostHeaders });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json() as { tasks: BoardTask[] }).tasks.find((task) => task.id === taskId);
  };
  assert.equal((await hostBoard())?.conversationUnreadCount, 0);

  // The other server's person replies through their local conversation (stored canonically).
  const write = await fetch(`${app.baseUrl}/api/messages`, {
    method: "POST", headers: targetHeaders, body: JSON.stringify({ channelId: targetFace.conversationChannelId, content: "from the other server" }),
  });
  assert.equal(write.status, 200, await write.clone().text());
  const { seq } = await write.json() as { seq: number | string };
  assert.equal((await hostBoard())?.conversationUnreadCount, 1, "the host's board counts the canonical reply");

  // Reading on the host's local conversation clears it.
  const read = await fetch(`${app.baseUrl}/api/channels/${hostFace.conversationChannelId}/read`, {
    method: "POST", headers: hostHeaders, body: JSON.stringify({ seq: Number(seq) }),
  });
  assert.equal(read.status, 200, await read.clone().text());
  assert.equal((await hostBoard())?.conversationUnreadCount, 0, "read on the local conversation: no unread");
});
