import { fillJointMembersFromChannelHumans } from "../test/jointMemberFill";
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { getDb } from "../db/index";
import {
  actionCards,
  attachmentCommentRefs,
  attachmentObjects,
  attachments,
  channelConversionJobs,
  channels,
  channelAgents,
  channelHumans,
  inboxNotificationFacts,
  jointChannels,
  jointChannelServers,
  messageMentions,
  messages,
  serverMembers,
  taskEvents,
  tasks,
  threadFollows,
  users,
} from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { placeAgentOnMachine } from "../test/agentMachineFixture";
import { registerMachine } from "../services/machineService";
import { mintAgentCredential } from "../services/agentCredentialService";
import * as channelService from "../services/channelService";
import { createMessage } from "../services/messageService";
import * as taskService from "../services/taskService";
import { backfillJointTaskConversationProjectionsForLocalParent } from "../services/taskConversationService";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

test("Joint attachment comments use each viewer's local authority and persist in the shared canonical thread", async ({ app }) => {
  const db = getDb();
  const hostOwner = await seedUser("comment-host@test.invalid", "comment-host");
  const peerOwner = await seedUser("comment-peer@test.invalid", "comment-peer");
  const outsider = await seedUser("comment-outsider@test.invalid", "comment-outsider");
  const fixture = await createJointFixture({ slug: "comment-authority", channelName: "comment-authority", hostOwnerId: hostOwner.id, peerOwnerId: peerOwner.id });
  await db.insert(serverMembers).values({ serverId: fixture.peerServer.id, userId: outsider.id, role: "member" });
  const parent = await createMessage(fixture.canonical.id, "user", hostOwner.id, "Shared attachment host");
  const objectId = randomUUID(), attachmentId = randomUUID();
  await db.insert(attachmentObjects).values({ id: objectId, originServerId: fixture.hostServer.id, uploaderId: hostOwner.id, uploaderType: "user", storageKey: `comment/${objectId}`, mimeType: "text/plain", sizeBytes: 8, lifecycleState: "active" });
  await db.insert(attachments).values({ id: attachmentId, objectId, messageId: parent.id, channelId: fixture.hostProjection.id, uploaderId: hostOwner.id, uploaderType: "user", createdById: hostOwner.id, createdByType: "user", filename: "shared.txt" });
  const commentIds: string[] = [];
  for (const [owner, server] of [[hostOwner, fixture.hostServer], [peerOwner, fixture.peerServer]] as const) {
    const headers = authHeaders(await tokenForHuman(owner.email), server.id);
    const readable = await fetch(`${app.baseUrl}/api/attachments/${attachmentId}/comments`, { headers, signal: AbortSignal.timeout(10_000) });
    assert.equal(readable.status, 200);
    assert.equal((await readable.json()).viewer.canComment, true);
    const response = await fetch(`${app.baseUrl}/api/attachments/${attachmentId}/comments`, { method: "POST", headers, signal: AbortSignal.timeout(10_000), body: JSON.stringify({ content: `Comment from ${owner.name}` }) });
    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json() as { message: { id: string }; threadChannelId: string };
    commentIds.push(result.message.id);
  }
  const refs = await db.select().from(attachmentCommentRefs).where(eq(attachmentCommentRefs.attachmentId, attachmentId));
  assert.deepEqual(new Set(refs.map((ref) => ref.commentMessageId)), new Set(commentIds));
  const replies = await db.select().from(messages).where(eq(messages.id, commentIds[0]!));
  const second = await db.select().from(messages).where(eq(messages.id, commentIds[1]!));
  assert.equal(replies[0]!.channelId, second[0]!.channelId, "both callers persist in one canonical thread");
  const denied = await fetch(`${app.baseUrl}/api/attachments/${attachmentId}/comments`, { method: "POST", headers: authHeaders(await tokenForHuman(outsider.email), fixture.peerServer.id), signal: AbortSignal.timeout(10_000), body: JSON.stringify({ content: "Must not appear" }) });
  assert.equal(denied.status, 404);
  assert.equal((await db.select().from(attachmentCommentRefs).where(eq(attachmentCommentRefs.attachmentId, attachmentId))).length, 2);
});

test("a shared action-card history copy exposes its source authority and cannot execute or mark it in a participant workspace", async ({ app }) => {
  const hostOwner = await seedUser("card-history-host@test.invalid", "card-history-host");
  const peerOwner = await seedUser("card-history-peer@test.invalid", "card-history-peer");
  const fixture = await createJointFixture({ slug: "card-history", channelName: "card-history-room", hostOwnerId: hostOwner.id, peerOwnerId: peerOwner.id });
  const agent = await createAgent(fixture.hostServer.id, "history-card-agent", { runtime: "claude" });
  const action = { type: "agent:create" as const, name: "from-source-card" };
  const message = await createMessage(fixture.canonical.id, "agent", agent.id, "Shared action history");
  await getDb().update(messages).set({ actionMetadata: { kind: "action-card", state: "prepared", action } }).where(eq(messages.id, message.id));
  await getDb().insert(actionCards).values({ serverId: fixture.hostServer.id, messageId: message.id, requesterAgentId: agent.id, actionType: action.type, payload: action });
  const peerHeaders = authHeaders(await tokenForHuman(peerOwner.email), fixture.peerServer.id);
  const hostHeaders = authHeaders(await tokenForHuman(hostOwner.email), fixture.hostServer.id);
  const read = await fetch(`${app.baseUrl}/api/messages/channel/${fixture.peerProjection.id}`, { headers: peerHeaders, signal: AbortSignal.timeout(10_000) });
  assert.equal(read.status, 200);
  const history = await read.json() as { messages: Array<{ id: string; actionMetadata: { sourceServerId: string } }> };
  assert.equal(history.messages.find((row) => row.id === message.id)?.actionMetadata.sourceServerId, fixture.hostServer.id);
  for (const endpoint of ["execute", "mark-executed", "reconfirm"]) {
    const response = await fetch(`${app.baseUrl}/api/actions/${message.id}/${endpoint}`, { signal: AbortSignal.timeout(10_000), method: "POST", headers: peerHeaders, body: JSON.stringify({ expectedState: "prepared", result: { kind: "agent", id: fixture.peerProjection.id, name: "fake" } }) });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).errorCode, "ACTION_CARD_SOURCE_WORKSPACE_REQUIRED");
  }
  const [untouched] = await getDb().select().from(actionCards).where(eq(actionCards.messageId, message.id));
  assert.equal(untouched.state, "prepared");
  assert.equal((await getDb().select().from(channels).where(eq(channels.name, "from-source-card"))).length, 0);
  const created = await createAgent(fixture.hostServer.id, action.name, { runtime: "claude", creatorType: "user", creatorId: hostOwner.id });
  const marked = await fetch(`${app.baseUrl}/api/actions/${message.id}/mark-executed`, { signal: AbortSignal.timeout(10_000), method: "POST", headers: hostHeaders, body: JSON.stringify({ result: { kind: "agent", id: created.id, name: created.name } }) });
  assert.equal(marked.status, 200, await marked.clone().text());
  assert.equal(created.serverId, fixture.hostServer.id);
  const [executed] = await getDb().select().from(actionCards).where(eq(actionCards.messageId, message.id));
  assert.equal(executed.state, "executed");

  // This path must stay on the card transaction; a global PGlite read here
  // waits for that same transaction and never returns to commit it.
  const createAction = { type: "channel:create" as const, name: "source-card-channel", initialHumans: [hostOwner.id], initialAgents: [agent.id] };
  const createCard = await createMessage(fixture.canonical.id, "agent", agent.id, "Create a source-owned channel");
  await getDb().update(messages).set({ actionMetadata: { kind: "action-card", state: "prepared", action: createAction } }).where(eq(messages.id, createCard.id));
  await getDb().insert(actionCards).values({ serverId: fixture.hostServer.id, messageId: createCard.id, requesterAgentId: agent.id, actionType: createAction.type, payload: createAction });
  const createdChannelResponse = await fetch(`${app.baseUrl}/api/actions/${createCard.id}/execute`, {
    method: "POST", headers: hostHeaders, signal: AbortSignal.timeout(10_000), body: JSON.stringify({ expectedState: "prepared" }),
  });
  assert.equal(createdChannelResponse.status, 200, await createdChannelResponse.clone().text());
  const [createdChannel] = await getDb().select().from(channels).where(and(eq(channels.serverId, fixture.hostServer.id), eq(channels.name, createAction.name)));
  assert.ok(createdChannel);
  const [creatorMembership] = await getDb().select().from(channelHumans).where(and(eq(channelHumans.channelId, createdChannel.id), eq(channelHumans.userId, hostOwner.id)));
  assert.equal(creatorMembership.role, "admin");
  const [agentMembership] = await getDb().select().from(channelAgents).where(and(eq(channelAgents.channelId, createdChannel.id), eq(channelAgents.agentId, agent.id)));
  assert.equal(agentMembership.role, "member");
});

