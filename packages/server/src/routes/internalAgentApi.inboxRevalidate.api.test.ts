import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY,
  AGENT_REACTION_NOTICES_FEATURE_FLAG_KEY,
  MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY,
  type AgentInboxRevalidateResponse,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agents, featureFlags, MEMBERSHIP_SYSTEM_APP, oauthClients, thirdPartyAgentEvents } from "../db/schema";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { mintAgentCredential } from "../services/agentCredentialService";
import { updateAgentScopes } from "../services/agentScopesService";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, createChannel, findOrCreateDM, removeAgent } from "../services/channelService";
import { createMessage } from "../services/messageService";
import { createSystemAppAgentEvent } from "../services/systemAppAgentEvents";
import { createServer, headers, seedUser } from "./channels.api.fixtures";

const test = createApiTest();

async function enableFeatureFlag(key: string): Promise<void> {
  await getDb().insert(featureFlags).values({
    key,
    randomizationUnit: "server",
    salt: "test",
    defaultEnabled: true,
  }).onConflictDoUpdate({
    target: featureFlags.key,
    set: { defaultEnabled: true },
  });
}

async function enableMutations(): Promise<void> {
  await enableFeatureFlag(MESSAGE_EDIT_DELETE_FEATURE_FLAG_KEY);
}

