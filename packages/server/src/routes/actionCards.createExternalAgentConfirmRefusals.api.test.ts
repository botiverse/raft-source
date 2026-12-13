import { createApiTest } from "../test/integration/apiTest";
// Who may NOT confirm an agent:create_external card (#raft-architecture:#64,
// Warden's pre-flag item 2 at ebd9838e): POST /api/actions/:id/create-external-agent
// refused for a member without createAgents, a Guest, another server's member
// through a Joint channel, a server whose agent seats ran out between prepare
// and confirm, and a person who has not passed the second step. Each refusal
// leaves nothing behind: no agent, no handoff, no key, the card still prepared.
// The positive controls (the same card confirmed by someone who may) are the
// happy paths in actionCards.createExternalAgent.api.test.ts and, for the
// second step, the last test here.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { AGENT_CREATE_EXTERNAL_CARD_FEATURE_FLAG_KEY, PRO_AGENT_SEAT_BLOCK_SIZE } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agents, externalAgentCardOrigins, featureFlags, jointChannels, jointChannelServers, serverMembers, subscriptions } from "../db/schema";
import * as channelService from "../services/channelService";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { mintAgentCredential } from "../services/agentCredentialService";
import { updateAgentScopes } from "../services/agentScopesService";
import { prepareActionCard } from "../services/actionCardsService";
import { cardRow, seed, seedUser } from "../test/actionCardFormFixture";
import { signInForTest, tokenForHuman } from "../test/integration/credentials";
import { enrollSecondFactor, useTotpSecretKey } from "../test/integration/secondFactor";
import { fillJointMembersFromChannelHumans } from "../test/jointMemberFill";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });
useTotpSecretKey();

async function flagOn() {
  await getDb().insert(featureFlags).values({ key: AGENT_CREATE_EXTERNAL_CARD_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: true, randomizationUnit: "server", salt: "ext-agent-card" })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
}

const newName = () => `ext-${randomUUID().slice(0, 8)}`;

async function prepareIn(serverId: string, agentId: string, channelId: string, channels: string[] = []) {
  return prepareActionCard({
    serverId,
    requesterAgentId: agentId,
    targetChannelId: channelId,
    agentAuthored: true,
    action: { type: "agent:create_external", name: newName(), description: "Runs the nightly import", channels } as never,
  });
}

async function confirmAs(baseUrl: string, token: string, serverId: string, messageId: string) {
  const card = await cardRow(messageId);
  const action = (card.payload ?? {}) as { name?: string; channels?: string[] };
  const res = await fetch(`${baseUrl}/api/actions/${messageId}/create-external-agent`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Server-Id": serverId },
    body: JSON.stringify({ expectedConfirmationVersion: card.confirmationVersion, name: action.name, runBy: "proposer", channelIds: action.channels ?? [] }),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as Record<string, any> };
}

/** Nothing was made: the card still prepared, no origin row, no agent by that name. */
async function assertNothingMade(messageId: string, serverId: string) {
  const card = await cardRow(messageId);
  assert.equal(card.state, "prepared", "the card is still prepared");
  const name = (card.payload as { name: string }).name;
  assert.equal((await getDb().select().from(externalAgentCardOrigins).where(eq(externalAgentCardOrigins.cardMessageId, messageId))).length, 0, "no origin or handoff");
  const named = await getDb().select({ id: agents.id, serverId: agents.serverId }).from(agents).where(eq(agents.name, name));
  assert.deepEqual(named.filter((row) => row.serverId === serverId), [], "no agent made");
}

test("confirm refused: a member without createAgents", async ({ app }) => {
  await flagOn();
  const f = await seed(app);
  const card = await prepareIn(f.server.id, f.agent.id, f.channel.id, [f.channel.id]);
  // alice is in the card's channel but, a member, does not hold createAgents.
  const res = await confirmAs(app.baseUrl, f.tokens.alice, f.server.id, card.messageId);
  assert.equal(res.status, 403, res.text);
  assert.equal(res.body.code, "MISSING_CREATE_AGENTS_CAPABILITY");
  await assertNothingMade(card.messageId, f.server.id);
});

test("confirm refused: a Guest, even in the channel it is bound to", async ({ app }) => {
  await flagOn();
  const f = await seed(app);
  const guest = await seedUser("ext-guest");
  await getDb().insert(serverMembers).values({ serverId: f.server.id, userId: guest.id, role: "guest", guestChannelId: f.channel.id });
  await channelService.addHuman(f.channel.id, guest.id);
  const card = await prepareIn(f.server.id, f.agent.id, f.channel.id, [f.channel.id]);
  const res = await confirmAs(app.baseUrl, await tokenForHuman(guest.email), f.server.id, card.messageId);
  // A Guest operates cards in its bound channel, but holds no server capability.
  assert.equal(res.status, 403, res.text);
  assert.equal(res.body.code, "MISSING_CREATE_AGENTS_CAPABILITY");
  await assertNothingMade(card.messageId, f.server.id);
});