test("an agent-prepared Joint action card persists canonically, is visible from every projection, and executes only on its target server", async ({ app }) => {
  const db = getDb();
  const hostOwner = await seedUser("joint-card-host@test.invalid", "joint-card-host");
  const peerOwner = await seedUser("joint-card-peer@test.invalid", "joint-card-peer");
  const dual = await seedUser("joint-card-dual@test.invalid", "joint-card-dual");
  const fixture = await createJointFixture({ slug: "joint-card", channelName: "joint-card-room", hostOwnerId: hostOwner.id, peerOwnerId: peerOwner.id });
  await db.insert(serverMembers).values([
    { serverId: fixture.hostServer.id, userId: dual.id, role: "member" },
    { serverId: fixture.peerServer.id, userId: dual.id, role: "member" },
  ]);
  await channelService.addHuman(fixture.hostProjection.id, dual.id);
  await channelService.addHuman(fixture.peerProjection.id, dual.id);
  const peerAgent = await createAgent(fixture.peerServer.id, "joint-card-peer-agent", { runtime: "claude" });
  await channelService.addAgent(fixture.peerProjection.id, peerAgent.id);
  const { apiKey } = await mintAgentCredential({ agentId: peerAgent.id, scopes: ["tasks"], name: "joint-card-prepare", issuedVia: "human", createdByUserId: peerOwner.id });
  installRecordingOrchestrator(app.app);
  const realtimeEvents = installFakeIo(app.app);

  const action = { type: "channel:create" as const, name: "joint-card-created" };
  const prepared = await fetch(`${app.baseUrl}/internal/agent-api/prepare-action`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ target: `#${fixture.peerProjection.name}`, action }),
  });
  assert.equal(prepared.status, 201, await prepared.clone().text());
  const { messageId } = await prepared.json() as { messageId: string };

  // One durable carrier in canonical storage, owned by the preparer's server.
  const [carrier] = await db.select().from(messages).where(eq(messages.id, messageId));
  assert.equal(carrier.channelId, fixture.canonical.id, "joint carrier must persist in canonical storage");
  const [card] = await db.select().from(actionCards).where(eq(actionCards.messageId, messageId));
  assert.equal(card.serverId, fixture.peerServer.id);
  assertMessageNewProjectedToLocalRooms(realtimeEvents, messageId, [fixture.hostProjection, fixture.peerProjection], "prepared joint card");

  for (const [user, server, local] of [[hostOwner, fixture.hostServer, fixture.hostProjection], [peerOwner, fixture.peerServer, fixture.peerProjection]] as const) {
    const read = await fetch(`${app.baseUrl}/api/messages/channel/${local.id}`, { headers: authHeaders(await tokenForHuman(user.email), server.id), signal: AbortSignal.timeout(10_000) });
    assert.equal(read.status, 200);
    const history = await read.json() as { messages: Array<{ id: string; actionMetadata?: { sourceServerId?: string; targetServerName?: string } }> };
    const row = history.messages.find((candidate) => candidate.id === messageId);
    assert.ok(row, `card must be visible from ${server.name}`);
    assert.equal(row.actionMetadata?.sourceServerId, fixture.peerServer.id);
    assert.equal(row.actionMetadata?.targetServerName, fixture.peerServer.name);
  }

  // A confirmer who is not a member of the target server is refused, naming it.
  const refused = await fetch(`${app.baseUrl}/api/actions/${messageId}/execute`, {
    method: "POST", headers: authHeaders(await tokenForHuman(hostOwner.email), fixture.hostServer.id), signal: AbortSignal.timeout(10_000), body: JSON.stringify({ expectedState: "prepared" }),
  });
  assert.equal(refused.status, 403);
  const refusedBody = await refused.json() as { errorCode: string; error: string };
  assert.equal(refusedBody.errorCode, "ACTION_CARD_SOURCE_WORKSPACE_REQUIRED");
  assert.match(refusedBody.error, new RegExp(fixture.peerServer.name));
  assert.equal((await db.select().from(channels).where(eq(channels.name, action.name))).length, 0);

  // A confirmer eligible on the target server executes there, even when they
  // view the carrier through the host projection.
  const executed = await fetch(`${app.baseUrl}/api/actions/${messageId}/execute`, {
    method: "POST", headers: authHeaders(await tokenForHuman(dual.email), fixture.hostServer.id), signal: AbortSignal.timeout(10_000), body: JSON.stringify({ expectedState: "prepared" }),
  });
  assert.equal(executed.status, 200, await executed.clone().text());
  const created = await db.select().from(channels).where(eq(channels.name, action.name));
  assert.equal(created.length, 1);
  assert.equal(created[0]!.serverId, fixture.peerServer.id, "action executes on the card's target server, not the viewer's");
  const [done] = await db.select().from(actionCards).where(eq(actionCards.messageId, messageId));
  assert.equal(done.state, "executed");
  assert.equal(done.executedByUserId, dual.id);
});

type EmittedEvent = { rooms: string[]; event: string; payload: unknown };

type FakeAudience = {
  to(room: string): FakeAudience;
  in(room: string): FakeAudience;
  emit(event: string, payload: unknown): void;
  socketsJoin(room: string): void;
};

