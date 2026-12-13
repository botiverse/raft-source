import { fillJointMembersFromChannelHumans } from "../test/jointMemberFill";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
/**
 * Task v2 coverage gaps — joint channels (coverage matrix C12, C13, C14;
 * RFC 078 "Joint channels"):
 *  - C12: a channel converted to joint while a task v2 task had no
 *    conversation yet: the first use after the conversion creates a joint
 *    conversation directly (canonical on the storage side + the host's local
 *    conversation, linked like a joint thread), and replies land canonically;
 *  - C13: a server that joins a joint channel which already has task
 *    conversations gets its own local conversation for each; its people read
 *    the earlier discussion and write into it, and the other side hears them;
 *  - C14: on the invited side, a task from before the conversion is
 *    read-only — `raft task reply` is refused (403 joint_task_read_only) and
 *    writes nothing, and so are `message send` at its ref (which creates no
 *    conversation) and the web send into its conversation; a task created
 *    after the conversion is writable;
 *  - C14b: there, a task from before the conversion that already had a
 *    discussion is readable (read-only): opening it answers the participant's
 *    own local conversation, its earlier replies read from the canonical
 *    conversation (no copy), and a send or a reaction (person or agent) into
 *    it is refused, as is acting on an action card asked there before the
 *    conversion (the host still answers it); a participant with no local
 *    conversation yet gets one
 *    made on open (the face only, no message copied), unless its channel is
 *    archived.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import {
  actionCards,
  channelConversionJobs,
  channels,
  inboxNotificationFacts,
  jointChannels,
  jointChannelServers,
  messageReactions,
  messages,
  serverMembers,
  servers as serversTable,
  tasks,
  threadFollows,
  users,
} from "../db/schema";
import { prepareActionCard } from "../services/actionCardsService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent } from "../services/agentService";
import { acceptJointChannelInvite, addAgent, addHuman, createChannel, createJointChannel, inviteServerToJointChannel } from "../services/channelService";
import { runChannelConversionJob, startChannelToJointConversion } from "../services/channelConversionService";
import { createMessage } from "../services/messageService";
import { createServer } from "../services/serverService";
import { isTaskConversationReadOnly } from "../services/taskChannelSurface";
import * as taskService from "../services/taskService";
import { seedPreV2Task } from "../test/integration/preV2Task";

const test = createApiTest({
  humanActivityMuteFlagDefaultEnabled: true,
});

type Delivery = { agentId: string; payload: Record<string, unknown> };

function installRecordingOrchestrator(app: { set: (key: string, value: unknown) => void }): Delivery[] {
  const deliveries: Delivery[] = [];
  const deliverMessage = async (agentId: string, payload: Record<string, unknown>) => {
    deliveries.push({ agentId, payload });
    return { status: "queued" as const };
  };
  app.set("agentOrchestrator", {
    deliverMessage,
    deliverMessagesOnChannel: (_channelId: string, batch: ReadonlyArray<{ agentId: string; message: Record<string, unknown> }>) =>
      batch.map(({ agentId, message }) => deliverMessage(agentId, message)),
    loadDeliveryGates: async () => null,
    recordAgentRaftAction: async () => {},
  });
  return deliveries;
}

async function waitFor<T>(label: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 300));
}

async function seedUser(label: string) {
  const [user] = await getDb().insert(users).values({
    email: `${label}-${randomUUID()}@slock.test`,
    name: `${label}-${randomUUID().slice(0, 8)}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date("2026-01-01T00:00:00.000Z"),
  }).returning();
  return user!;
}

async function createFounderServer(name: string, slug: string, ownerId: string) {
  const server = await createServer(name, slug, ownerId);
  await getDb().update(serversTable).set({ plan: "founder" }).where(eq(serversTable.id, server.id));
  return server;
}

function humanHeaders(token: string, serverId: string) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Server-Id": serverId };
}

async function agentKey(agentId: string) {
  const { apiKey } = await mintAgentCredential({
    agentId,
    scopes: ["send", "read", "tasks", "channels"],
    name: `gaps-joint-${randomUUID().slice(0, 6)}`,
    issuedVia: "computer", createdByUserId: null,
  });
  return apiKey;
}

async function agentPost(baseUrl: string, apiKey: string, path: string, body: unknown) {
  const res = await fetch(`${baseUrl}/internal/agent-api/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

async function taskRow(taskId: string) {
  const [row] = await getDb().select().from(tasks).where(eq(tasks.id, taskId));
  return row!;
}

async function taskFaces(taskId: string) {
  return getDb().select().from(channels).where(and(eq(channels.taskId, taskId), eq(channels.type, "task")));
}

/** The joint link of a canonical task conversation: its per-server local conversations. */
async function jointLocals(canonicalConversationId: string) {
  const [joint] = await getDb().select().from(jointChannels).where(eq(jointChannels.canonicalChannelId, canonicalConversationId));
  if (!joint) return [];
  return getDb().select().from(jointChannelServers).where(eq(jointChannelServers.jointChannelId, joint.id));
}

async function openConversation(baseUrl: string, token: string, serverId: string, taskId: string) {
  const res = await fetch(`${baseUrl}/api/tasks/${taskId}/conversation`, { method: "POST", headers: humanHeaders(token, serverId) });
  assert.equal(res.status, 200, await res.clone().text());
  return await res.json() as { conversationChannelId: string; canonicalConversationChannelId: string; created: boolean };
}

// ── C12 ──

