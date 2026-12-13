import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { JointChannelAccessChangedError, lockJointPostingAuthority } from "../lib/channelActorPermissions";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { getDb } from "../db/index";
import { oauthClientInstalls, serverAgentMembers, channelAgents, appBotBindings, jointChannels, jointChannelServers, messages } from "../db/schema";
import { asServerId } from "@botiverse/raft-shared";
import { ForwardPersistenceError, persistForwardBundle, type InternalForwardBundleMetadata } from "../services/attachmentForwardService";
import { buildForwardedBundleMetadata } from "../services/messageForwardService";
import { createMessage } from "../services/messageService";
import { createOAuthClient } from "../services/oauthService";
import { createManagedAppBot } from "../services/appBotIdentityService";
import { mintAgentCredential, MANAGED_APP_BOT_CAPABILITIES } from "../services/agentCredentialService";
import { addAgent, canAgentPostToChannel, createChannel, getOrCreateThreadForChannel } from "../services/channelService";
import { createServer, headers, installFakeIo, seedUser, fetchWithRetiredJointEntry } from "./channels.api.fixtures";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

test("a joined App Bot can send in a joint channel without ordinary server membership, but loses access on revocation", async ({ app }) => {
  const suffix = randomUUID().slice(0, 8);
  const hostOwner = await seedUser(`bot-joint-host-${suffix}@slock.test`, `bot-joint-host-${suffix}`);
  const targetOwner = await seedUser(`bot-joint-target-${suffix}@slock.test`, `bot-joint-target-${suffix}`);
  const host = await createServer("Bot joint host", `bot-joint-host-${suffix}`, hostOwner.id);
  const target = await createServer("Bot joint target", `bot-joint-target-${suffix}`, targetOwner.id);
  const hostToken = await tokenForHuman(hostOwner.email);
  const targetToken = await tokenForHuman(targetOwner.email);
  const channelName = `bot-joint-${suffix}`;
  const created = await fetchWithRetiredJointEntry(`${app.baseUrl}/api/channels`, {
    method: "POST", headers: headers(hostToken, host.id),
    body: JSON.stringify({ name: channelName, visibility: "joint", targetServerSlug: target.slug,
      invitedPeople: [`@${targetOwner.name}`] }),
  });
  assert.equal(created.status, 200);
  const hostChannel = await created.json() as { jointInvite: { id: string } };
  const accepted = await fetch(`${app.baseUrl}/api/channels/joint-invites/${hostChannel.jointInvite.id}/accept`, {
    method: "POST", headers: headers(targetToken, target.id),
  });
  assert.equal(accepted.status, 200);
  const targetChannel = await accepted.json() as { id: string };
  const client = await createOAuthClient({ serverId: target.id, createdByUserId: targetOwner.id,
    clientId: `bot-app-${suffix}`, name: "Joint Bot", enableBot: true });
  const db = getDb();
  const [install] = await db.insert(oauthClientInstalls).values({ serverId: target.id,
    clientId: client.client.id, installedByUserId: targetOwner.id, status: "active", botGrant: "granted" }).returning();
  const bot = await db.transaction(tx => createManagedAppBot(tx, { installId: install!.id, serverId: target.id }));
  await addAgent(targetChannel.id, bot.agentId);
  const credential = await mintAgentCredential({ agentId: bot.agentId, scopes: MANAGED_APP_BOT_CAPABILITIES,
    name: "joint-repro", issuedVia: "app", createdByUserId: null });
  installFakeIo(app.app);

  assert.equal(await canAgentPostToChannel(targetChannel.id, bot.agentId), true);
  assert.equal((await db.select().from(serverAgentMembers).where(and(
    eq(serverAgentMembers.serverId, target.id), eq(serverAgentMembers.agentId, bot.agentId),
  ))).length, 0);
  const send = () => fetch(`${app.baseUrl}/internal/agent-api/v2/send`, {
    method: "POST", headers: { Authorization: `Bearer ${credential.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ target: `#${channelName}`, content: "App Bot joint test", idempotencyKey: `test-${suffix}` }),
  });
  const first = await send();
  assert.equal(first.status, 200, JSON.stringify(await first.json()));
  // Replays do not invent another membership or bypass the commit check.
  const replay = await send();
  assert.equal(replay.status, 200);
  const check = () => db.transaction(tx => lockJointPostingAuthority(targetChannel.id, "agent", bot.agentId, tx));
  // The directory (`raft server info`, what an App reads to find a channel by
  // name) lists the joint channel exactly when the bot may post there.
  const listed = async () => {
    const res = await fetch(`${app.baseUrl}/internal/agent-api/server`, { headers: { Authorization: `Bearer ${credential.apiKey}` } });
    assert.equal(res.status, 200);
    const body = await res.json() as { channels: Array<{ name: string; type: string; joined: boolean }> };
    return body.channels.find((channel) => channel.name === channelName);
  };
  await check();
  assert.deepEqual(await listed().then((channel) => channel && { type: channel.type, joined: channel.joined }), { type: "joint", joined: true });
  await db.update(oauthClientInstalls).set({ botGrant: "revoked" }).where(eq(oauthClientInstalls.id, install!.id));
  await assert.rejects(check(), JointChannelAccessChangedError);
  await db.update(oauthClientInstalls).set({ botGrant: "granted" }).where(eq(oauthClientInstalls.id, install!.id));
  await db.update(appBotBindings).set({ state: "disabled" }).where(eq(appBotBindings.agentId, bot.agentId));
  await assert.rejects(check(), JointChannelAccessChangedError);
  await db.update(appBotBindings).set({ state: "active" }).where(eq(appBotBindings.agentId, bot.agentId));
  await check();
  await db.delete(channelAgents).where(and(eq(channelAgents.channelId, targetChannel.id), eq(channelAgents.agentId, bot.agentId)));
  await assert.rejects(check(), JointChannelAccessChangedError);
  assert.equal(await listed(), undefined);
});

test("a joined App Bot forwards from a joint thread; once out of the entry it is refused at commit as source_not_member", async ({ app }) => {
  const suffix = randomUUID().slice(0, 8);
  const hostOwner = await seedUser(`bot-jfwd-host-${suffix}@slock.test`, `bot-jfwd-host-${suffix}`);
  const targetOwner = await seedUser(`bot-jfwd-target-${suffix}@slock.test`, `bot-jfwd-target-${suffix}`);
  const host = await createServer("Bot joint forward host", `bot-jfwd-host-${suffix}`, hostOwner.id);
  const target = await createServer("Bot joint forward target", `bot-jfwd-target-${suffix}`, targetOwner.id);
  const hostToken = await tokenForHuman(hostOwner.email);
  const targetToken = await tokenForHuman(targetOwner.email);
  const channelName = `bot-jfwd-${suffix}`;
  const created = await fetchWithRetiredJointEntry(`${app.baseUrl}/api/channels`, {
    method: "POST", headers: headers(hostToken, host.id),
    body: JSON.stringify({ name: channelName, visibility: "joint", targetServerSlug: target.slug,
      invitedPeople: [`@${targetOwner.name}`] }),
  });
  assert.equal(created.status, 200);
  const hostChannel = await created.json() as { jointInvite: { id: string } };
  const accepted = await fetch(`${app.baseUrl}/api/channels/joint-invites/${hostChannel.jointInvite.id}/accept`, {
    method: "POST", headers: headers(targetToken, target.id),
  });
  assert.equal(accepted.status, 200);
  const targetChannel = await accepted.json() as { id: string };
  const client = await createOAuthClient({ serverId: target.id, createdByUserId: targetOwner.id,
    clientId: `bot-jfwd-app-${suffix}`, name: "Joint Forward Bot", enableBot: true });
  const db = getDb();
  const [install] = await db.insert(oauthClientInstalls).values({ serverId: target.id,
    clientId: client.client.id, installedByUserId: targetOwner.id, status: "active", botGrant: "granted" }).returning();
  const bot = await db.transaction(tx => createManagedAppBot(tx, { installId: install!.id, serverId: target.id }));
  await addAgent(targetChannel.id, bot.agentId);
  const credential = await mintAgentCredential({ agentId: bot.agentId, scopes: MANAGED_APP_BOT_CAPABILITIES,
    name: "joint-forward", issuedVia: "app", createdByUserId: null });
  installFakeIo(app.app);

  // A thread in the joint, its reply forwarded into an ordinary channel the
  // bot is in (into the joint channel itself, the destination's
  // lockJointPostingAuthority would already admit the shared entry).
  const elsewhere = await createChannel(target.id, `bot-jfwd-elsewhere-${suffix}`);
  await addAgent(elsewhere.id, bot.agentId);
  const [joint] = await db.select({ canonicalChannelId: jointChannels.canonicalChannelId }).from(jointChannelServers)
    .innerJoin(jointChannels, eq(jointChannels.id, jointChannelServers.jointChannelId))
    .where(eq(jointChannelServers.localChannelId, targetChannel.id));
  const root = await createMessage(joint!.canonicalChannelId, "user", targetOwner.id, "joint plan");
  const thread = await getOrCreateThreadForChannel(targetChannel.id, root.id, targetOwner.id, "user");
  const reply = await createMessage(thread.canonicalThreadChannelId, "user", targetOwner.id, "joint reply");
  const forwarded = await fetch(`${app.baseUrl}/internal/agent-api/messages/forward`, {
    method: "POST", headers: { Authorization: `Bearer ${credential.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [reply.id], targets: [`#${elsewhere.name}`], requestId: randomUUID() }),
  });
  const forwardBody = await forwarded.json() as { results?: Array<{ status: string }> };
  assert.equal(forwarded.status, 200, JSON.stringify(forwardBody));
  assert.deepEqual(forwardBody.results?.map((result) => result.status), ["sent"], JSON.stringify(forwardBody));
  const sentBefore = (await db.select().from(messages).where(eq(messages.channelId, elsewhere.id))).length;

  // Out of the joint entry after the pre-flight: refused at commit, nothing written.
  const serverId = asServerId(target.id);
  const metadata = await buildForwardedBundleMetadata({ serverId, forwarderAgentId: bot.agentId, sourceMessageIds: [reply.id] });
  await db.delete(channelAgents).where(and(eq(channelAgents.channelId, targetChannel.id), eq(channelAgents.agentId, bot.agentId)));
  await assert.rejects(
    () => persistForwardBundle({
      destinationStorageChannelId: elsewhere.id,
      destinationRequestChannelId: elsewhere.id,
      senderType: "agent",
      senderId: bot.agentId,
      content: "Should fail joint source fence",
      randomId: `bot-jfwd-${randomUUID()}`,
      sourceMessageIds: [reply.id],
      requestServerId: serverId,
      metadata: { ...metadata, destinationTargetId: elsewhere.id } as InternalForwardBundleMetadata,
    }),
    (err: unknown) => err instanceof ForwardPersistenceError && err.code === "authority_changed" && err.reason === "source_not_member",
  );
  assert.equal((await db.select().from(messages).where(eq(messages.channelId, elsewhere.id))).length, sentBefore);
});