function installFakeIo(app: { set: (key: string, value: unknown) => void }): EmittedEvent[] {
  const events: EmittedEvent[] = [];
  const makeAudience = (rooms: string[]): FakeAudience => ({
    to(room: string) {
      return makeAudience([...rooms, room]);
    },
    in(room: string) {
      return makeAudience([...rooms, room]);
    },
    emit(event: string, payload: unknown) {
      events.push({ rooms, event, payload });
    },
    socketsJoin() {},
  });
  app.set("io", { to: (room: string) => makeAudience([room]), in: (room: string) => makeAudience([room]) });
  return events;
}

type Delivery = { agentId: string; payload: Record<string, unknown> };

function installRecordingOrchestrator(app: { set: (key: string, value: unknown) => void }): Delivery[] {
  const deliveries: Delivery[] = [];
  // Exactly the orchestrator surface these flows use (no catch-all: a method
  // the code starts calling must be added here, not silently answered).
  const deliverMessage = async (agentId: string, payload: Record<string, unknown>) => {
    deliveries.push({ agentId, payload });
  };
  const stub = {
    deliverMessage,
    deliverMessagesOnChannel: (_channelId: string, batch: ReadonlyArray<{ agentId: string; message: Record<string, unknown> }>) =>
      batch.map(({ agentId, message }) => deliverMessage(agentId, message)),
    loadDeliveryGates: async () => null,
    recordAgentRaftAction: async () => {},
  };
  app.set("agentOrchestrator", stub);
  return deliveries;
}

async function waitFor(check: () => Promise<void> | void, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      await check();
      return;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw lastError;
}

async function seedUser(email: string, name: string) {
  const db = getDb();
  const [user] = await db.insert(users).values({
    email,
    name,
    displayName: name,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user;
}



function authHeaders(token: string, serverId: string) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "X-Server-Id": serverId,
  };
}

async function createJointFixture(opts: {
  slug: string;
  channelName: string;
  hostOwnerId: string;
  peerOwnerId: string;
}) {
  const db = getDb();
  const hostServer = await createServer("Joint Host", `${opts.slug}-host`, opts.hostOwnerId);
  const peerServer = await createServer("Joint Peer", `${opts.slug}-peer`, opts.peerOwnerId);
  const canonical = await channelService.createChannel(hostServer.id, `${opts.channelName}-storage`, undefined, "channel");
  const hostProjection = await channelService.createChannel(hostServer.id, opts.channelName, undefined, "joint");
  const peerProjection = await channelService.createChannel(peerServer.id, opts.channelName, undefined, "joint");
  await channelService.addHuman(hostProjection.id, opts.hostOwnerId);
  await channelService.addHuman(peerProjection.id, opts.peerOwnerId);

  const [joint] = await db.insert(jointChannels).values({
    canonicalChannelId: canonical.id,
    createdByServerId: hostServer.id,
    createdByUserId: opts.hostOwnerId,
  }).returning();
  await db.insert(jointChannelServers).values([
    {
      jointChannelId: joint.id,
      serverId: hostServer.id,
      localChannelId: hostProjection.id,
      role: "host",
      joinedByUserId: opts.hostOwnerId,
    },
    {
      jointChannelId: joint.id,
      serverId: peerServer.id,
      localChannelId: peerProjection.id,
      role: "participant",
      joinedByUserId: opts.peerOwnerId,
    },
  ]);
  await fillJointMembersFromChannelHumans();
  return { hostServer, peerServer, canonical, hostProjection, peerProjection, joint };
}

async function findSystemMessages(contentFragment: string) {
  const db = getDb();
  const rows = await db.select().from(messages).where(eq(messages.messageType, "system"));
  return rows.filter((row) => row.content.includes(contentFragment));
}

function assertMessageNewProjectedToLocalRooms(
  events: EmittedEvent[],
  messageId: string,
  localChannels: readonly { id: string }[],
  label: string,
) {
  const hits = events.filter((event) => (
    event.event === "message:new"
    && (event.payload as { id?: string }).id === messageId
  ));
  for (const local of localChannels) {
    const roomHits = hits.filter((event) => event.rooms.includes(`channel:${local.id}`));
    assert.equal(roomHits.length, 1, `${label} projects exactly once to local room channel:${local.id}`);
    assert.equal((roomHits[0]!.payload as { channelId?: string }).channelId, local.id);
  }
}

test("GET /api/tasks/server hides membership-gated joint tasks from non-members", async ({ app }) => {
    const db = getDb();
    const hostOwner = await seedUser("joint-snap-host@slock.test", "joint-snap-host");
    const hostOutsider = await seedUser("joint-snap-outsider@slock.test", "joint-snap-outsider");
    const peerOwner = await seedUser("joint-snap-peer@slock.test", "joint-snap-peer");
    const fixture = await createJointFixture({
      slug: "joint-snapshot",
      channelName: "joint-snapshot-room",
      hostOwnerId: hostOwner.id,
      peerOwnerId: peerOwner.id,
    });
    await db.insert(serverMembers).values({
      serverId: fixture.hostServer.id,
      userId: hostOutsider.id,
      role: "member",
    }).onConflictDoNothing();

    const { tasks: [jointTask] } = await taskService.createTasks(fixture.canonical.id, "user", hostOwner.id, [{ title: "membership gated joint task" }]);
    const publicChannel = await channelService.createChannel(fixture.hostServer.id, "joint-snapshot-public");
    const { tasks: [publicTask] } = await taskService.createTasks(publicChannel.id, "user", hostOwner.id, [{ title: "public server task" }]);

    const assertSnapshot = async (email: string, serverId: string) => {
    const token = await tokenForHuman(email);
      const res = await fetch(`${app.baseUrl}/api/tasks/server`, { headers: authHeaders(token, serverId) });
      assert.equal(res.status, 200, `expected server snapshot 200, got ${res.status}`);
      return (await res.json()) as { tasks: Array<{ id: string; channelId: string }> };
    };

    // Host projection member sees the joint task projected to the host local id.
    const hostSnapshot = await assertSnapshot(hostOwner.email, fixture.hostServer.id);
    const hostJointRow = hostSnapshot.tasks.find((task) => task.id === jointTask.id);
    assert.ok(hostJointRow, "host member should see the joint task");
    assert.equal(hostJointRow.channelId, fixture.hostProjection.id);

    // The raw canonical storage id is never an HTTP authority surface, even in
    // this fixture where it happens to share the host server id.
  const hostToken = await tokenForHuman(hostOwner.email);
    const rawCanonicalRes = await fetch(`${app.baseUrl}/api/tasks/channel/${fixture.canonical.id}`, {
      headers: authHeaders(hostToken, fixture.hostServer.id),
    });
    assert.equal(rawCanonicalRes.status, 404, "canonical storage id must not bypass local joint membership");

    // Peer projection member sees the same canonical task projected to the peer local id.
    const peerSnapshot = await assertSnapshot(peerOwner.email, fixture.peerServer.id);
    const peerJointRow = peerSnapshot.tasks.find((task) => task.id === jointTask.id);
    assert.ok(peerJointRow, "peer member should see the joint task");
    assert.equal(peerJointRow.channelId, fixture.peerProjection.id);

    // A server member outside the joint projection must NOT see the joint task,
    // while still seeing ordinary public-channel tasks.
    const outsiderSnapshot = await assertSnapshot(hostOutsider.email, fixture.hostServer.id);
    assert.equal(
      outsiderSnapshot.tasks.some((task) => task.id === jointTask.id),
      false,
      "non-member must not see membership-gated joint tasks in the server snapshot",
    );
    assert.ok(outsiderSnapshot.tasks.some((task) => task.id === publicTask.id), "public task stays visible server-wide");

  const outsiderToken = await tokenForHuman(hostOutsider.email);
    const outsiderClaim = await fetch(`${app.baseUrl}/api/tasks/${jointTask.id}/claim`, {
      method: "PATCH",
      headers: authHeaders(outsiderToken, fixture.hostServer.id),
    });
    assert.equal(outsiderClaim.status, 404, "server membership alone must not authorize a joint task mutation");

    // Assignment eligibility is the union of active projections: the host
    // member may assign the canonical task to a user present only on the peer
    // projection, while the request itself remains authorized by the host row.
    const assignPeer = await fetch(`${app.baseUrl}/api/tasks/${jointTask.id}/assignee`, {
      method: "PATCH",
      headers: authHeaders(hostToken, fixture.hostServer.id),
      body: JSON.stringify({
        assignee: { type: "user", id: peerOwner.id },
        expectedRevision: jointTask.revision,
      }),
    });
    assert.equal(assignPeer.status, 200, `peer-only joint assignee should be eligible, got ${assignPeer.status}`);

    // Closing a joint withdraws every request-time projection, but its
    // canonical row still exists for storage/history. It must never fall back
    // to looking like an ordinary host-server channel.
    await db.update(jointChannels).set({ status: "closed" }).where(eq(jointChannels.id, fixture.joint.id));
    const closedLocalRes = await fetch(`${app.baseUrl}/api/tasks/channel/${fixture.hostProjection.id}`, {
      headers: authHeaders(hostToken, fixture.hostServer.id),
    });
    assert.equal(closedLocalRes.status, 404, "closed joint projection must stop authorizing task reads");
    const closedCanonicalRes = await fetch(`${app.baseUrl}/api/tasks/channel/${fixture.canonical.id}`, {
      headers: authHeaders(hostToken, fixture.hostServer.id),
    });
    assert.equal(closedCanonicalRes.status, 404, "closed joint storage must remain non-authoritative");
    const closedSnapshot = await assertSnapshot(hostOwner.email, fixture.hostServer.id);
    assert.equal(closedSnapshot.tasks.some((task) => task.id === jointTask.id), false);
    assert.ok(closedSnapshot.tasks.some((task) => task.id === publicTask.id));
});