test("C12 convert to joint before a lazy task's conversation exists: the first use creates a joint conversation (canonical + host local)", async ({ app }) => {
  const db = getDb();
  const prefix = `c12-${randomUUID().slice(0, 8)}`;
  const owner = await seedUser(`${prefix}-owner`);
  const server = await createFounderServer(`${prefix} host`, `${prefix}-host`, owner.id);
  const channel = await createChannel(server.id, `${prefix}-room`, "convert me", "channel");
  await addHuman(channel.id, owner.id);
  const agent = await createAgent(server.id, `${prefix}-agent`, { runtime: "claude" });
  await addAgent(channel.id, agent.id);
  installRecordingOrchestrator(app.app);

  const { tasks: [created] } = await taskService.createTasks(channel.id, "user", owner.id, [{ title: "discuss after the move" }]);
  const lazy = await taskRow(created!.id);
  assert.equal(lazy.ownConversation, true);
  assert.equal(lazy.conversationChannelId, null, "no conversation before the conversion");

  const job = await startChannelToJointConversion({ serverId: server.id, sourceChannelId: channel.id, createdByUserId: owner.id, mode: "fenced" });
  const completed = await runChannelConversionJob(job.id);
  assert.equal(completed.status, "done");
  const [parentProjection] = await db
    .select({ canonicalChannelId: jointChannels.canonicalChannelId })
    .from(jointChannelServers)
    .innerJoin(jointChannels, eq(jointChannels.id, jointChannelServers.jointChannelId))
    .where(eq(jointChannelServers.localChannelId, channel.id));
  assert.ok(parentProjection, "the channel is now the host's projection of a joint channel");
  const canonicalParentId = parentProjection!.canonicalChannelId;
  const moved = await taskRow(created!.id);
  assert.equal(moved.channelId, canonicalParentId, "the task moved to the canonical channel");
  assert.equal(moved.ownConversation, true, "still a task v2 task");
  assert.equal(moved.conversationChannelId, null, "still no conversation after the conversion");
  assert.deepEqual(await taskFaces(created!.id), []);

  // First use after the conversion: the host owner opens it to write.
  const ownerToken = await tokenForHuman(owner.email);
  const opened = await openConversation(app.baseUrl, ownerToken, server.id, created!.id);
  assert.equal(opened.created, true);
  const faces = await taskFaces(created!.id);
  assert.deepEqual(faces.map((face) => face.parentChannelId).sort(), [canonicalParentId, channel.id].sort(), "canonical + the host's local conversation");
  const canonicalFace = faces.find((face) => face.parentChannelId === canonicalParentId)!;
  const hostFace = faces.find((face) => face.parentChannelId === channel.id)!;
  assert.equal(opened.canonicalConversationChannelId, canonicalFace.id);
  assert.equal(opened.conversationChannelId, hostFace.id, "the host reader gets its local conversation");
  assert.equal(hostFace.serverId, server.id);
  assert.notEqual(canonicalFace.serverId, server.id, "the canonical conversation lives on the joint storage server");
  assert.equal((await taskRow(created!.id)).conversationChannelId, canonicalFace.id);
  assert.deepEqual(
    (await jointLocals(canonicalFace.id)).map((local) => [local.serverId, local.localChannelId, local.role]),
    [[server.id, hostFace.id, "host"]],
    "linked like a joint thread",
  );
  const [creatorFollow] = await db.select().from(threadFollows).where(and(
    eq(threadFollows.followerType, "user"),
    eq(threadFollows.followerId, owner.id),
    eq(threadFollows.parentTaskId, created!.id),
  ));
  assert.deepEqual([creatorFollow?.threadChannelId, creatorFollow?.reason], [hostFace.id, "authored"], "the creator follows on the host's local conversation");

  // A reply from the host's agent lands in the canonical conversation.
  const reply = await agentPost(app.baseUrl, await agentKey(agent.id), "tasks/reply", {
    channel: `#${channel.name}`, task_number: created!.taskNumber, content: "first word after the move",
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const [stored] = await db.select().from(messages).where(eq(messages.id, reply.body.messageId));
  assert.equal(stored!.channelId, canonicalFace.id, "replies are stored in the canonical conversation");
});

// ── C13 ──

test("C13 a server joining a joint channel that already has a task conversation gets its local conversation, reads the discussion and writes into it", async ({ app }) => {
  const db = getDb();
  const prefix = `c13-${randomUUID().slice(0, 8)}`;
  const hostOwner = await seedUser(`${prefix}-host-owner`);
  const targetOwner = await seedUser(`${prefix}-target-owner`);
  const hostServer = await createFounderServer(`${prefix} host`, `${prefix}-host`, hostOwner.id);
  const targetServer = await createFounderServer(`${prefix} target`, `${prefix}-target`, targetOwner.id);
  installRecordingOrchestrator(app.app);

  const hosted = await createJointChannel({
    hostServerId: hostServer.id,
    createdByUserId: hostOwner.id,
    name: `${prefix}-room`,
    jointInvites: [{ targetServerSlug: targetServer.slug, invitedPeople: [targetOwner.email] }],
  });
  const hostProjection = hosted.channel;
  const canonicalParentId = hosted.jointChannel.canonicalChannelId;
  const hostToken = await tokenForHuman(hostOwner.email);
  const createRes = await fetch(`${app.baseUrl}/api/tasks/channel/${hostProjection.id}`, {
    method: "POST",
    headers: humanHeaders(hostToken, hostServer.id),
    body: JSON.stringify({ tasks: [{ title: "already discussed" }] }),
  });
  assert.equal(createRes.status, 200, await createRes.clone().text());
  const createdTask = (await createRes.json() as { tasks: Array<{ id: string; taskNumber: number }> }).tasks[0]!;
  const opened = await openConversation(app.baseUrl, hostToken, hostServer.id, createdTask.id);
  const hostFaceId = opened.conversationChannelId;
  const canonicalId = opened.canonicalConversationChannelId;
  const earlier = await fetch(`${app.baseUrl}/api/messages`, {
    method: "POST",
    headers: humanHeaders(hostToken, hostServer.id),
    body: JSON.stringify({ channelId: hostFaceId, content: "discussed before the target joined" }),
  });
  assert.equal(earlier.status, 200, await earlier.clone().text());
  assert.deepEqual((await jointLocals(canonicalId)).map((local) => local.serverId), [hostServer.id], "only the host has a local conversation so far");

  const targetProjection = await acceptJointChannelInvite({
    inviteId: hosted.invites[0]!.id,
    targetServerId: targetServer.id,
    acceptedByUserId: targetOwner.id,
  });
  assert.equal(targetProjection.type, "joint");

  // The joining server got a local conversation under its local channel.
  const faces = await taskFaces(createdTask.id);
  const targetFace = faces.find((face) => face.parentChannelId === targetProjection.id);
  assert.ok(targetFace, "the joining server has a local task conversation under its local channel");
  assert.equal(targetFace!.serverId, targetServer.id);
  assert.deepEqual(
    faces.map((face) => face.parentChannelId).sort(),
    [canonicalParentId, hostProjection.id, targetProjection.id].sort(),
    "still one canonical conversation; one local conversation per server",
  );
  assert.deepEqual(
    (await jointLocals(canonicalId)).map((local) => local.serverId).sort(),
    [hostServer.id, targetServer.id].sort(),
    "the joining server's conversation is linked to the canonical one",
  );

  // The joining side resolves, reads and writes it.
  const targetToken = await tokenForHuman(targetOwner.email);
  const reopened = await openConversation(app.baseUrl, targetToken, targetServer.id, createdTask.id);
  assert.deepEqual([reopened.created, reopened.conversationChannelId, reopened.canonicalConversationChannelId], [false, targetFace!.id, canonicalId]);
  const history = await fetch(`${app.baseUrl}/api/messages/channel/${targetFace!.id}?limit=10`, { headers: humanHeaders(targetToken, targetServer.id) });
  assert.equal(history.status, 200, await history.clone().text());
  const historyBody = await history.json() as { messages: Array<{ content: string }> };
  assert.ok(historyBody.messages.some((message) => message.content === "discussed before the target joined"), "the joining side reads the earlier discussion");
  const write = await fetch(`${app.baseUrl}/api/messages`, {
    method: "POST",
    headers: humanHeaders(targetToken, targetServer.id),
    body: JSON.stringify({ channelId: targetFace!.id, content: "hello from the new server" }),
  });
  assert.equal(write.status, 200, await write.clone().text());
  const { id: written } = await write.json() as { id: string };
  const [stored] = await db.select().from(messages).where(eq(messages.id, written));
  assert.equal(stored!.channelId, canonicalId, "stored in the canonical conversation");
  // The host-side creator (following on the host's local conversation) hears it.
  const facts = await waitFor("host creator entry", async () => {
    const rows = await db.select().from(inboxNotificationFacts).where(and(
      eq(inboxNotificationFacts.messageId, written),
      eq(inboxNotificationFacts.receiverType, "user"),
      eq(inboxNotificationFacts.receiverId, hostOwner.id),
    ));
    return rows.length > 0 ? rows : null;
  });
  assert.deepEqual(facts.map((fact) => [fact.kind, fact.sourceChannelId]), [["task", hostFaceId]]);
});

// ── C14 ──

test("C14 invited side of a converted joint channel: raft task reply and message send on a task from before the conversion are refused (read-only); a later task is writable", async ({ app }) => {
  const db = getDb();
  const prefix = `c14-${randomUUID().slice(0, 8)}`;
  const hostOwner = await seedUser(`${prefix}-host-owner`);
  const peerOwner = await seedUser(`${prefix}-peer-owner`);
  const hostServer = await createServer("History Host", `${prefix}-host`, hostOwner.id);
  const peerServer = await createServer("History Peer", `${prefix}-peer`, peerOwner.id);
  const canonical = await createChannel(hostServer.id, `${prefix}-room-storage`, undefined, "channel");
  const hostProjection = await createChannel(hostServer.id, `${prefix}-room`, undefined, "joint");
  const peerProjection = await createChannel(peerServer.id, `${prefix}-room`, undefined, "joint");
  await addHuman(hostProjection.id, hostOwner.id);
  await addHuman(peerProjection.id, peerOwner.id);
  const [joint] = await db.insert(jointChannels).values({
    canonicalChannelId: canonical.id,
    createdByServerId: hostServer.id,
    createdByUserId: hostOwner.id,
  }).returning();
  await db.insert(jointChannelServers).values([
    { jointChannelId: joint!.id, serverId: hostServer.id, localChannelId: hostProjection.id, role: "host", joinedByUserId: hostOwner.id },
    { jointChannelId: joint!.id, serverId: peerServer.id, localChannelId: peerProjection.id, role: "participant", joinedByUserId: peerOwner.id },
  ]);
  await fillJointMembersFromChannelHumans();
  // The channel became joint by a conversion on 2026-08-20: tasks from before
  // it are historical on the participant side.
  await db.insert(channelConversionJobs).values({
    serverId: hostServer.id,
    sourceChannelId: hostProjection.id,
    sourceChannelType: "channel",
    status: "done",
    phase: "done", state: "succeeded",
    canonicalChannelId: canonical.id,
    jointChannelId: joint!.id,
    createdByUserId: hostOwner.id,
    createdAt: new Date("2026-08-20T00:00:00.000Z"),
    completedAt: new Date("2026-08-20T00:01:00.000Z"),
  });
  const peerAgent = await createAgent(peerServer.id, `${prefix}-peer-agent`, { runtime: "claude" });
  await addAgent(peerProjection.id, peerAgent.id);
  installRecordingOrchestrator(app.app);

  const { tasks: [historical] } = await taskService.createTasks(canonical.id, "user", hostOwner.id, [{ title: "from before the conversion" }], { initiatingServerId: hostServer.id });
  const { tasks: [fresh] } = await taskService.createTasks(canonical.id, "user", hostOwner.id, [{ title: "after the conversion" }], { initiatingServerId: hostServer.id });
  await db.update(tasks).set({ createdAt: new Date("2026-08-19T00:00:00.000Z"), updatedAt: new Date("2026-08-19T00:00:00.000Z") }).where(eq(tasks.id, historical!.id));
  await db.update(tasks).set({ createdAt: new Date("2026-08-21T00:00:00.000Z"), updatedAt: new Date("2026-08-21T00:00:00.000Z") }).where(eq(tasks.id, fresh!.id));
  const key = await agentKey(peerAgent.id);
  const board = `#${peerProjection.name}`;

  const refused = await agentPost(app.baseUrl, key, "tasks/reply", { channel: board, task_number: historical!.taskNumber, content: "can I add to this?" });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "joint_task_read_only");
  await settle();
  assert.equal((await taskRow(historical!.id)).conversationChannelId, null, "the refused reply created no conversation");
  assert.deepEqual(await taskFaces(historical!.id), []);
  // `message send` at the task ref, as every CLI from before task v2 posts
  // there, is refused the same way, before a conversation is created.
  const sendRefused = await agentPost(app.baseUrl, key, "send", { target: `${board}:#${historical!.taskNumber}`, content: "or through message send?" });
  assert.equal(sendRefused.status, 403, JSON.stringify(sendRefused.body));
  assert.equal(sendRefused.body.code, "joint_task_read_only");
  await settle();
  assert.equal((await taskRow(historical!.id)).conversationChannelId, null, "the refused send created no conversation");
  assert.deepEqual(await taskFaces(historical!.id), []);
  // The web send's rule: the historical task's conversation is read-only
  // under the participant's channel only.
  assert.equal(await isTaskConversationReadOnly(peerServer.id, { type: "task", taskId: historical!.id, parentChannelId: peerProjection.id }), true);
  assert.equal(await isTaskConversationReadOnly(hostServer.id, { type: "task", taskId: historical!.id, parentChannelId: hostProjection.id }), false);
  assert.equal(await isTaskConversationReadOnly(peerServer.id, { type: "task", taskId: fresh!.id, parentChannelId: peerProjection.id }), false);

  const accepted = await agentPost(app.baseUrl, key, "tasks/reply", { channel: board, task_number: fresh!.taskNumber, content: "joining in" });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const canonicalConversationId = (await taskRow(fresh!.id)).conversationChannelId;
  assert.ok(canonicalConversationId, "a task created after the conversion takes replies from the invited side");
  const [stored] = await db.select().from(messages).where(eq(messages.id, accepted.body.messageId));
  assert.equal(stored!.channelId, canonicalConversationId);

  // The web send: the participant's own conversation of the historical task
  // (as a host-side discussion would have given it) is read-only for its people.
  const [peerFace] = await db.insert(channels).values({
    serverId: peerServer.id,
    name: `${prefix}-historical-conversation`,
    type: "task",
    parentChannelId: peerProjection.id,
    taskId: historical!.id,
  }).returning();
  const peerToken = await tokenForHuman(peerOwner.email);
  const web = await fetch(`${app.baseUrl}/api/messages`, {
    method: "POST",
    headers: humanHeaders(peerToken, peerServer.id),
    body: JSON.stringify({ channelId: peerFace!.id, content: "from the web, on a historical task" }),
  });
  assert.equal(web.status, 403, await web.clone().text());
  assert.equal(((await web.json()) as { code?: string }).code, "joint_task_read_only");
  await settle();
  assert.deepEqual(await db.select({ id: messages.id }).from(messages).where(eq(messages.channelId, peerFace!.id)), [], "nothing was written");
});

// ── C14b ──

/**
 * An ordinary channel whose task already has a discussion, converted to joint,
 * then joined by a second server: the task is historical on that side.
 * `beforeConversion` adds to the discussion while the channel is still ordinary.
 */
async function seedConvertedHistoricalDiscussion(
  prefix: string,
  app: { app: { set: (key: string, value: unknown) => void }; baseUrl: string },
  beforeConversion?: (seeded: { hostServer: { id: string }; hostLocalChannel: { id: string }; conversationChannelId: string }) => Promise<void>,
) {
  const db = getDb();
  const hostOwner = await seedUser(`${prefix}-host-owner`);
  const peerOwner = await seedUser(`${prefix}-peer-owner`);
  const hostServer = await createFounderServer(`${prefix} host`, `${prefix}-host`, hostOwner.id);
  const peerServer = await createFounderServer(`${prefix} peer`, `${prefix}-peer`, peerOwner.id);
  const channel = await createChannel(hostServer.id, `${prefix}-room`, "convert me", "channel");
  await addHuman(channel.id, hostOwner.id);
  installRecordingOrchestrator(app.app);

  const { tasks: [historical] } = await taskService.createTasks(channel.id, "user", hostOwner.id, [{ title: "discussed before the conversion" }]);
  const hostToken = await tokenForHuman(hostOwner.email);
  const opened = await openConversation(app.baseUrl, hostToken, hostServer.id, historical!.id);
  const earlier = await createMessage(opened.conversationChannelId, "user", hostOwner.id, "said before the conversion");
  await beforeConversion?.({ hostServer, hostLocalChannel: channel, conversationChannelId: opened.conversationChannelId });

  const job = await startChannelToJointConversion({ serverId: hostServer.id, sourceChannelId: channel.id, createdByUserId: hostOwner.id, mode: "fenced" });
  assert.equal((await runChannelConversionJob(job.id)).status, "done");
  const sent = await inviteServerToJointChannel({
    localChannelId: channel.id,
    fromServerId: hostServer.id,
    invitedByUserId: hostOwner.id,
    targetServerSlug: peerServer.slug,
    invitedPeople: [peerOwner.email],
  });
  const peerProjection = await acceptJointChannelInvite({
    inviteId: sent.invites[0]!.id,
    targetServerId: peerServer.id,
    acceptedByUserId: peerOwner.id,
  });
  const canonicalConversationId = (await taskRow(historical!.id)).conversationChannelId!;
  assert.ok(canonicalConversationId);
  const [stored] = await db.select({ channelId: messages.channelId }).from(messages).where(eq(messages.id, earlier.id));
  assert.equal(stored!.channelId, canonicalConversationId, "the earlier reply moved to the canonical conversation");
  return { hostOwner, peerOwner, hostServer, peerServer, hostLocalChannel: channel, peerProjection, historical: historical!, earlier, canonicalConversationId, hostToken, peerToken: await tokenForHuman(peerOwner.email) };
}

async function openConversationRaw(baseUrl: string, token: string, serverId: string, taskId: string) {
  const res = await fetch(`${baseUrl}/api/tasks/${taskId}/conversation`, { method: "POST", headers: humanHeaders(token, serverId) });
  return { status: res.status, body: await res.json() as { conversationChannelId?: string; canonicalConversationChannelId?: string; created?: boolean; code?: string } };
}

async function readConversation(baseUrl: string, token: string, serverId: string, conversationChannelId: string) {
  const res = await fetch(`${baseUrl}/api/messages/channel/${conversationChannelId}?limit=10`, { headers: humanHeaders(token, serverId) });
  assert.equal(res.status, 200, await res.clone().text());
  return ((await res.json()) as { messages: Array<{ content: string }> }).messages.map((message) => message.content);
}

test("C14b participant side of a converted joint channel: a historical task's earlier discussion is readable, read-only", async ({ app }) => {
  const db = getDb();
  const f = await seedConvertedHistoricalDiscussion(`c14b-${randomUUID().slice(0, 8)}`, app);

  // The listing: historical, with the discussion's reply count.
  const listRes = await fetch(`${app.baseUrl}/api/tasks/channel/${f.peerProjection.id}`, { headers: humanHeaders(f.peerToken, f.peerServer.id) });
  assert.equal(listRes.status, 200, await listRes.clone().text());
  const listed = ((await listRes.json()) as { tasks: Array<{ id: string; readOnlyReason: string | null; conversationReplyCount: number }> }).tasks
    .find((task) => task.id === f.historical.id);
  assert.deepEqual([listed?.readOnlyReason, listed?.conversationReplyCount], ["historical_joint_task", 1]);

  // The join gave the participant its own local conversation; opening answers it and creates nothing.
  const peerFace = (await taskFaces(f.historical.id)).find((face) => face.parentChannelId === f.peerProjection.id);
  assert.ok(peerFace, "the join backfilled the participant's local conversation");
  const facesBefore = (await taskFaces(f.historical.id)).length;
  const opened = await openConversationRaw(app.baseUrl, f.peerToken, f.peerServer.id, f.historical.id);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assert.deepEqual(opened.body, {
    conversationChannelId: peerFace!.id,
    canonicalConversationChannelId: f.canonicalConversationId,
    created: false,
  });
  assert.equal((await taskFaces(f.historical.id)).length, facesBefore, "opening created nothing");

  // It reads the earlier discussion from the canonical conversation.
  assert.ok((await readConversation(app.baseUrl, f.peerToken, f.peerServer.id, peerFace!.id)).includes("said before the conversion"));

  // A send into it is refused and writes nothing.
  const send = await fetch(`${app.baseUrl}/api/messages`, {
    method: "POST",
    headers: humanHeaders(f.peerToken, f.peerServer.id),
    body: JSON.stringify({ channelId: peerFace!.id, content: "can I add to this?" }),
  });
  assert.equal(send.status, 403, await send.clone().text());
  assert.equal(((await send.json()) as { code?: string }).code, "joint_task_read_only");
  await settle();
  assert.deepEqual(await db.select({ id: messages.id }).from(messages).where(eq(messages.content, "can I add to this?")), [], "nothing was written");

  // So is a reaction on the earlier discussion, the person's and an agent's
  // (it would land on the host's stored message), and its removal.
  for (const method of ["POST", "DELETE"] as const) {
    const react = await fetch(`${app.baseUrl}/api/messages/${f.earlier.id}/reactions`, {
      method,
      headers: humanHeaders(f.peerToken, f.peerServer.id),
      body: JSON.stringify({ emoji: "👍" }),
    });
    assert.equal(react.status, 403, `${method}: ${await react.clone().text()}`);
    assert.equal(((await react.json()) as { code?: string }).code, "joint_task_read_only");
  }
  const peerAgent = await createAgent(f.peerServer.id, `c14b-peer-agent-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await addAgent(f.peerProjection.id, peerAgent.id);
  const { apiKey: reactKey } = await mintAgentCredential({
    agentId: peerAgent.id,
    scopes: ["read", "reactions"],
    name: `c14b-react-${randomUUID().slice(0, 6)}`,
    issuedVia: "computer", createdByUserId: null,
  });
  const agentReact = await agentPost(app.baseUrl, reactKey, `messages/${f.earlier.id}/reactions`, { emoji: "👍" });
  assert.equal(agentReact.status, 403, JSON.stringify(agentReact.body));
  assert.equal(agentReact.body.code, "joint_task_read_only");
  assert.deepEqual(await db.select().from(messageReactions).where(eq(messageReactions.messageId, f.earlier.id)), [], "no reaction was written");

  // The host side is unchanged: its own local conversation, writable.
  const hostOpened = await openConversationRaw(app.baseUrl, f.hostToken, f.hostServer.id, f.historical.id);
  assert.equal(hostOpened.status, 200, JSON.stringify(hostOpened.body));
  assert.equal(hostOpened.body.canonicalConversationChannelId, f.canonicalConversationId);
  assert.notEqual(hostOpened.body.conversationChannelId, peerFace!.id);
});

test("C14b a participant without a local conversation of a historical task gets one on open: the face only, read-only, no message copied", async ({ app }) => {
  const db = getDb();
  const f = await seedConvertedHistoricalDiscussion(`c14b-lazy-${randomUUID().slice(0, 8)}`, app);
  const [joint] = await db.select().from(jointChannels).where(eq(jointChannels.canonicalChannelId, f.canonicalConversationId));
  assert.ok(joint, "the conversion made the conversation joint");
  // A participant whose face the join did not make (data from before the backfill).
  const backfilled = (await taskFaces(f.historical.id)).find((face) => face.parentChannelId === f.peerProjection.id)!;
  await db.delete(jointChannelServers).where(and(eq(jointChannelServers.jointChannelId, joint!.id), eq(jointChannelServers.serverId, f.peerServer.id)));
  await db.delete(channels).where(eq(channels.id, backfilled.id));
  const messagesBefore = await db.select({ id: messages.id, channelId: messages.channelId }).from(messages)
    .where(eq(messages.channelId, f.canonicalConversationId));

  const opened = await openConversationRaw(app.baseUrl, f.peerToken, f.peerServer.id, f.historical.id);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assert.equal(opened.body.created, false, "the conversation existed; only this server's face is new");
  assert.equal(opened.body.canonicalConversationChannelId, f.canonicalConversationId);
  const face = (await taskFaces(f.historical.id)).find((row) => row.parentChannelId === f.peerProjection.id);
  assert.ok(face, "a local conversation under the participant's channel");
  assert.equal(opened.body.conversationChannelId, face!.id);
  assert.equal(face!.serverId, f.peerServer.id);
  assert.deepEqual(
    (await jointLocals(f.canonicalConversationId)).filter((local) => local.serverId === f.peerServer.id)
      .map((local) => [local.localChannelId, local.role, local.status]),
    [[face!.id, "participant", "active"]],
    "linked to the canonical conversation",
  );
  assert.equal((await taskRow(f.historical.id)).conversationChannelId, f.canonicalConversationId, "still the same canonical conversation");
  assert.deepEqual(await db.select({ id: messages.id }).from(messages).where(eq(messages.channelId, face!.id)), [], "no message was copied into the face");
  assert.deepEqual(
    await db.select({ id: messages.id, channelId: messages.channelId }).from(messages).where(eq(messages.channelId, f.canonicalConversationId)),
    messagesBefore,
  );
  assert.ok((await readConversation(app.baseUrl, f.peerToken, f.peerServer.id, face!.id)).includes("said before the conversion"));

  // Idempotent: a second open answers the same face.
  const again = await openConversationRaw(app.baseUrl, f.peerToken, f.peerServer.id, f.historical.id);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.conversationChannelId, face!.id);
  assert.equal((await taskFaces(f.historical.id)).filter((row) => row.parentChannelId === f.peerProjection.id).length, 1);
});

test("C14b an archived channel gets no new face of a historical task's conversation: an existing one still reads", async ({ app }) => {
  const db = getDb();
  const f = await seedConvertedHistoricalDiscussion(`c14b-arch-${randomUUID().slice(0, 8)}`, app);
  const backfilled = (await taskFaces(f.historical.id)).find((face) => face.parentChannelId === f.peerProjection.id)!;
  await db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, f.peerProjection.id));

  // The face the join made still opens.
  const existing = await openConversationRaw(app.baseUrl, f.peerToken, f.peerServer.id, f.historical.id);
  assert.equal(existing.status, 200, JSON.stringify(existing.body));
  assert.equal(existing.body.conversationChannelId, backfilled.id);

  // Without it, the archived channel makes none: still read-only, nothing created.
  const [joint] = await db.select().from(jointChannels).where(eq(jointChannels.canonicalChannelId, f.canonicalConversationId));
  await db.delete(jointChannelServers).where(and(eq(jointChannelServers.jointChannelId, joint!.id), eq(jointChannelServers.serverId, f.peerServer.id)));
  await db.delete(channels).where(eq(channels.id, backfilled.id));
  const refused = await openConversationRaw(app.baseUrl, f.peerToken, f.peerServer.id, f.historical.id);
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "joint_task_read_only");
  assert.equal((await taskFaces(f.historical.id)).find((face) => face.parentChannelId === f.peerProjection.id), undefined, "no face was made");
  assert.deepEqual((await jointLocals(f.canonicalConversationId)).filter((local) => local.serverId === f.peerServer.id), []);
});

const C14B_CARD_QUESTIONS = [
  { id: "window", kind: "single", text: "Which window?", options: [{ value: "tue", label: "Tue 10:00" }, { value: "wed", label: "Wed 15:00" }] },
];

async function actionPost(baseUrl: string, token: string, serverId: string, path: string, body: unknown) {
  const res = await fetch(`${baseUrl}/api/actions/${path}`, { method: "POST", headers: humanHeaders(token, serverId), body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : {}) as { code?: string; errorCode?: string; confirmationVersion?: number } };
}

/** What acting on a card writes: its row, its carrier message's card. */
async function cardSnapshot(messageId: string) {
  const [card] = await getDb().select({
    state: actionCards.state,
    freezeState: actionCards.freezeState,
    confirmationVersion: actionCards.confirmationVersion,
    result: actionCards.result,
    executedByUserId: actionCards.executedByUserId,
  }).from(actionCards).where(eq(actionCards.messageId, messageId));
  const [carrier] = await getDb().select({ actionMetadata: messages.actionMetadata }).from(messages).where(eq(messages.id, messageId));
  return { ...card!, metadata: carrier!.actionMetadata };
}

test("C14b a question card asked in a historical task's conversation before the conversion: a person of both servers can't answer, close, reconfirm or mark it through the participant (403 joint_task_read_only, nothing written); the host still answers it", async ({ app }) => {
  const db = getDb();
  const prefix = `c14b-card-${randomUUID().slice(0, 8)}`;
  // In both servers and in the host's channel: the host's own checks let them act on the
  // card, so only the participant face's read-only stops them there. (A person of the
  // participant server alone is refused by those checks already: ACTION_CARD_SOURCE_WORKSPACE_REQUIRED.)
  const both = await seedUser(`${prefix}-both`);
  let cardMessageId = "";
  const f = await seedConvertedHistoricalDiscussion(prefix, app, async ({ hostServer, hostLocalChannel, conversationChannelId }) => {
    await db.insert(serverMembers).values({ serverId: hostServer.id, userId: both.id, role: "member" });
    await addHuman(hostLocalChannel.id, both.id);
    const hostAgent = await createAgent(hostServer.id, `c14b-card-agent-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
    await addAgent(hostLocalChannel.id, hostAgent.id);
    const card = await prepareActionCard({
      serverId: hostServer.id,
      requesterAgentId: hostAgent.id,
      targetChannelId: conversationChannelId,
      action: { type: "question:ask", to: "anyone", ref: "c14b-card", reason: "Before the conversion.", questions: C14B_CARD_QUESTIONS } as Parameters<typeof prepareActionCard>[0]["action"],
      agentAuthored: true,
    });
    cardMessageId = card.messageId;
  });
  assert.ok(cardMessageId, "the card was asked before the conversion");
  const [stored] = await db.select({ channelId: messages.channelId }).from(messages).where(eq(messages.id, cardMessageId));
  assert.equal(stored!.channelId, f.canonicalConversationId, "the card moved to the canonical conversation with the discussion");
  const peerFace = (await taskFaces(f.historical.id)).find((face) => face.parentChannelId === f.peerProjection.id);
  assert.ok(peerFace, "the join backfilled the participant's local conversation");
  assert.equal(await isTaskConversationReadOnly(f.peerServer.id, peerFace!), true);

  // They are a member of the participant server too (the joint channel's member already, through
  // the host's channel: the add is a no-op then), and read the discussion through its face.
  await db.insert(serverMembers).values({ serverId: f.peerServer.id, userId: both.id, role: "member" });
  await addHuman(f.peerProjection.id, both.id);
  const bothToken = await tokenForHuman(both.email);
  assert.ok((await readConversation(app.baseUrl, bothToken, f.peerServer.id, peerFace!.id)).includes("said before the conversion"));

  // Through the participant face they act on none of the card. Every attempt runs before any
  // assertion, so a write one of them makes (as before the fix) fails the checks below.
  const before = await cardSnapshot(cardMessageId);
  const conversationBefore = await db.select({ id: messages.id }).from(messages).where(eq(messages.channelId, f.canonicalConversationId));
  const answer = { id: "answers", values: { window: { selected: ["tue"] } } };
  const attempts: Array<[string, unknown]> = [
    ["execute", { expectedState: "prepared", expectedConfirmationVersion: before.confirmationVersion, form: answer }],
    ["close", {}],
    ["reconfirm", {}],
    ["mark-executed", { result: { kind: "channel", id: randomUUID(), name: "nope" } }],
  ];
  const answers: Array<[string, number, string | undefined, string]> = [];
  for (const [action, body] of attempts) {
    const refused = await actionPost(app.baseUrl, bothToken, f.peerServer.id, `${cardMessageId}/${action}`, body);
    answers.push([action, refused.status, refused.body.code, refused.text]);
  }
  await settle();
  assert.deepEqual(await cardSnapshot(cardMessageId), before, "the card is as it was");
  assert.deepEqual(await db.select({ id: messages.id }).from(messages).where(eq(messages.channelId, f.canonicalConversationId)), conversationBefore, "no reply was posted");
  assert.deepEqual(await db.select({ id: messages.id }).from(messages).where(eq(messages.channelId, peerFace!.id)), [], "nothing was written on the participant's face");
  for (const [action, status, code, text] of answers) {
    assert.deepEqual([action, status, code], [action, 403, "joint_task_read_only"], text);
  }

  // The host side is unchanged: it confirms the card again if the conversion asked for that, then answers it.
  let confirmationVersion = before.confirmationVersion;
  if (before.freezeState === "reconfirm_required") {
    const reconfirmed = await actionPost(app.baseUrl, f.hostToken, f.hostServer.id, `${cardMessageId}/reconfirm`, {});
    assert.equal(reconfirmed.status, 200, reconfirmed.text);
    confirmationVersion = reconfirmed.body.confirmationVersion!;
  }
  const answered = await actionPost(app.baseUrl, f.hostToken, f.hostServer.id, `${cardMessageId}/execute`, { expectedState: "prepared", expectedConfirmationVersion: confirmationVersion, form: answer });
  assert.equal(answered.status, 200, answered.text);
  const after = await cardSnapshot(cardMessageId);
  assert.deepEqual([after.state, after.executedByUserId], ["executed", f.hostOwner.id]);
});