test("confirm refused: another server's member through a Joint channel (its owner, too) creates nothing on the card's server", async ({ app }) => {
  await flagOn();
  const db = getDb();
  const hostOwner = await seedUser("ext-host");
  const peerOwner = await seedUser("ext-peer");
  const hostServer = await createServer("Ext Host", `ext-host-${randomUUID().slice(0, 8)}`, hostOwner.id);
  const peerServer = await createServer("Ext Peer", `ext-peer-${randomUUID().slice(0, 8)}`, peerOwner.id);
  const canonical = await channelService.createChannel(hostServer.id, `ext-joint-storage-${randomUUID().slice(0, 4)}`, undefined, "channel");
  const hostProjection = await channelService.createChannel(hostServer.id, `ext-joint-${randomUUID().slice(0, 4)}`, undefined, "joint");
  const peerProjection = await channelService.createChannel(peerServer.id, `ext-joint-${randomUUID().slice(0, 4)}`, undefined, "joint");
  await channelService.addHuman(hostProjection.id, hostOwner.id);
  await channelService.addHuman(peerProjection.id, peerOwner.id);
  const [joint] = await db.insert(jointChannels).values({ canonicalChannelId: canonical.id, createdByServerId: hostServer.id, createdByUserId: hostOwner.id }).returning();
  await db.insert(jointChannelServers).values([
    { jointChannelId: joint!.id, serverId: hostServer.id, localChannelId: hostProjection.id, role: "host", joinedByUserId: hostOwner.id },
    { jointChannelId: joint!.id, serverId: peerServer.id, localChannelId: peerProjection.id, role: "participant", joinedByUserId: peerOwner.id },
  ]);
  await fillJointMembersFromChannelHumans([joint!.id]);
  const hostAgent = await createAgent(hostServer.id, `ext-host-agent-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  await channelService.addAgent(hostProjection.id, hostAgent.id);
  await updateAgentScopes({ agentId: hostAgent.id, scopes: ["action:prepare", "message:read"], updatedByUserId: hostOwner.id });
  await mintAgentCredential({ agentId: hostAgent.id, scopes: ["read", "tasks"], name: "ext-host", issuedVia: "computer", createdByUserId: null });

  // The host agent's card, posted in the Joint channel (it names no channel: shared channels are refused as `channels`).
  const card = await prepareIn(hostServer.id, hostAgent.id, hostProjection.id);
  const peerToken = await tokenForHuman(peerOwner.email);
  // From the peer server, where the peer owner holds createAgents: the card belongs to the host server.
  const fromPeer = await confirmAs(app.baseUrl, peerToken, peerServer.id, card.messageId);
  assert.equal(fromPeer.status, 403, fromPeer.text);
  assert.equal(fromPeer.body.code, "ACTION_CARD_SOURCE_WORKSPACE_REQUIRED");
  // Naming the host server instead: not a member there.
  const asHost = await confirmAs(app.baseUrl, peerToken, hostServer.id, card.messageId);
  assert.equal(asHost.status, 403, asHost.text);
  assert.equal(asHost.body.code, "not_server_member");
  await assertNothingMade(card.messageId, hostServer.id);
  await assertNothingMade(card.messageId, peerServer.id);
});

test("confirm refused: the agent seats ran out between prepare and confirm (createAgent's seat refusal, as on POST /api/agents)", async ({ app }) => {
  await flagOn();
  const f = await seed(app);
  // Prepared while a seat is free.
  const card = await prepareIn(f.server.id, f.agent.id, f.channel.id, [f.channel.id]);
  // Then the server moves to a Pro plan with one seat, which its people already fill.
  await getDb().insert(subscriptions).values({
    serverId: f.server.id, plan: "pro", provider: "stripe", stripeCustomerId: `cus_${randomUUID()}`, stripeSubscriptionId: `sub_${randomUUID()}`,
    stripeProPackItemId: `si_pro_${randomUUID()}`, status: "active", provisionedHumanSeats: 1, provisionedAgentSeats: PRO_AGENT_SEAT_BLOCK_SIZE,
    proPackQuantity: 1, trialFreePackQuantity: 1, firstPackTrialEndsAt: new Date(Date.now() + 86_400_000),
    currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000), createdByUserId: f.owner.id, updatedByUserId: f.owner.id,
  });
  const res = await confirmAs(app.baseUrl, f.tokens.owner, f.server.id, card.messageId);
  assert.equal(res.status, 400, res.text);
  assert.equal(res.body.code, "agent_limit_reached");
  assert.ok(res.body.capacityLimit, `the seat limit, as POST /api/agents gives it: ${res.text}`);
  await assertNothingMade(card.messageId, f.server.id);
});

test("confirm refused without the second step: two-step verification on, not verified in this sign-in; after the step-up the same confirm goes through", async ({ app }) => {
  await flagOn();
  const f = await seed(app);
  const card = await prepareIn(f.server.id, f.agent.id, f.channel.id, [f.channel.id]);
  // A web sign-in made before two-step verification was turned on: never verified.
  const session = await signInForTest(f.owner.id);
  const { backupCodes } = await enrollSecondFactor(f.owner.id);
  const res = await confirmAs(app.baseUrl, session.token, f.server.id, card.messageId);
  assert.equal(res.status, 403, res.text);
  assert.equal(res.body.code, "second_factor_step_up_required");
  await assertNothingMade(card.messageId, f.server.id);

  // The positive control: the step-up, then the same confirm.
  const stepUp = await fetch(`${app.baseUrl}/api/auth/second-factor/step-up`, {
    method: "POST",
    headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json", "X-Server-Id": f.server.id },
    body: JSON.stringify({ backupCode: backupCodes[0] }),
  });
  assert.equal(stepUp.status, 200, await stepUp.text());
  const ok = await confirmAs(app.baseUrl, session.token, f.server.id, card.messageId);
  assert.equal(ok.status, 200, ok.text);
  assert.equal((await cardRow(card.messageId)).state, "executed");
});