test("one logical user in both joint servers has one canonical assignee and two local authorization surfaces", async ({ app }) => {
    const db = getDb();
    const user = await seedUser("joint-dual-server-user@slock.test", "joint-dual-server-user");
    const fixture = await createJointFixture({
      slug: "joint-dual-server-user",
      channelName: "joint-dual-server-room",
      hostOwnerId: user.id,
      peerOwnerId: user.id,
    });
    const realtimeEvents = installFakeIo(app.app);
    installRecordingOrchestrator(app.app);

  const token = await tokenForHuman(user.email);
    const hostHeaders = authHeaders(token, fixture.hostServer.id);
    const peerHeaders = authHeaders(token, fixture.peerServer.id);

    const createRes = await fetch(`${app.baseUrl}/api/tasks/channel/${fixture.hostProjection.id}`, {
      method: "POST",
      headers: hostHeaders,
      body: JSON.stringify({ tasks: [{ title: "one person, two server memberships" }] }),
    });
    assert.equal(createRes.status, 200, `expected host-surface create 200, got ${createRes.status}`);
    const createBody = await createRes.json() as {
      tasks: Array<{ id: string; messageId: string; channelId: string; taskNumber: number; revision: number }>;
    };
    assert.equal(createBody.tasks.length, 1);
    const created = createBody.tasks[0]!;
    assert.equal(created.channelId, fixture.hostProjection.id);

    const [stored] = await db.select().from(tasks).where(eq(tasks.id, created.id));
    assert.ok(stored, "one canonical task row should exist");
    assert.equal(stored.channelId, fixture.canonical.id);
    assert.equal(stored.createdById, user.id);
    assert.equal(stored.claimedById, null);

    // Task v2: a person's create without a source posts their own message
    // first (the task's source); creating the task itself posts nothing.
    assert.ok(stored.sourceMessageId, "the web create posted its source message");
    await waitFor(async () => {
      const messageId = stored.sourceMessageId!;
      const facts = await db.select().from(inboxNotificationFacts).where(eq(
        inboxNotificationFacts.messageId,
        messageId,
      ));
      // The source is the person's own ordinary send: as any joint send, it
      // records one fact per local projection the sender is on, each born-read.
      const personalFacts = facts.filter((fact) => fact.receiverType === "user" && fact.receiverId === user.id);
      assert.deepEqual(
        personalFacts.map((fact) => fact.sourceChannelId).sort(),
        [fixture.hostProjection.id, fixture.peerProjection.id].sort(),
        "an ordinary joint send is keyed per local projection",
      );
      assert.ok(personalFacts.every((fact) => fact.unreadEligible === false), "the sender's own send is born-read on every surface");
      for (const localChannelId of [fixture.hostProjection.id, fixture.peerProjection.id]) {
        assert.ok(
          realtimeEvents.some((event) =>
            event.event === "message:new"
            && event.rooms.includes(`channel:${localChannelId}`)
            && (event.payload as { id?: string }).id === messageId),
          `realtime is connection/surface fanout, so local room ${localChannelId} must receive ${messageId}`,
        );
      }
    });

    // Assignment is requested through the host-local surface, but the logical
    // assignee is the global user exactly once even though that user is present
    // in both active local projections.
    const assignRes = await fetch(`${app.baseUrl}/api/tasks/${created.id}/assignee`, {
      method: "PATCH",
      headers: hostHeaders,
      body: JSON.stringify({ assignee: { type: "user", id: user.id }, expectedRevision: stored.revision }),
    });
    assert.equal(assignRes.status, 200, `expected cross-projection eligible assignment 200, got ${assignRes.status}`);
    const assignedBody = await assignRes.json() as {
      task: { id: string; channelId: string; claimedByType: string | null; claimedById: string | null; status: string; revision: number };
    };
    assert.equal(assignedBody.task.channelId, fixture.hostProjection.id);
    assert.equal(assignedBody.task.claimedByType, "user");
    assert.equal(assignedBody.task.claimedById, user.id);
    assert.equal(assignedBody.task.status, "todo");

    // The same logical assignee may start the same canonical task through the
    // other server's local projection; this must advance one revision rather
    // than minting a second owner or task.
    const claimRes = await fetch(`${app.baseUrl}/api/tasks/${created.id}/claim`, {
      method: "PATCH",
      headers: peerHeaders,
    });
    assert.equal(claimRes.status, 200, `expected peer-surface claim 200, got ${claimRes.status}`);
    const claimBody = await claimRes.json() as {
      task: { id: string; channelId: string; claimedById: string | null; status: string; revision: number };
    };
    assert.equal(claimBody.task.id, created.id);
    assert.equal(claimBody.task.channelId, fixture.peerProjection.id);
    assert.equal(claimBody.task.claimedById, user.id);
    assert.equal(claimBody.task.status, "in_progress");
    assert.equal(claimBody.task.revision, assignedBody.task.revision + 1);

    for (const [surfaceId, headers] of [
      [fixture.hostProjection.id, hostHeaders],
      [fixture.peerProjection.id, peerHeaders],
    ] as const) {
      const listRes = await fetch(`${app.baseUrl}/api/tasks/channel/${surfaceId}`, { headers });
      assert.equal(listRes.status, 200, `expected task list 200 for local surface ${surfaceId}`);
      const listBody = await listRes.json() as { tasks: Array<{ id: string; channelId: string; claimedById: string | null }> };
      assert.deepEqual(listBody.tasks.map((task) => task.id), [created.id]);
      assert.equal(listBody.tasks[0]!.channelId, surfaceId);
      assert.equal(listBody.tasks[0]!.claimedById, user.id);

      const numberRes = await fetch(
        `${app.baseUrl}/api/tasks/channel/${surfaceId}/number/${created.taskNumber}`,
        { headers },
      );
      assert.equal(numberRes.status, 200, `expected task-number resolution 200 for local surface ${surfaceId}`);
      const numberBody = await numberRes.json() as { task: { id: string; channelId: string; revision: number } };
      assert.equal(numberBody.task.id, created.id);
      assert.equal(numberBody.task.channelId, surfaceId);
      assert.equal(numberBody.task.revision, claimBody.task.revision);
    }

    // Task v2: the task's own lines (the assignment, the start) live in its
    // conversation. One global user present on both projections gets one
    // receipt per canonical line, and as their causal actor it is born-read.
    await waitFor(async () => {
      const [withConversation] = await db.select().from(tasks).where(eq(tasks.id, created.id));
      assert.ok(withConversation?.conversationChannelId, "the assignment created the task's conversation");
      const lines = await db.select().from(messages).where(and(
        eq(messages.channelId, withConversation.conversationChannelId),
        eq(messages.messageType, "system"),
      ));
      assert.ok(lines.length > 0, "the assignment and the start are announced in the conversation");
      for (const line of lines) {
        const facts = await db.select().from(inboxNotificationFacts).where(and(
          eq(inboxNotificationFacts.messageId, line.id),
          eq(inboxNotificationFacts.receiverType, "user"),
          eq(inboxNotificationFacts.receiverId, user.id),
        ));
        assert.equal(facts.length, 1, "one global user present on both projections must get one receipt per canonical line");
        assert.equal(facts[0]!.unreadEligible, false, "the causal actor's one receipt remains born-read");
      }
    });

    const canonicalRows = await db.select().from(tasks).where(eq(tasks.id, created.id));
    assert.equal(canonicalRows.length, 1, "dual membership must not duplicate the canonical task");
    const events = await db.select().from(taskEvents).where(eq(taskEvents.taskId, created.id));
    assert.equal(events.filter((event) => event.eventType === "assignee_changed").length, 2);
    assert.ok(
      events.filter((event) => event.eventType === "assignee_changed").every((event) => event.actorId === user.id),
      "assignment/start events keep one logical user id across both server-local requests",
    );
});