// ── Participant-side writes on a task the host made ──

/**
 * A joint channel made by hand (no conversion, so nothing is historical): a
 * host and a participant server, each with an agent; the participant also
 * has a second person to assign work to.
 */
async function participantJoint(slug: string) {
  const db = getDb();
  const prefix = `${slug}-${randomUUID().slice(0, 6)}`;
  const hostOwner = await seedUser(`${prefix}-ho`);
  const peerOwner = await seedUser(`${prefix}-po`);
  const peerMember = await seedUser(`${prefix}-pm`);
  const hostServer = await createServer("Joint Host", `${prefix}-host`, hostOwner.id);
  const peerServer = await createServer("Joint Peer", `${prefix}-peer`, peerOwner.id);
  const canonical = await createChannel(hostServer.id, `${prefix}-storage`, undefined, "channel");
  const hostProjection = await createChannel(hostServer.id, `${prefix}-room`, undefined, "joint");
  const peerProjection = await createChannel(peerServer.id, `${prefix}-peer-room`, undefined, "joint");
  const [joint] = await db.insert(jointChannels).values({ canonicalChannelId: canonical.id, createdByServerId: hostServer.id }).returning();
  await db.insert(jointChannelServers).values([
    { jointChannelId: joint!.id, serverId: hostServer.id, localChannelId: hostProjection.id, role: "host" },
    { jointChannelId: joint!.id, serverId: peerServer.id, localChannelId: peerProjection.id, role: "participant" },
  ]);
  await db.insert(serverMembers).values({ serverId: peerServer.id, userId: peerMember.id, role: "member" });
  await addHuman(hostProjection.id, hostOwner.id);
  await addHuman(peerProjection.id, peerOwner.id);
  await addHuman(peerProjection.id, peerMember.id);
  await fillJointMembersFromChannelHumans([joint!.id]);
  const hostAgent = await createAgent(hostServer.id, `${prefix}-host-agent`, { runtime: "claude" });
  const peerAgent = await createAgent(peerServer.id, `${prefix}-peer-agent`, { runtime: "claude" });
  await addAgent(hostProjection.id, hostAgent.id);
  await addAgent(peerProjection.id, peerAgent.id);
  return {
    peerMember, peerServer, canonical, hostProjection, peerProjection, hostAgent, peerAgent,
    hostKey: await agentKey(hostAgent.id), peerKey: await agentKey(peerAgent.id),
    hostBoard: `#${prefix}-room`, peerBoard: `#${prefix}-peer-room`,
  };
}

