// A Joint Channel's read pages and send answers name the conversation by the
// same id: the reader's own Server's projection (for a thread in it, the local
// thread), never the canonical storage the messages live in. The read derives
// it through the projection (localChannelId / localThreadChannelId) and the
// send from the target it resolves, so this pins that the two stay one id: the
// Computer files what its model has seen under it, and the send's hold looks
// it up by it (#wg-ax:#41).
import { createApiTest } from "../test/integration/apiTest";
import { fixturePasswordHash } from "../test/integration/credentials";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { servers, users } from "../db/schema";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { addAgent, addHuman, getJointThreadProjectionByLocalThread } from "../services/channelService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { seedJointChannel } from "../test/integration/jointFixture";

const test = createApiTest();

async function seedHuman(label: string) {
  const suffix = randomUUID().slice(0, 8);
  const [human] = await getDb().insert(users).values({
    email: `${label}-${suffix}@slock.test`,
    name: `${label}${suffix}`,
    displayName: label,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return human!;
}

async function seed() {
  const hostOwner = await seedHuman("host-owner");
  const peerOwner = await seedHuman("peer-owner");
  const host = await createServer("Conv Id Host", `conv-id-host-${randomUUID().slice(0, 8)}`, hostOwner.id);
  const peer = await createServer("Conv Id Peer", `conv-id-peer-${randomUUID().slice(0, 8)}`, peerOwner.id);
  // A paid plan on both sides: a free Server's external-channel cap is not what this tests.
  for (const server of [host, peer]) await getDb().update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  const name = `conv-id-${randomUUID().slice(0, 8)}`;
  const joint = await seedJointChannel({ name, serverIds: [host.id, peer.id], createdByUserId: hostOwner.id });
  const [hostProjection, peerProjection] = joint.projections as [typeof joint.projections[0], typeof joint.projections[0]];
  await addHuman(hostProjection.id, hostOwner.id);
  await addHuman(peerProjection.id, peerOwner.id);
  const hostAgent = await createAgent(host.id, "HostBot", { runtime: "claude", model: "sonnet" });
  const peerAgent = await createAgent(peer.id, "PeerBot", { runtime: "claude", model: "sonnet" });
  await addAgent(hostProjection.id, hostAgent.id);
  await addAgent(peerProjection.id, peerAgent.id);
  const key = async (agentId: string) => (await mintAgentCredential({ agentId, scopes: ["send", "read"], name: "conv-id-joint", issuedVia: "computer", createdByUserId: null })).apiKey;
  return { name, joint, host, peer, hostProjection, peerProjection, hostKey: await key(hostAgent.id), peerKey: await key(peerAgent.id) };
}

async function call(baseUrl: string, apiKey: string, method: "GET" | "POST", path: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/internal/agent-api${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as any };
}

const send = (baseUrl: string, apiKey: string, target: string) =>
  call(baseUrl, apiKey, "POST", "/v2/send", { target, content: `hello ${randomUUID().slice(0, 6)}` });
const history = (baseUrl: string, apiKey: string, target: string) =>
  call(baseUrl, apiKey, "GET", `/history?channel=${encodeURIComponent(target)}&limit=3&consume=false`);

test("a joint channel: each side's read page and send answer carry that side's projection id, not the canonical one", async ({ app }) => {
  const fx = await seed();
  const target = `#${fx.name}`;
  for (const [apiKey, projection] of [[fx.hostKey, fx.hostProjection], [fx.peerKey, fx.peerProjection]] as const) {
    const sent = await send(app.baseUrl, apiKey, target);
    assert.equal(sent.status, 200, sent.text);
    assert.equal(sent.body.state, "sent", sent.text);
    const page = await history(app.baseUrl, apiKey, target);
    assert.equal(page.status, 200, page.text);
    assert.equal(page.body.conversation_id, projection.id);
    // Joint messages live only in canonical storage: seeing the one just sent proves the read went through the projection.
    assert.ok(page.body.messages.some((m: { message_id?: string; id?: string }) => (m.message_id ?? m.id) === sent.body.messageId), page.text);
    assert.equal(sent.body.conversationId, page.body.conversation_id, "the read and the send name one conversation");
    assert.notEqual(page.body.conversation_id, fx.joint.canonical.id);
  }
});

test("a joint thread: the read page and a send to it carry the local thread's id, on each side", async ({ app }) => {
  const fx = await seed();
  const root = await send(app.baseUrl, fx.hostKey, `#${fx.name}`);
  assert.equal(root.status, 200, root.text);
  const threadTarget = `#${fx.name}:${String(root.body.messageId).slice(0, 8)}`;
  const ids: string[] = [];
  for (const [apiKey, serverId] of [[fx.hostKey, fx.host.id], [fx.peerKey, fx.peer.id]] as const) {
    const sent = await send(app.baseUrl, apiKey, threadTarget);
    assert.equal(sent.status, 200, sent.text);
    assert.equal(sent.body.state, "sent", sent.text);
    const page = await history(app.baseUrl, apiKey, threadTarget);
    assert.equal(page.status, 200, page.text);
    assert.ok(page.body.conversation_id, page.text);
    assert.equal(sent.body.conversationId, page.body.conversation_id, "the read and the send name one conversation");
    assert.ok(![fx.hostProjection.id, fx.peerProjection.id, fx.joint.canonical.id].includes(page.body.conversation_id), "a thread's own id, not its channel's");
    const projection = await getJointThreadProjectionByLocalThread(page.body.conversation_id, serverId);
    assert.ok(projection, "the id is this Server's local thread of a joint thread");
    assert.notEqual(projection.canonicalThreadChannelId, page.body.conversation_id, "not the canonical thread");
    assert.ok(page.body.messages.some((m: { message_id?: string; id?: string }) => (m.message_id ?? m.id) === sent.body.messageId), page.text);
    ids.push(page.body.conversation_id);
  }
  assert.notEqual(ids[0], ids[1], "each Server reads the thread through its own local thread");
});

test("a joint thread named by its root's full id, in either case: send and read on each side find the same local thread as the short id", async ({ app }) => {
  const fx = await seed();
  const root = await send(app.baseUrl, fx.hostKey, `#${fx.name}`);
  assert.equal(root.status, 200, root.text);
  const rootId = String(root.body.messageId);
  for (const apiKey of [fx.hostKey, fx.peerKey]) {
    const byShort = await send(app.baseUrl, apiKey, `#${fx.name}:${rootId.slice(0, 8)}`);
    assert.equal(byShort.body.state, "sent", byShort.text);
    for (const fullId of [rootId, rootId.toUpperCase()]) {
      const byFull = await send(app.baseUrl, apiKey, `#${fx.name}:${fullId}`);
      assert.equal(byFull.body.state, "sent", byFull.text);
      assert.equal(byFull.body.conversationId, byShort.body.conversationId);
      const page = await history(app.baseUrl, apiKey, `#${fx.name}:${fullId}`);
      assert.equal(page.status, 200, page.text);
      assert.equal(page.body.conversation_id, byShort.body.conversationId);
    }
  }
});