// ---------------------------------------------------------------------------
// task #40 — disconnecting a projection must settle assignees it made
// unreachable. Before this, disconnectJointChannel touched only the projection
// row and the local channel, so a card on the REMAINING side kept reading
// "assigned to X" after X lost every projection that could reach it.
// ---------------------------------------------------------------------------

test("disconnect clears an assignee no active projection can still reach, and says the system did it", async ({ app }) => {
    const hostOwner = await seedUser("jd-clear-host@slock.test", "jd-clear-host");
    const peerOwner = await seedUser("jd-clear-peer@slock.test", "jd-clear-peer");
    const fixture = await createJointFixture({
      slug: "jd-clear",
      channelName: "jd-clear-room",
      hostOwnerId: hostOwner.id,
      peerOwnerId: peerOwner.id,
    });
    const db = getDb();

    const { tasks: [task] } = await taskService.createTasks(fixture.canonical.id, "user", hostOwner.id, [
      { title: "assigned to someone only the peer projection can reach" },
    ]);
    await taskService.assignTask(task.id, { type: "user", id: peerOwner.id }, "user", hostOwner.id);

    const [beforeRow] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    assert.equal(beforeRow.claimedById, peerOwner.id, "precondition: the peer owner holds the card");

    await channelService.disconnectJointChannel(fixture.peerProjection.id, peerOwner.id);

    const [afterRow] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    assert.equal(afterRow.claimedById, null, "assignee must be cleared once nothing can reach them");
    assert.equal(afterRow.claimedByType, null);
    assert.equal(afterRow.claimedAt, null);
    assert.ok(afterRow.revision > beforeRow.revision, "clearing the assignee must bump the CAS revision");

    const events = await db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id));
    const disconnectEvent = events
      .filter((event) => event.eventType === "assignee_changed")
      .find((event) => (event.payload as { reason?: string }).reason === channelService.TASK_UNASSIGN_REASON_JOINT_DISCONNECTED);
    assert.ok(disconnectEvent, "the clear must leave an assignee_changed event carrying its reason");
    const payload = disconnectEvent.payload as Record<string, unknown>;
    assert.equal(payload.assigneeId, null);
    assert.equal(payload.previousAssigneeId, peerOwner.id, "history must still answer who held it");
    assert.equal(payload.previousAssigneeType, "user");
    assert.equal(disconnectEvent.actorId, peerOwner.id, "the disconnecting user is the actor");
    assert.equal(disconnectEvent.actorType, "user");
});

