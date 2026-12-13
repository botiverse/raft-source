/**
 * An App bot's earlier handle still reaches it (#proj-apps:#160): after its
 * App's client id changed and the bot's handle followed, an agent's
 * `dm:@<old handle>` opens or finds the DM with the bot, and a person's
 * `@<old handle>` in a channel mentions the bot. Old messages keep their
 * mention rows by id, so they need nothing.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { getDb } from "../db/index";
import { channelAgents, channels, messageMentions, messages, oauthClientInstalls } from "../db/schema";
import { mintAgentCredential } from "../services/agentCredentialService";
import { createAgent } from "../services/agentService";
import { createManagedAppBot } from "../services/appBotIdentityService";
import { addHuman, createChannel } from "../services/channelService";
import { drainMarketplaceReviewOutboxApp } from "../services/marketplaceReviewOutbox";
import { createOAuthClient } from "../services/oauthService";
import { renameOAuthClientKey } from "../services/oauthClientKeys";
import { accessTokenForTest } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import type { createSeed } from "../test/integration/seed";

const test = createApiTest();

async function renamedBot(seed: ReturnType<typeof createSeed>) {
  const db = getDb();
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const oldKey = `vault-${randomUUID().slice(0, 8)}`;
  const newKey = `secrets-${randomUUID().slice(0, 8)}`;
  const { client } = await createOAuthClient({ serverId: server.id, createdByUserId: owner.id, clientId: oldKey, name: "Vault", enableBot: true });
  const [install] = await db.insert(oauthClientInstalls)
    .values({ serverId: server.id, clientId: client.id, installedByUserId: owner.id, status: "active", botGrant: "granted" })
    .returning();
  const bot = await db.transaction((tx) => createManagedAppBot(tx, { installId: install!.id, serverId: server.id }));
  await db.transaction((tx) => renameOAuthClientKey(tx, { clientId: client.id, newKey, actor: { type: "human", id: owner.id } }));
  await drainMarketplaceReviewOutboxApp({ clientId: client.id, sinks: { async appBotRemoved() {}, permissionUpdatesChanged() {} } });
  return { owner, server, oldKey, newKey, botId: bot.agentId };
}

async function agentPost(baseUrl: string, apiKey: string, path: string, body: unknown) {
  const res = await fetch(`${baseUrl}/internal/agent-api/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

test("an agent's dm:@<old handle> reaches the bot's DM", async ({ app, seed }) => {
  const { server, oldKey, botId } = await renamedBot(seed);
  const agent = await createAgent(server.id, `sender-${randomUUID().slice(0, 6)}`, { runtime: "claude" });
  const { apiKey } = await mintAgentCredential({ agentId: agent.id, scopes: ["send", "read"], name: "old-handle", issuedVia: "computer", createdByUserId: null });

  const sent = await agentPost(app.baseUrl, apiKey, "send", { target: `dm:@${oldKey}`, content: "still there?" });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const [message] = await getDb().select({ channelId: messages.channelId }).from(messages).where(eq(messages.id, sent.body.messageId as string));
  const members = await getDb().select({ agentId: channelAgents.agentId }).from(channelAgents).where(eq(channelAgents.channelId, message!.channelId));
  assert.deepEqual(members.map((row) => row.agentId).sort(), [agent.id, botId].sort());
  const [channel] = await getDb().select({ type: channels.type }).from(channels).where(eq(channels.id, message!.channelId));
  assert.equal(channel?.type, "dm");

  // The existing DM is found again by the old handle.
  const again = await agentPost(app.baseUrl, apiKey, "send", { target: `dm:@${oldKey}`, content: "again" });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  const [second] = await getDb().select({ channelId: messages.channelId }).from(messages).where(eq(messages.id, again.body.messageId as string));
  assert.equal(second?.channelId, message!.channelId);
});

test("a person's @<old handle> in a channel mentions the bot", async ({ app, seed }) => {
  const { owner, server, oldKey, botId } = await renamedBot(seed);
  const channel = await createChannel(server.id, `general-${randomUUID().slice(0, 6)}`);
  await addHuman(channel.id, owner.id);

  const res = await fetch(`${app.baseUrl}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${await accessTokenForTest(owner.id)}`, "X-Server-Id": server.id },
    body: JSON.stringify({ channelId: channel.id, content: `@${oldKey} rotate the key` }),
  });
  const body = await res.json() as { message?: { id: string } };
  assert.equal(res.status, 200, JSON.stringify(body));
  const mentions = await getDb().select({ targetType: messageMentions.targetType, targetId: messageMentions.targetId, handle: messageMentions.handleAtSendTime })
    .from(messageMentions)
    .where(and(eq(messageMentions.messageId, body.message!.id)));
  // A mention fact by id, as for any non-member agent named in a public channel.
  assert.deepEqual(mentions, [{ targetType: "agent", targetId: botId, handle: oldKey }]);
});
