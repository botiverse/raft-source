import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { agents, jointChannels, jointChannelServers, oauthClientInstalls, oauthClients } from "../db/schema";
import { createAgent } from "../services/agentService";
import { createManagedAppBot } from "../services/appBotIdentityService";
import { addAgent } from "../services/channelService";
import { createOAuthClient } from "../services/oauthService";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { seedJointChannel } from "../test/integration/jointFixture";
import { createServer, headers, installFakeIo, seedUser } from "./channels.api.fixtures";

// An App's Bot removed with the App (uninstall, or deleting the App) sends
// `actor:invalidated` to the audience a deleted agent's does
// (agentProfileJointBroadcast.api.test.ts): the active peer projections of the
// active joint channels it was in, read in the removing transaction, emitted
// after commit.

const test = createApiTest();

const invalidated = (agentId: string, channelId: string) => ({
  room: `channel:${channelId}`,
  event: "actor:invalidated",
  payload: { actors: [{ kind: "agent", id: agentId }] },
});

/**
 * Joint channels around `agentId` on `homeId`: a live one with an active and a
 * disconnected peer, a closed one, and an unrelated live one only `bystanderId`
 * is in. Returns the one room that should hear of `agentId`.
 */
async function seedAudience(input: { homeId: string; agentId: string; bystanderId: string; createdByUserId: string; prefix: string }) {
  const owner = input.createdByUserId;
  const peer = await createServer("Peer", `${input.prefix}-peer`, owner);
  const disconnectedPeer = await createServer("Gone", `${input.prefix}-gone`, owner);
  const closedPeer = await createServer("Closed", `${input.prefix}-closed`, owner);
  const otherPeer = await createServer("Other", `${input.prefix}-other`, owner);
  const live = await seedJointChannel({ name: `${input.prefix}-live`, serverIds: [input.homeId, peer.id, disconnectedPeer.id], createdByUserId: owner });
  const closed = await seedJointChannel({ name: `${input.prefix}-closed`, serverIds: [input.homeId, closedPeer.id], createdByUserId: owner });
  const unrelated = await seedJointChannel({ name: `${input.prefix}-unrelated`, serverIds: [input.homeId, otherPeer.id], createdByUserId: owner });
  await addAgent(live.projections[0]!.id, input.agentId);
  await addAgent(closed.projections[0]!.id, input.agentId);
  await addAgent(unrelated.projections[0]!.id, input.bystanderId);
  await getDb().update(jointChannelServers)
    .set({ status: "disconnected", disconnectedAt: new Date() })
    .where(eq(jointChannelServers.localChannelId, live.projections[2]!.id));
  await getDb().update(jointChannels).set({ status: "closed" }).where(eq(jointChannels.id, closed.jointChannelId));
  return { peerRoomId: live.projections[1]!.id };
}

/** An App on `serverId`, installed there with its Bot. */
async function seedAppBot(serverId: string, ownerId: string, suffix: string) {
  const { client } = await createOAuthClient({ serverId, createdByUserId: ownerId, clientId: `inv-app-${suffix}`, name: "Invalidated Bot", enableBot: true });
  const db = getDb();
  const [install] = await db.insert(oauthClientInstalls).values({ serverId, clientId: client.id, installedByUserId: ownerId, status: "active", botGrant: "granted" }).returning();
  const bot = await db.transaction((tx) => createManagedAppBot(tx, { installId: install!.id, serverId }));
  return { client, bot };
}

test("app bot uninstall: uninstalling the App sends actor:invalidated for its Bot to the rooms actor:updated reaches", async ({ app }) => {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser(`inv-uninstall-${suffix}@slock.test`, `inv-uninstall-${suffix}`);
  const source = await createServer("Publisher", `inv-pub-${suffix}`, owner.id);
  const home = await createServer("Installed", `inv-inst-${suffix}`, owner.id);
  const { client, bot } = await seedAppBot(home.id, owner.id, suffix);
  // A Marketplace App from another Server, installed here.
  await getDb().update(oauthClients).set({ serverId: source.id, appType: "third_party_global", publishStatus: "published" }).where(eq(oauthClients.id, client.id));
  const bystander = await createAgent(home.id, "inv-uninstall-bystander", { runtime: "codex" });
  const { peerRoomId } = await seedAudience({ homeId: home.id, agentId: bot.agentId, bystanderId: bystander.id, createdByUserId: owner.id, prefix: `inv-uni-${suffix}` });

  const events = installFakeIo(app.app);
  const token = await tokenForHuman(owner.email);
  const uninstalled = await fetch(`${app.baseUrl}/api/integrations/marketplace/${client.id}/install`, { method: "DELETE", headers: headers(token, home.id) });
  assert.equal(uninstalled.status, 200, await uninstalled.clone().text());
  assert.equal("jointInvalidations" in (await uninstalled.json() as object), false, "the rooms are never part of the answer");

  const [row] = await getDb().select({ deletedAt: agents.deletedAt }).from(agents).where(eq(agents.id, bot.agentId));
  assert.ok(row!.deletedAt, "the Bot went with the App");
  assert.deepEqual(events.filter((entry) => entry.event === "actor:invalidated"), [invalidated(bot.agentId, peerRoomId)]);
});

test("app bot uninstall: deleting the App sends actor:invalidated for its Bot to the rooms actor:updated reaches", async ({ app }) => {
  const suffix = randomUUID().slice(0, 8);
  const owner = await seedUser(`inv-appdel-${suffix}@slock.test`, `inv-appdel-${suffix}`);
  const home = await createServer("App Home", `inv-appdel-${suffix}`, owner.id);
  const { client, bot } = await seedAppBot(home.id, owner.id, suffix);
  const bystander = await createAgent(home.id, "inv-appdel-bystander", { runtime: "codex" });
  const { peerRoomId } = await seedAudience({ homeId: home.id, agentId: bot.agentId, bystanderId: bystander.id, createdByUserId: owner.id, prefix: `inv-del-${suffix}` });

  const events = installFakeIo(app.app);
  const token = await tokenForHuman(owner.email);
  const deleted = await fetch(`${app.baseUrl}/api/integrations/clients/${client.id}`, { method: "DELETE", headers: headers(token, home.id) });
  assert.equal(deleted.status, 200, await deleted.clone().text());

  const [row] = await getDb().select({ deletedAt: agents.deletedAt }).from(agents).where(eq(agents.id, bot.agentId));
  assert.ok(row!.deletedAt, "the Bot went with the App");
  assert.deepEqual(events.filter((entry) => entry.event === "actor:invalidated"), [invalidated(bot.agentId, peerRoomId)]);
});