// #wg-rbac:#115: a disconnect took the server's thread copies with it but left
// its task-conversation copies active, so RisingWave (projection mapping on
// status = 'active') kept mapping them to the canonical conversation. They go
// the same way now (a status update, as for threads), and a rejoin reuses the row.
test("disconnect marks the server's task-conversation faces disconnected; a rejoin reactivates the row", async ({ app }) => {
  const hostOwner = await seedUser("jd-taskface-host@slock.test", "jd-taskface-host");
  const peerOwner = await seedUser("jd-taskface-peer@slock.test", "jd-taskface-peer");
  const fixture = await createJointFixture({ slug: "jd-taskface", channelName: "jd-taskface-room", hostOwnerId: hostOwner.id, peerOwnerId: peerOwner.id });
  const db = getDb();
  const headers = authHeaders(await tokenForHuman(hostOwner.email), fixture.hostServer.id);
  const source = await createMessage(fixture.canonical.id, "user", hostOwner.id, "a task with a conversation");
  const createRes = await fetch(`${app.baseUrl}/api/tasks/channel/${fixture.hostProjection.id}`, {
    method: "POST", headers, body: JSON.stringify({ tasks: [{ title: "task face", sourceMessageId: source.id }] }),
  });
  assert.equal(createRes.status, 200, await createRes.clone().text());
  const taskId = (await createRes.json() as { tasks: Array<{ id: string }> }).tasks[0]!.id;
  const open = await fetch(`${app.baseUrl}/api/tasks/${taskId}/conversation`, { method: "POST", headers });
  assert.equal(open.status, 200, await open.clone().text());
  const { canonicalConversationChannelId } = await open.json() as { canonicalConversationChannelId: string };
  const [jointConversation] = await db.select().from(jointChannels).where(eq(jointChannels.canonicalChannelId, canonicalConversationChannelId));
  const faceOf = async (serverId: string) => (await db.select().from(jointChannelServers)
    .where(and(eq(jointChannelServers.jointChannelId, jointConversation!.id), eq(jointChannelServers.serverId, serverId))))[0]!;
  const peerFaceBefore = await faceOf(fixture.peerServer.id);
  assert.equal(peerFaceBefore.status, "active");

  await channelService.disconnectJointChannel(fixture.peerProjection.id, peerOwner.id);

  const peerFace = await faceOf(fixture.peerServer.id);
  assert.deepEqual({ status: peerFace.status, by: peerFace.disconnectedByUserId, at: peerFace.disconnectedAt instanceof Date },
    { status: "disconnected", by: peerOwner.id, at: true }, "the task face went with the channel, as a status update");
  const [peerLocal] = await db.select({ deletedAt: channels.deletedAt }).from(channels).where(eq(channels.id, peerFaceBefore.localChannelId));
  assert.ok(peerLocal?.deletedAt, "its local conversation is soft-deleted, like a thread copy");
  assert.equal((await faceOf(fixture.hostServer.id)).status, "active", "the host's face stays");

  // Rejoin: the parent projection is active again and the backfill runs. The
  // row (one per joint + server) is reused, not left disconnected beside an orphan.
  await db.update(jointChannelServers).set({ status: "active", disconnectedAt: null, disconnectedByUserId: null })
    .where(and(eq(jointChannelServers.jointChannelId, fixture.joint.id), eq(jointChannelServers.serverId, fixture.peerServer.id)));
  await db.update(channels).set({ deletedAt: null }).where(eq(channels.id, fixture.peerProjection.id));
  await backfillJointTaskConversationProjectionsForLocalParent(db, {
    canonicalParentChannelId: fixture.canonical.id,
    localParentProjection: { serverId: fixture.peerServer.id, localChannelId: fixture.peerProjection.id, role: "participant" },
    joinedByUserId: peerOwner.id,
  });
  const rejoined = await faceOf(fixture.peerServer.id);
  assert.equal(rejoined.status, "active");
  assert.notEqual(rejoined.localChannelId, peerFaceBefore.localChannelId, "a fresh local face, as threads get");
  const [rejoinedLocal] = await db.select({ deletedAt: channels.deletedAt, parentChannelId: channels.parentChannelId }).from(channels).where(eq(channels.id, rejoined.localChannelId));
  assert.deepEqual(rejoinedLocal, { deletedAt: null, parentChannelId: fixture.peerProjection.id });
  assert.equal((await db.select().from(channels).where(and(eq(channels.taskId, taskId), eq(channels.serverId, fixture.peerServer.id)))).filter((c) => c.deletedAt === null).length, 1, "no orphan face");
});

test("disconnect keeps an assignee who is still reachable through a surviving projection", async ({ app }) => {
    // The same human is a member of BOTH projections. Humans are global logical
    // identities, so losing one projection does not make them unreachable — a
    // naive "unassign everyone from the departing server" would wrongly strip
    // this card.
    const hostOwner = await seedUser("jd-keep-host@slock.test", "jd-keep-host");
    const peerOwner = await seedUser("jd-keep-peer@slock.test", "jd-keep-peer");
    const fixture = await createJointFixture({
      slug: "jd-keep",
      channelName: "jd-keep-room",
      hostOwnerId: hostOwner.id,
      peerOwnerId: peerOwner.id,
    });
    const db = getDb();
    await db.insert(serverMembers).values({ serverId: fixture.peerServer.id, userId: hostOwner.id, role: "member" });
    await channelService.addHuman(fixture.peerProjection.id, hostOwner.id);

    const { tasks: [task] } = await taskService.createTasks(fixture.canonical.id, "user", hostOwner.id, [
      { title: "held by a human present in both projections" },
    ]);
    await taskService.assignTask(task.id, { type: "user", id: hostOwner.id }, "user", hostOwner.id);

    await channelService.disconnectJointChannel(fixture.peerProjection.id, peerOwner.id);

    const [afterRow] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    assert.equal(
      afterRow.claimedById,
      hostOwner.id,
      "a human still reachable via the host projection must keep the card",
    );
    const events = await db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id));
    assert.equal(
      events.filter((e) => (e.payload as { reason?: string }).reason === channelService.TASK_UNASSIGN_REASON_JOINT_DISCONNECTED).length,
      0,
      "no disconnect-unassign event may be written for a still-reachable assignee",
    );
});

test("disconnect does not rewrite the frozen assignee of a done task", async ({ app }) => {
    const hostOwner = await seedUser("jd-done-host@slock.test", "jd-done-host");
    const peerOwner = await seedUser("jd-done-peer@slock.test", "jd-done-peer");
    const fixture = await createJointFixture({
      slug: "jd-done",
      channelName: "jd-done-room",
      hostOwnerId: hostOwner.id,
      peerOwnerId: peerOwner.id,
    });
    const db = getDb();

    const { tasks: [task] } = await taskService.createTasks(fixture.canonical.id, "user", hostOwner.id, [
      { title: "finished by the departing side" },
    ]);
    await taskService.assignTask(task.id, { type: "user", id: peerOwner.id }, "user", hostOwner.id);
    await db.update(tasks).set({ status: "done", completedAt: new Date() }).where(eq(tasks.id, task.id));

    await channelService.disconnectJointChannel(fixture.peerProjection.id, peerOwner.id);

    const [afterRow] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    assert.equal(
      afterRow.claimedById,
      peerOwner.id,
      "a done task's assignee is frozen — clearing it would rewrite history",
    );
});

test("disconnect clears an agent assignee that lived on the disconnected projection", async ({ app }) => {
    // The other side of the reachability branch. Agents are server-owned, so an
    // agent whose only membership rode the departing projection genuinely
    // becomes unreachable — unlike a human, who may still be reachable
    // elsewhere. Without this case the agent branch carries no teeth: making it
    // always-reachable leaves the rest of the suite green.
    const hostOwner = await seedUser("jd-agent-host@slock.test", "jd-agent-host");
    const peerOwner = await seedUser("jd-agent-peer@slock.test", "jd-agent-peer");
    const fixture = await createJointFixture({
      slug: "jd-agent",
      channelName: "jd-agent-room",
      hostOwnerId: hostOwner.id,
      peerOwnerId: peerOwner.id,
    });
    const db = getDb();
    const peerAgent = await createAgent(fixture.peerServer.id, "jd-agent-peer-agent", { runtime: "claude" });
    await channelService.addAgent(fixture.peerProjection.id, peerAgent.id);

    const { tasks: [task] } = await taskService.createTasks(fixture.canonical.id, "user", hostOwner.id, [
      { title: "held by an agent that only the peer projection carries" },
    ]);
    const assigned = await taskService.assignTask(task.id, { type: "agent", id: peerAgent.id }, "user", hostOwner.id);
    assert.ok(typeof assigned !== "string", `assign precondition failed: ${assigned}`);

    const [beforeRow] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    assert.equal(beforeRow.claimedById, peerAgent.id, "precondition: the peer agent holds the card");
    assert.equal(beforeRow.claimedByType, "agent");

    await channelService.disconnectJointChannel(fixture.peerProjection.id, peerOwner.id);

    const [afterRow] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    assert.equal(afterRow.claimedById, null, "an agent on the departing server must be cleared");
    assert.equal(afterRow.claimedByType, null);

    const events = await db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id));
    const disconnectEvent = events
      .filter((event) => event.eventType === "assignee_changed")
      .find((event) => (event.payload as { reason?: string }).reason === channelService.TASK_UNASSIGN_REASON_JOINT_DISCONNECTED);
    assert.ok(disconnectEvent, "clearing an agent assignee must also leave a reasoned event");
    const payload = disconnectEvent.payload as Record<string, unknown>;
    assert.equal(payload.previousAssigneeType, "agent");
    assert.equal(payload.previousAssigneeId, peerAgent.id);
});