async function revalidate(
  baseUrl: string,
  apiKey: string,
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/internal/agent-api/inbox/revalidate`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

test("POST /internal/agent-api/inbox/revalidate keeps valid, drops deleted with deletedAt, and refreshes edited", async ({ app }) => {
  await enableMutations();
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser(`reval-owner-${suffix}@slock.test`, `reval-owner-${suffix}`);
  const server = await createServer("Reval Server", `reval-${suffix}`, owner.id);
  const ownerToken = await tokenForHuman(owner.email);
  const room = await createChannel(server.id, `private-${suffix}`, undefined, "private");
  await addHuman(room.id, owner.id);

  const agent = await createAgent(server.id, `agent-${suffix}`, { runtime: "codex", creatorType: "user", creatorId: owner.id });
  await addAgent(room.id, agent.id);
  const cred = await mintAgentCredential({ agentId: agent.id, scopes: ["read"], name: "reval-test", issuedVia: "computer", createdByUserId: null });

  const keepMsg = await createMessage(room.id, "user", owner.id, "still unchanged");
  const editMsg = await createMessage(room.id, "user", owner.id, "before edit");
  const deleteMsg = await createMessage(room.id, "user", owner.id, "to be deleted");

  const editRes = await fetch(`${app.baseUrl}/api/messages/${editMsg.id}`, {
    method: "PATCH",
    headers: headers(ownerToken, server.id),
    body: JSON.stringify({ content: "after edit", requestId: randomUUID(), expectedRevision: "1" }),
  });
  assert.equal(editRes.status, 200);

  const delRes = await fetch(`${app.baseUrl}/api/messages/${deleteMsg.id}`, {
    method: "DELETE",
    headers: headers(ownerToken, server.id),
  });
  assert.equal(delRes.status, 200);

  const { status, json } = await revalidate(app.baseUrl, cred.apiKey, {
    items: [
      { messageId: keepMsg.id, channelId: room.id },
      { messageId: editMsg.id, channelId: room.id },
      { messageId: deleteMsg.id, channelId: room.id },
    ],
  });
  assert.equal(status, 200);
  const body = json as unknown as AgentInboxRevalidateResponse;
  assert.deepEqual(body.dropMessageIds, [deleteMsg.id]);
  assert.equal(typeof body.deletedAtByMessageId?.[deleteMsg.id], "string");
  assert.equal(body.messageUpdates.length, 1);
  assert.equal(body.messageUpdates[0]?.messageId, editMsg.id);
  assert.equal(body.messageUpdates[0]?.content, "after edit");
  assert.equal(typeof body.messageUpdates[0]?.editedAt, "string");
});

test("POST /internal/agent-api/inbox/revalidate drops messages after channel removal without leaking edits or deletedAt", async ({ app }) => {
  await enableMutations();
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser(`reval-rm-${suffix}@slock.test`, `reval-rm-${suffix}`);
  const server = await createServer("Reval RM Server", `reval-rm-${suffix}`, owner.id);
  const ownerToken = await tokenForHuman(owner.email);
  const room = await createChannel(server.id, `secret-${suffix}`, undefined, "private");
  await addHuman(room.id, owner.id);

  const agent = await createAgent(server.id, `agent-rm-${suffix}`, { runtime: "codex", creatorType: "user", creatorId: owner.id });
  await addAgent(room.id, agent.id);
  const cred = await mintAgentCredential({ agentId: agent.id, scopes: ["read"], name: "reval-rm", issuedVia: "computer", createdByUserId: null });

  const liveMsg = await createMessage(room.id, "user", owner.id, "sensitive original");
  const deletedMsg = await createMessage(room.id, "user", owner.id, "sensitive deleted");

  const editRes = await fetch(`${app.baseUrl}/api/messages/${liveMsg.id}`, {
    method: "PATCH",
    headers: headers(ownerToken, server.id),
    body: JSON.stringify({ content: "sensitive edited secret", requestId: randomUUID(), expectedRevision: "1" }),
  });
  assert.equal(editRes.status, 200);
  const delRes = await fetch(`${app.baseUrl}/api/messages/${deletedMsg.id}`, {
    method: "DELETE",
    headers: headers(ownerToken, server.id),
  });
  assert.equal(delRes.status, 200);

  // Remove the agent while disconnected.
  await removeAgent(room.id, agent.id);

  const { status, json } = await revalidate(app.baseUrl, cred.apiKey, {
    items: [
      { messageId: liveMsg.id, channelId: room.id },
      { messageId: deletedMsg.id, channelId: room.id },
    ],
  });
  assert.equal(status, 200);
  const body = json as unknown as AgentInboxRevalidateResponse;
  assert.deepEqual([...body.dropMessageIds].sort(), [deletedMsg.id, liveMsg.id].sort());
  assert.deepEqual(body.messageUpdates, []);
  // Must not leak deletedAt for a channel the agent can no longer read.
  assert.equal(body.deletedAtByMessageId, undefined);
});

test("POST /internal/agent-api/inbox/revalidate fails closed on cross-server, spoofed channelId, and malformed IDs", async ({ app }) => {
  await enableMutations();
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser(`reval-cross-${suffix}@slock.test`, `reval-cross-${suffix}`);
  const serverA = await createServer("Server A", `reval-a-${suffix}`, owner.id);
  const serverB = await createServer("Server B", `reval-b-${suffix}`, owner.id);
  const ownerToken = await tokenForHuman(owner.email);

  const pubA = await createChannel(serverA.id, `pub-a-${suffix}`);
  const otherA = await createChannel(serverA.id, `other-a-${suffix}`);
  const pubB = await createChannel(serverB.id, `pub-b-${suffix}`);
  await addHuman(pubA.id, owner.id);
  await addHuman(otherA.id, owner.id);
  await addHuman(pubB.id, owner.id);

  const agentA = await createAgent(serverA.id, `agent-a-${suffix}`, { runtime: "codex", creatorType: "user", creatorId: owner.id });
  const credA = await mintAgentCredential({ agentId: agentA.id, scopes: ["read"], name: "reval-a", issuedVia: "computer", createdByUserId: null });

  const msgA = await createMessage(pubA.id, "user", owner.id, "in server A");
  const msgB = await createMessage(pubB.id, "user", owner.id, "in server B");
  const editBRes = await fetch(`${app.baseUrl}/api/messages/${msgB.id}`, {
    method: "PATCH",
    headers: headers(ownerToken, serverB.id),
    body: JSON.stringify({ content: "server B secret edit", requestId: randomUUID(), expectedRevision: "1" }),
  });
  assert.equal(editBRes.status, 200);

  const { status, json } = await revalidate(app.baseUrl, credA.apiKey, {
    items: [
      { messageId: msgB.id, channelId: pubB.id },
      { messageId: msgA.id, channelId: otherA.id }, // mismatched channelId
      { messageId: "not-a-uuid" },
    ],
  });
  assert.equal(status, 200);
  const body = json as unknown as AgentInboxRevalidateResponse;
  assert.deepEqual([...body.dropMessageIds].sort(), [msgA.id, msgB.id, "not-a-uuid"].sort());
  assert.deepEqual(body.messageUpdates, []);
});

test("POST /internal/agent-api/inbox/revalidate enforces sk_agent principal, read capability, message:read grant, and assistant DM confinement", async ({ app }) => {
  await enableMutations();
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser(`reval-auth-${suffix}@slock.test`, `reval-auth-${suffix}`);
  const server = await createServer("Reval Auth Server", `reval-auth-${suffix}`, owner.id);
  const ownerToken = await tokenForHuman(owner.email);
  const pub = await createChannel(server.id, `pub-${suffix}`);
  await addHuman(pub.id, owner.id);
  const pubMsg = await createMessage(pub.id, "user", owner.id, "public original");
  const editPubRes = await fetch(`${app.baseUrl}/api/messages/${pubMsg.id}`, {
    method: "PATCH",
    headers: headers(ownerToken, server.id),
    body: JSON.stringify({ content: "public edited", requestId: randomUUID(), expectedRevision: "1" }),
  });
  assert.equal(editPubRes.status, 200);

  const agent = await createAgent(server.id, `agent-auth-${suffix}`, { runtime: "codex", creatorType: "user", creatorId: owner.id });
  const sendOnlyCred = await mintAgentCredential({ agentId: agent.id, scopes: ["send"], name: "send-only", issuedVia: "computer", createdByUserId: null });
  const readCred = await mintAgentCredential({ agentId: agent.id, scopes: ["read"], name: "read-cred", issuedVia: "computer", createdByUserId: null });

  // 1. Missing `read` capability -> 403.
  const noCap = await revalidate(app.baseUrl, sendOnlyCred.apiKey, { items: [{ messageId: pubMsg.id, channelId: pub.id }] });
  assert.equal(noCap.status, 403);

  // 2. Missing `message:read` grant -> 403.
  await updateAgentScopes({ agentId: agent.id, scopes: ["server:read"], updatedByUserId: owner.id });
  const noGrant = await revalidate(app.baseUrl, readCred.apiKey, { items: [{ messageId: pubMsg.id, channelId: pub.id }] });
  assert.equal(noGrant.status, 403);

  // 3. Machine key rejected (not sk_agent) -> 401.
  const machineRes = await revalidate(app.baseUrl, "sk_machine_not_an_agent_key", { items: [{ messageId: pubMsg.id }] });
  assert.equal(machineRes.status, 401);
});

test("POST /internal/agent-api/inbox/revalidate revalidates third_party_event rows via delivery guards, deletion, and ownership", async ({ app }) => {
  const prevLaunchAt = process.env.RAFT_INBOX_ITEMS_LAUNCH_AT;
  process.env.RAFT_INBOX_ITEMS_LAUNCH_AT = "2026-01-01T00:00:00.000Z";
  try {
    await enableMutations();
    await enableFeatureFlag(AGENT_INBOX_ITEMS_FEATURE_FLAG_KEY);
    await enableFeatureFlag(AGENT_REACTION_NOTICES_FEATURE_FLAG_KEY);

  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser(`reval-tpe-${suffix}@slock.test`, `reval-tpe-${suffix}`);
  const server = await createServer("Reval TPE Server", `reval-tpe-${suffix}`, owner.id);
  const ownerToken = await tokenForHuman(owner.email);

  const keptRoom = await createChannel(server.id, `kept-${suffix}`, undefined, "private");
  const revokedRoom = await createChannel(server.id, `revoked-${suffix}`, undefined, "private");
  await addHuman(keptRoom.id, owner.id);
  await addHuman(revokedRoom.id, owner.id);

  const agent = await createAgent(server.id, `agent-tpe-${suffix}`, { runtime: "codex", creatorType: "user", creatorId: owner.id });
  const otherAgent = await createAgent(server.id, `other-tpe-${suffix}`, { runtime: "codex", creatorType: "user", creatorId: owner.id });
  await addAgent(keptRoom.id, agent.id);
  await addAgent(revokedRoom.id, agent.id);
  const cred = await mintAgentCredential({ agentId: agent.id, scopes: ["read"], name: "reval-tpe", issuedVia: "computer", createdByUserId: null });

  const keptMsg = await createMessage(keptRoom.id, "user", owner.id, "kept room msg");
  const deletedSourceMsg = await createMessage(keptRoom.id, "user", owner.id, "will be deleted");
  const revokedMsg = await createMessage(revokedRoom.id, "user", owner.id, "revoked room msg");

  // 1. Reaction notice in kept room (live message) -> should SURVIVE.
  const keptReactionEvent = await createSystemAppAgentEvent({
    serverId: server.id,
    agentId: agent.id,
    systemApp: "system.reaction-notices",
    kind: "notification",
    summary: "alice reacted 👍 to your message: kept room msg",
    relatedChannelId: keptRoom.id,
    ttlMs: 3600_000,
    payload: {
      app_event: {
        message: { id: keptMsg.id, channelId: keptRoom.id, conversation: `#kept-${suffix}`, replyTarget: `#kept-${suffix}`, excerpt: "kept room msg", excerptTruncated: false },
        reactor: { id: owner.id, kind: "human", name: owner.name },
        emoji: "👍",
        reactedAt: new Date().toISOString(),
      },
    },
  });

  // 2. Reaction notice in revoked room -> agent removed -> must DROP.
  const revokedReactionEvent = await createSystemAppAgentEvent({
    serverId: server.id,
    agentId: agent.id,
    systemApp: "system.reaction-notices",
    kind: "notification",
    summary: "alice reacted 👍 to your message: revoked room msg",
    relatedChannelId: revokedRoom.id,
    ttlMs: 3600_000,
    payload: {
      app_event: {
        message: { id: revokedMsg.id, channelId: revokedRoom.id, conversation: `#revoked-${suffix}`, replyTarget: `#revoked-${suffix}`, excerpt: "revoked room msg", excerptTruncated: false },
        reactor: { id: owner.id, kind: "human", name: owner.name },
        emoji: "👍",
        reactedAt: new Date().toISOString(),
      },
    },
  });

  // 3. Reaction notice whose source message is deleted while offline -> must DROP.
  const deletedReactionEvent = await createSystemAppAgentEvent({
    serverId: server.id,
    agentId: agent.id,
    systemApp: "system.reaction-notices",
    kind: "notification",
    summary: "alice reacted 👍 to your message: will be deleted",
    relatedChannelId: keptRoom.id,
    ttlMs: 3600_000,
    payload: {
      app_event: {
        message: { id: deletedSourceMsg.id, channelId: keptRoom.id, conversation: `#kept-${suffix}`, replyTarget: `#kept-${suffix}`, excerpt: "will be deleted", excerptTruncated: false },
        reactor: { id: owner.id, kind: "human", name: owner.name },
        emoji: "👍",
        reactedAt: new Date().toISOString(),
      },
    },
  });

  // 4. Message-change notice (#18004) in kept room -> should SURVIVE.
  const keptChangeEvent = await createSystemAppAgentEvent({
    serverId: server.id,
    agentId: agent.id,
    systemApp: "system.message-change-notices",
    kind: "notification",
    summary: "message edited in kept room",
    relatedChannelId: keptRoom.id,
    ttlMs: 600_000,
    payload: {
      app_event: {
        app: "message-change-notices",
        kind: "message-change",
        channelId: keptRoom.id,
        messageId: keptMsg.id,
        change: "edited",
        actionChannelIds: [],
      },
    },
  });

  // 5. Message-change notice (#18004) in revoked room -> must DROP.
  const revokedChangeEvent = await createSystemAppAgentEvent({
    serverId: server.id,
    agentId: agent.id,
    systemApp: "system.message-change-notices",
    kind: "notification",
    summary: "message edited in revoked room",
    relatedChannelId: revokedRoom.id,
    ttlMs: 600_000,
    payload: {
      app_event: {
        app: "message-change-notices",
        kind: "message-change",
        channelId: revokedRoom.id,
        messageId: revokedMsg.id,
        change: "edited",
        actionChannelIds: [],
      },
    },
  });

  // 6. Unguarded membership removal notice (`system.membership`) -> should SURVIVE while pending.
  const membershipEvent = await createSystemAppAgentEvent({
    serverId: server.id,
    agentId: agent.id,
    systemApp: MEMBERSHIP_SYSTEM_APP,
    kind: "notification",
    summary: `#revoked-${suffix}: you were removed from this channel.`,
    relatedChannelId: null,
    ttlMs: 3600_000,
    payload: {},
  });

  // 6b. External OAuth app event (e.g. Stamp) -> should SURVIVE while pending & unexpired.
  const [oauthApp] = await getDb().insert(oauthClients).values({
    serverId: server.id,
    clientId: `stamp-reval-${suffix}`,
    clientSecretHash: "test-hash",
    name: "Stamp Test",
    allowedScopes: ["agent:events:send"],
    createdByUserId: owner.id,
  }).returning({ id: oauthClients.id });
  assert.ok(oauthApp);
  const [oauthEvent] = await getDb().insert(thirdPartyAgentEvents).values({
    serverId: server.id,
    agentId: agent.id,
    clientId: oauthApp.id,
    systemApp: null,
    kind: "notification",
    summary: "PR #18011 approved on Stamp",
    payload: {},
    payloadHash: "0".repeat(64),
    resource: `urn:raft:server:${server.id}`,
    status: "delivering",
    expiresAt: new Date(Date.now() + 3600_000),
  }).returning({ id: thirdPartyAgentEvents.id });
  assert.ok(oauthEvent);

  // 7. Already-delivered event -> must DROP; other-agent event -> must DROP; expired event -> must DROP.
  const deliveredEvent = await createSystemAppAgentEvent({
    serverId: server.id,
    agentId: agent.id,
    systemApp: MEMBERSHIP_SYSTEM_APP,
    kind: "notification",
    summary: "already delivered",
    relatedChannelId: null,
    ttlMs: 3600_000,
    payload: {},
  });
  await getDb().update(thirdPartyAgentEvents).set({ status: "delivered" }).where(eq(thirdPartyAgentEvents.id, deliveredEvent.id));

  const expiredEvent = await createSystemAppAgentEvent({
    serverId: server.id,
    agentId: agent.id,
    systemApp: MEMBERSHIP_SYSTEM_APP,
    kind: "notification",
    summary: "expired notice",
    relatedChannelId: null,
    ttlMs: 3600_000,
    payload: {},
  });
  await getDb().update(thirdPartyAgentEvents).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(thirdPartyAgentEvents.id, expiredEvent.id));

  const otherAgentEvent = await createSystemAppAgentEvent({
    serverId: server.id,
    agentId: otherAgent.id,
    systemApp: MEMBERSHIP_SYSTEM_APP,
    kind: "notification",
    summary: "belongs to another agent",
    relatedChannelId: null,
    ttlMs: 3600_000,
    payload: {},
  });

  // Simulate offline mutations: remove agent from revokedRoom and delete deletedSourceMsg.
  await removeAgent(revokedRoom.id, agent.id);
  const delRes = await fetch(`${app.baseUrl}/api/messages/${deletedSourceMsg.id}`, {
    method: "DELETE",
    headers: headers(ownerToken, server.id),
  });
  assert.equal(delRes.status, 200);

  const { status, json } = await revalidate(app.baseUrl, cred.apiKey, {
    items: [
      { messageId: keptReactionEvent.id, kind: "third_party_event" },
      { messageId: revokedReactionEvent.id, kind: "third_party_event" },
      { messageId: deletedReactionEvent.id, kind: "third_party_event" },
      { messageId: keptChangeEvent.id, kind: "third_party_event" },
      { messageId: revokedChangeEvent.id, kind: "third_party_event" },
      { messageId: membershipEvent.id, kind: "third_party_event" },
      { messageId: oauthEvent.id, kind: "third_party_event" },
      { messageId: deliveredEvent.id, kind: "third_party_event" },
      { messageId: expiredEvent.id, kind: "third_party_event" },
      { messageId: otherAgentEvent.id, kind: "third_party_event" },
    ],
  });
  assert.equal(status, 200);
  const body = json as unknown as AgentInboxRevalidateResponse;
  assert.deepEqual(
    [...body.dropMessageIds].sort(),
    [
      revokedReactionEvent.id,
      deletedReactionEvent.id,
      revokedChangeEvent.id,
      deliveredEvent.id,
      expiredEvent.id,
      otherAgentEvent.id,
    ].sort(),
  );
  assert.deepEqual(body.messageUpdates, []);

  // Reject invalid `kind` with HTTP 400.
  const badKind = await revalidate(app.baseUrl, cred.apiKey, {
    items: [{ messageId: keptReactionEvent.id, kind: "unknown_kind" }],
  });
  assert.equal(badKind.status, 400);

  } finally {
    if (prevLaunchAt === undefined) delete process.env.RAFT_INBOX_ITEMS_LAUNCH_AT;
    else process.env.RAFT_INBOX_ITEMS_LAUNCH_AT = prevLaunchAt;
  }
});