type ParticipantJoint = Awaited<ReturnType<typeof participantJoint>>;

/** A task the host's agent made through the host: v2 (its conversation still lazy). */
async function hostV2Task(baseUrl: string, fx: ParticipantJoint, title: string) {
  const source = await createMessage(fx.canonical.id, "agent", fx.hostAgent.id, title);
  const created = await agentPost(baseUrl, fx.hostKey, "tasks", { channel: fx.hostBoard, tasks: [{ title, source_message_id: source.id }] });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const [task] = await getDb().select().from(tasks).where(and(eq(tasks.channelId, fx.canonical.id), eq(tasks.title, title)));
  assert.equal(task!.conversationChannelId, null, "lazy");
  return task!;
}

/** The participant server's local face of a task's conversation. */
async function localFace(taskId: string, localChannelId: string) {
  const [row] = await getDb().select().from(channels).where(and(
    eq(channels.taskId, taskId),
    eq(channels.parentChannelId, localChannelId),
    eq(channels.type, "task"),
  ));
  return row ?? null;
}

for (const shape of ["v2 task (lazy conversation)", "pre-v2 task"] as const) {
  test(`joint, participant side assigns a ${shape} to its own person: notified on its local face, followed, and shown followed on its board`, async ({ app }) => {
    const fx = await participantJoint(shape === "pre-v2 task" ? "pv2a" : "v2a");
    installRecordingOrchestrator(app.app);
    const title = `for the peer member (${shape})`;
    const task = shape === "pre-v2 task"
      ? (await seedPreV2Task(fx.canonical.id, "agent", fx.hostAgent.id, title)).task
      : await hostV2Task(app.baseUrl, fx, title);
    assert.equal((await taskRow(task.id)).conversationChannelId, null, "no conversation before the assignment");

    const assign = await agentPost(app.baseUrl, fx.peerKey, "tasks/assign", { channel: fx.peerBoard, task_number: task.taskNumber, assignee: `@${fx.peerMember.name}` });
    assert.equal(assign.status, 200, JSON.stringify(assign.body));
    const peerFace = await waitFor("peer face", async () => localFace(task.id, fx.peerProjection.id));
    const line = await waitFor("assignment line", async () => {
      const conversationId = (await taskRow(task.id)).conversationChannelId;
      if (!conversationId) return null;
      const [row] = await getDb().select().from(messages).where(and(
        eq(messages.channelId, conversationId),
        eq(messages.systemSubtype, "task.assignment_receipt"),
      ));
      return row ?? null;
    });
    const facts = await waitFor("assignee notice", async () => {
      const rows = await getDb().select().from(inboxNotificationFacts).where(and(
        eq(inboxNotificationFacts.messageId, line.id),
        eq(inboxNotificationFacts.receiverId, fx.peerMember.id),
      ));
      return rows.length > 0 ? rows : null;
    });
    assert.deepEqual(facts.map((fact) => [fact.kind, fact.personalMention, fact.sourceChannelId]), [["task", true, peerFace.id]], "the fact is keyed by the participant's local copy");
    const [follow] = await getDb().select().from(threadFollows).where(and(
      eq(threadFollows.threadChannelId, peerFace.id),
      eq(threadFollows.followerType, "user"),
      eq(threadFollows.followerId, fx.peerMember.id),
    ));
    assert.equal(follow?.unfollowedAt, null);
    assert.equal(follow?.reason, "assigned");

    const headers = humanHeaders(await tokenForHuman(fx.peerMember.email), fx.peerServer.id);
    const followed = await fetch(`${app.baseUrl}/api/channels/threads/followed`, { headers });
    assert.equal(followed.status, 200);
    const row = ((await followed.json()) as { threads: any[] }).threads.find((thread) => thread.threadChannelId === peerFace.id);
    assert.equal(row?.kind, "task", "listed for the participant's person, keyed by its local conversation");
    assert.equal(row?.parentChannelId, fx.peerProjection.id);
    const board = await fetch(`${app.baseUrl}/api/tasks/channel/${fx.peerProjection.id}`, { headers });
    assert.equal(board.status, 200, await board.clone().text());
    const boardTask = ((await board.json()) as { tasks: any[] }).tasks.find((t) => t.id === task.id);
    assert.equal(boardTask?.conversationAnchored, true);
    assert.equal(boardTask?.conversationFollowed, true);
  });
}

test("joint, participant side changes a host task's status: the receipt's taskRef names the participant's channel, the line goes to the conversation", async ({ app }) => {
  const fx = await participantJoint("pst");
  installRecordingOrchestrator(app.app);
  const task = await hostV2Task(app.baseUrl, fx, "status from the participant");

  const status = await agentPost(app.baseUrl, fx.peerKey, "tasks/update-status", { channel: fx.peerBoard, task_number: task.taskNumber, status: "in_progress" });
  assert.equal(status.status, 200, JSON.stringify(status.body));
  assert.equal(status.body.taskRef, `${fx.peerBoard}:#${task.taskNumber}`);
  const conversationId = await waitFor("conversation", async () => (await taskRow(task.id)).conversationChannelId);
  await waitFor("status line in the conversation", async () => {
    const rows = await getDb().select().from(messages).where(eq(messages.channelId, conversationId));
    return rows.some((row) => row.systemSubtype === "task.lifecycle_thread");
  });
  assert.ok(await localFace(task.id, fx.peerProjection.id), "the participant's own local face exists");
  assert.equal((await taskRow(task.id)).status, "in_progress");
});