test("participant workspace reads historical tasks but cannot mutate them; host remains writable", async ({ app }) => {
    const db = getDb();
    const hostOwner = await seedUser("joint-history-host@slock.test", "joint-history-host");
    const peerOwner = await seedUser("joint-history-peer@slock.test", "joint-history-peer");
    const fixture = await createJointFixture({
      slug: "joint-history",
      channelName: "joint-history-room",
      hostOwnerId: hostOwner.id,
      peerOwnerId: peerOwner.id,
    });
    // Ten days ago, so the history stays inside a Free server's 30-day window.
    const day = 24 * 60 * 60 * 1000;
    const conversionAt = new Date(Date.now() - 10 * day);
    await db.insert(channelConversionJobs).values({
      serverId: fixture.hostServer.id,
      sourceChannelId: fixture.hostProjection.id,
      sourceChannelType: "channel",
      status: "done",
      phase: "done", state: "succeeded",
      canonicalChannelId: fixture.canonical.id,
      jointChannelId: fixture.joint.id,
      createdByUserId: hostOwner.id,
      createdAt: conversionAt,
      completedAt: new Date(conversionAt.getTime() + 60 * 1000),
    });
    const { tasks: [historical] } = await taskService.createTasks(
      fixture.canonical.id,
      "user",
      hostOwner.id,
      [{ title: "historical task" }],
    );
    const { tasks: [fresh] } = await taskService.createTasks(
      fixture.canonical.id,
      "user",
      hostOwner.id,
      [{ title: "post-cutover task" }],
    );
    await db.update(tasks).set({
      createdAt: new Date(conversionAt.getTime() - day),
      updatedAt: new Date(conversionAt.getTime() - day),
    }).where(eq(tasks.id, historical.id));
    await db.update(tasks).set({
      createdAt: new Date(conversionAt.getTime() + day),
      updatedAt: new Date(conversionAt.getTime() + day),
    }).where(eq(tasks.id, fresh.id));
    const historicalMessage = await createMessage(
      fixture.canonical.id,
      "user",
      hostOwner.id,
      "historical message cannot become a participant task",
    );
    await db.update(messages).set({
      createdAt: new Date(conversionAt.getTime() - day),
      updatedAt: new Date(conversionAt.getTime() - day),
    }).where(eq(messages.id, historicalMessage.id));
    const freshMessage = await createMessage(fixture.canonical.id, "user", hostOwner.id, "post-cutover message");

    const peerToken = await tokenForHuman(peerOwner.email);
    const hostToken = await tokenForHuman(hostOwner.email);
    const peerHeaders = authHeaders(peerToken, fixture.peerServer.id);
    const hostHeaders = authHeaders(hostToken, fixture.hostServer.id);

    const readRes = await fetch(`${app.baseUrl}/api/tasks/channel/${fixture.peerProjection.id}`, { headers: peerHeaders });
    assert.equal(readRes.status, 200);
    const readBody = await readRes.json() as { tasks: Array<{ id: string; channelId: string; readOnlyReason: string | null }> };
    assert.ok(readBody.tasks.some((task) => task.id === historical.id));
    assert.ok(readBody.tasks.some((task) => task.id === fresh.id));
    assert.equal(readBody.tasks.find((task) => task.id === historical.id)?.readOnlyReason, "historical_joint_task");
    assert.equal(readBody.tasks.find((task) => task.id === fresh.id)?.readOnlyReason, null);
    assert.ok(readBody.tasks.every((task) => task.channelId === fixture.peerProjection.id));

    // The retired convert route checks joint read-only before its task v2
    // refusal: a historical message is read-only on the participant side, a
    // post-cutover one gets the "create instead" refusal.
    const convert = (messageId: string) => fetch(`${app.baseUrl}/api/tasks/convert-message`, {
      method: "POST",
      headers: peerHeaders,
      body: JSON.stringify({ messageId }),
    });
    const participantConvert = await convert(historicalMessage.id);
    assert.equal(participantConvert.status, 403);
    assert.equal((await participantConvert.json()).code, "joint_task_read_only");
    const participantFreshConvert = await convert(freshMessage.id);
    assert.equal(participantFreshConvert.status, 409);
    assert.equal((await participantFreshConvert.json()).code, "task_v2_use_create");

    const mutationCases: Array<{ url: string; method: "PATCH" | "DELETE"; body?: Record<string, unknown> }> = [
      { url: `/api/tasks/${historical.id}/claim`, method: "PATCH" },
      { url: `/api/tasks/${historical.id}/unclaim`, method: "PATCH" },
      { url: `/api/tasks/${historical.id}/status`, method: "PATCH", body: { status: "in_progress" } },
      { url: `/api/tasks/${historical.id}/assignee`, method: "PATCH", body: { assignee: { type: "user", id: peerOwner.id } } },
      { url: `/api/tasks/${historical.id}`, method: "DELETE" },
    ];
    for (const mutation of mutationCases) {
      const response = await fetch(`${app.baseUrl}${mutation.url}`, {
        method: mutation.method,
        headers: peerHeaders,
        ...(mutation.body ? { body: JSON.stringify(mutation.body) } : {}),
      });
      assert.equal(response.status, 403, `${mutation.method} ${mutation.url} should be read-only`);
      assert.equal((await response.json()).code, "joint_task_read_only");
    }

    const [unchanged] = await db.select().from(tasks).where(eq(tasks.id, historical.id));
    assert.equal(unchanged.status, "todo");
    assert.equal(unchanged.claimedById, null);

    const hostClaim = await fetch(`${app.baseUrl}/api/tasks/${historical.id}/claim`, {
      method: "PATCH",
      headers: hostHeaders,
    });
    assert.equal(hostClaim.status, 200, "data-owning workspace remains writable for historical tasks");

    const peerFreshStatus = await fetch(`${app.baseUrl}/api/tasks/${fresh.id}/status`, {
      method: "PATCH",
      headers: peerHeaders,
      body: JSON.stringify({ status: "in_progress" }),
    });
    assert.equal(peerFreshStatus.status, 200, "post-cutover participant task follows normal Joint rules");
  });

test("joint channel: a person's create without a source posts their message into the shared storage channel and hangs the task under it", async ({ app }) => {
  const hostOwner = await seedUser("joint-v2-src-host@slock.test", "joint-v2-src-host");
  const peerOwner = await seedUser("joint-v2-src-peer@slock.test", "joint-v2-src-peer");
  const fixture = await createJointFixture({
    slug: "joint-v2-src",
    channelName: "joint-v2-src-room",
    hostOwnerId: hostOwner.id,
    peerOwnerId: peerOwner.id,
  });
  installFakeIo(app.app);
  installRecordingOrchestrator(app.app);
  const headers = authHeaders(await tokenForHuman(hostOwner.email), fixture.hostServer.id);

  // Through the host's local face: broadcastAndDeliver stores the message in
  // the joint's canonical channel, where the task lives (createTasks checks).
  const createRes = await fetch(`${app.baseUrl}/api/tasks/channel/${fixture.hostProjection.id}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ tasks: [{ title: "joint sourced task" }] }),
  });
  assert.equal(createRes.status, 200, await createRes.clone().text());
  const createdTask = (await createRes.json() as { tasks: Array<{ id: string }> }).tasks[0]!;
  const [row] = await getDb().select().from(tasks).where(eq(tasks.id, createdTask.id));
  assert.ok(row!.sourceMessageId, "the task has a source");
  const [source] = await getDb().select().from(messages).where(eq(messages.id, row!.sourceMessageId!));
  assert.equal(source!.channelId, fixture.canonical.id, "the source lives in the shared storage channel");
  assert.equal(source!.senderType, "user");
  assert.equal(source!.senderId, hostOwner.id);
  assert.equal(source!.messageType, "chat");
  assert.equal(source!.content, "joint sourced task");
});

test("a joint task posts nothing in the channel (only the 📌 line in its source's thread) and has no conversation until first use; then a canonical + per-server conversation, the creator following on their own server's face", async ({ app }) => {
  const hostOwner = await seedUser("joint-v2-host@slock.test", "joint-v2-host");
  const peerOwner = await seedUser("joint-v2-peer@slock.test", "joint-v2-peer");
  const fixture = await createJointFixture({
    slug: "joint-v2",
    channelName: "joint-v2-room",
    hostOwnerId: hostOwner.id,
    peerOwnerId: peerOwner.id,
  });
  // The gate reads the server the request came through (the host here).
  const hostAgent = await createAgent(fixture.hostServer.id, "joint-v2-host-agent", { runtime: "claude" });
  const peerAgent = await createAgent(fixture.peerServer.id, "joint-v2-peer-agent", { runtime: "claude" });
  await channelService.addAgent(fixture.hostProjection.id, hostAgent.id);
  await channelService.addAgent(fixture.peerProjection.id, peerAgent.id);
  const events = installFakeIo(app.app);
  const deliveries = installRecordingOrchestrator(app.app);
  const headers = authHeaders(await tokenForHuman(hostOwner.email), fixture.hostServer.id);
  // A task always has a source: the creator's own message, already in the
  // channel (a create without one would post it first).
  const source = await createMessage(fixture.canonical.id, "user", hostOwner.id, "we need a joint v2 task");
  const messagesBefore = await getDb().select({ id: messages.id }).from(messages).where(eq(messages.channelId, fixture.canonical.id));

  const createRes = await fetch(`${app.baseUrl}/api/tasks/channel/${fixture.hostProjection.id}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ tasks: [{ title: "joint v2 task", sourceMessageId: source.id }] }),
  });
  assert.equal(createRes.status, 200);
  const createdTask = (await createRes.json() as { tasks: Array<{ id: string; conversationChannelId: string | null }> }).tasks[0]!;
  assert.equal(createdTask.conversationChannelId, null, "creating a task creates no conversation (lazy, like a thread)");
  const [row] = await getDb().select().from(tasks).where(eq(tasks.id, createdTask.id));
  assert.equal(row!.messageId, null, "no host message");
  assert.equal(row!.ownConversation, true);
  assert.deepEqual(await getDb().select().from(channels).where(eq(channels.taskId, createdTask.id)), [], "no conversation face yet");

  // Nothing reached the channel: no message, no created summary, no delivery.
  await waitFor(() => {
    assert.ok(events.some((event) => event.event === "task:created"));
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const messagesAfter = await getDb().select({ id: messages.id }).from(messages).where(eq(messages.channelId, fixture.canonical.id));
  assert.equal(messagesAfter.length, messagesBefore.length, "creating a task posts nothing in the channel");
  assert.equal(
    deliveries.some((delivery) => [hostAgent.id, peerAgent.id].includes(delivery.agentId)),
    false,
    "no agent hears about the creation",
  );
  // The only message:new is the 📌 line in the source message's thread (always
  // posted, task v2); the channel itself got no message (messagesAfter above).
  const broadcast = events.filter((e) => e.event === "message:new").map((e) => (e.payload as { content?: string }).content ?? "");
  assert.equal(broadcast.length, 1, JSON.stringify(broadcast));
  assert.ok(broadcast[0]!.startsWith("📌 "), `only the 📌 thread line is broadcast: ${broadcast[0]}`);

  // First use (the web opening the conversation to reply): one canonical
  // conversation under the storage channel + one local face per server under
  // that server's local channel, linked through joint_channels.
  const open = await fetch(`${app.baseUrl}/api/tasks/${createdTask.id}/conversation`, { method: "POST", headers });
  assert.equal(open.status, 200, await open.clone().text());
  const opened = await open.json() as { conversationChannelId: string; canonicalConversationChannelId: string; created: boolean };
  assert.equal(opened.created, true);
  const faces = await getDb().select().from(channels).where(eq(channels.taskId, createdTask.id));
  assert.deepEqual(
    faces.map((face) => face.parentChannelId).sort(),
    [fixture.canonical.id, fixture.hostProjection.id, fixture.peerProjection.id].sort(),
  );
  const [created] = await getDb().select().from(tasks).where(eq(tasks.id, createdTask.id));
  assert.equal(created!.conversationChannelId, opened.canonicalConversationChannelId);
  const [jointConversation] = await getDb().select().from(jointChannels).where(eq(jointChannels.canonicalChannelId, opened.canonicalConversationChannelId));
  assert.ok(jointConversation, "the conversation is linked like a joint thread");
  const localRows = await getDb().select().from(jointChannelServers).where(eq(jointChannelServers.jointChannelId, jointConversation!.id));
  assert.deepEqual(localRows.map((local) => local.serverId).sort(), [fixture.hostServer.id, fixture.peerServer.id].sort());
  const hostFace = faces.find((face) => face.parentChannelId === fixture.hostProjection.id)!;
  assert.equal(opened.conversationChannelId, hostFace.id, "the host reader gets its server's local face");

  // The creator follows from creation, on their own server's local face only.
  const follows = await getDb().select().from(threadFollows).where(and(
    eq(threadFollows.followerType, "user"),
    eq(threadFollows.followerId, hostOwner.id),
    eq(threadFollows.parentTaskId, createdTask.id),
  ));
  assert.deepEqual(follows.map((follow) => [follow.threadChannelId, follow.reason]), [[hostFace.id, "authored"]]);
  assert.ok(
    events.some((event) => event.event === "task:updated"),
    "boards hear the conversation once it exists",
  );
});
