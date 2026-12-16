// Feishu inbound (F4; design "飞书 bridge MVP" 4.1, 4.3, 4.4, 6; 8.3 F4
// must-tests; peng and Tenny in #botiverse-raft-IM-bridge:#72). Every case
// starts from a callback signed and encrypted the way Feishu sends it, through
// the real F3 handler, and runs the real inbound runtime (the Feishu inbox
// worker and the shared inbound worker's Feishu loop) to a Raft message.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";


import {
  agents,
  appBotBindings,
  attachmentObjects,
  attachments,
  channelAgents,
  channels,
  externalActorProjections,
  externalAttachmentAssets,
  externalAttachmentMessageFacts,
  externalAttachmentTransferJobs,
  featureFlags,
  externalAppInstalls,
  externalChannelBindings,
  externalInboundEvents,
  externalMessageLinks,
  feishuIngressEvents,
  feishuThreadRootWaits,
  messageMentions,
  messages,
  oauthClientInstalls,
  threadFollows,
} from "../db/schema";
import { feishuTestCipher } from "../test/feishuBridgeFixture";
import { createFeishuInboundHarness, type FeishuInboundHarness, setFeishuInboundFilesFlag } from "../test/feishuBridgeInboundFixture";
import { createFeishuInboundRuntime } from "./feishuBridgeInboundRuntime";
import { pruneFeishuIngress } from "./feishuBridgeIngressRetention";
import { dbTest as test } from "../test/integration/dbTest";
import { __setExternalInboundEventRowLockHookForTests, processExternalInboundEventOnce } from "./externalInboundWorkerService";
import { referenceAgentInboxChain } from "../test/agentInboxChainReference";
import { getOrCreateThread } from "./channelService";
import { deliverExternalInboundCommittedMessageToAgents } from "./messageService";
import { createOAuthClient } from "./oauthService";
import { resetFeishuCredentialRateLimitForTests } from "./feishuBridgeCredentialRateLimit";
import { createFakeFeishuServer, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import {
  createFeishuInboundWorker,
  FEISHU_BOT_REMOVED_NOTICE,
  FEISHU_INGRESS_MAX_ATTEMPTS,
  FEISHU_BOT_RESTORED_NOTICE,
  FEISHU_CHAT_DISBANDED_NOTICE,
} from "./feishuBridgeInboundWorker";
import { FEISHU_MAX_INBOUND_CONTENT_BYTES } from "./feishuBridgeInboundRender";
import { FEISHU_THREAD_ROOT_WAIT_MS } from "./feishuBridgeThreadRootWaits";
import { FEISHU_THREAD_ROOT_MISSING_NOTICE } from "./feishuInboundRenderer";
import {
  type ExternalAttachmentAuthority,
  INBOUND_ATTACHMENT_MIN_ATTEMPTS,
  INBOUND_ATTACHMENT_RETRY_WINDOW_MS,
} from "./externalAttachmentProviderAdapter";
import { feishuBridgeMissingScopes } from "./feishuBridgeMissingScopes";
import { processExternalInboundAttachmentOnce } from "./externalInboundAttachmentWorkerService";
import {
  createFeishuInboundAttachmentAdapter,
  createFeishuInboundAttachmentWorkerDependencies,
  createFeishuStoredInboundFileResolver,
  FeishuInboundAttachmentError,
} from "./feishuInboundAttachmentAdapter";
import type { FeishuOpenApi } from "./feishuBridgeOpenApi";
import type { StorageBackend } from "./storageService";

const CHAT = "oc_inbound01";
const OTHER_CHAT = "oc_inbound02";
const ALICE = "ou_alice0001";
const BOB = "ou_bob00001";

let fake: FakeFeishuServer;
beforeEach(async () => {
  fake = await createFakeFeishuServer();
  for (const chatId of [CHAT, OTHER_CHAT]) {
    fake.addChat({ chatId, name: `Group ${chatId}`, external: false, chatType: "private", chatMode: "group", members: [] });
  }
  resetFeishuCredentialRateLimitForTests();
});
afterEach(async () => {
  await fake.close();
});

const om = () => `om_${randomUUID().replace(/-/gu, "")}`;

function text(h: FeishuInboundHarness, input: {
  messageId?: string; text: string; rootId?: string; senderOpenId?: string; senderTenantKey?: string; eventId?: string;
  mentions?: Array<{ key: string; openId: string; name: string }>;
}) {
  return h.sender.messageReceived({
    messageId: input.messageId ?? om(),
    chatId: h.chatId,
    senderOpenId: input.senderOpenId ?? ALICE,
    content: { text: input.text },
    ...(input.rootId ? { rootId: input.rootId } : {}),
    ...(input.mentions ? { mentions: input.mentions } : {}),
    ...(input.senderTenantKey ? { senderTenantKey: input.senderTenantKey } : {}),
  }, input.eventId ? { eventId: input.eventId } : {});
}

async function channelMessages(h: FeishuInboundHarness, channelId = h.channelId) {
  return h.db.select().from(messages).where(and(eq(messages.channelId, channelId), eq(messages.senderType, "external_projection")))
    .orderBy(asc(messages.seq));
}

async function linkOf(h: FeishuInboundHarness, providerMessageId: string) {
  const rows = await h.db.select().from(externalMessageLinks).where(and(
    eq(externalMessageLinks.provider, "feishu"),
    eq(externalMessageLinks.providerMessageId, providerMessageId),
  ));
  assert.ok(rows.length <= 1, "one link per Feishu message");
  return rows[0] ?? null;
}

/** The Raft thread a message was committed into (null: top-level in the bound channel). */
async function threadOf(h: FeishuInboundHarness, messageId: string): Promise<string | null> {
  const [message] = await h.db.select({ channelId: messages.channelId }).from(messages).where(eq(messages.id, messageId));
  const [channel] = await h.db.select().from(channels).where(eq(channels.id, message!.channelId));
  return channel!.type === "thread" ? channel!.parentMessageId : null;
}

test("a Feishu text message, from F3's real ciphertext to a Raft message by an external member; the stored bodies are erased", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const messageId = om();
  assert.equal((await h.deliver(text(h, { messageId, text: "hello from feishu" }))).outcome, "accepted");
  await h.drain();

  const [message] = await channelMessages(h);
  assert.ok(message, "the message is in the bound channel");
  assert.equal(message.content, "hello from feishu");
  assert.deepEqual(h.committed, [message.id]);
  const link = await linkOf(h, messageId);
  assert.equal(link?.raftMessageId, message.id);
  assert.equal(link?.firstDirection, "provider_inbound");
  // The author is this tenant's external member (6.1: open_id), never a Raft user or Agent.
  const [actor] = await db.select().from(externalActorProjections).where(eq(externalActorProjections.externalActorId, ALICE));
  assert.equal(actor?.provider, "feishu");
  assert.equal(actor?.workspaceId, fake.app.tenantKey);
  assert.equal(actor?.displayName, "飞书用户");
  // 6.4: the inbox row and the shared event keep no body once committed.
  const [ingress] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, messageId));
  assert.equal(ingress?.state, "handed_off");
  assert.equal(ingress?.encryptedPayload, null);
  const [shared] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.id, ingress!.materializedInboundEventId!));
  assert.equal(shared?.status, "committed");
  assert.equal(shared?.payloadSchemaVersion, 5);
  assert.equal(shared?.encryptedPayload, null);
  assert.equal(shared?.committedMessageId, message.id);
});

test("4.1: a lost acknowledgement (same event_id again) and a re-push under a new event_id each leave one Raft message", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const messageId = om();
  const eventId = randomUUID().replace(/-/gu, "");
  assert.equal((await h.deliver(text(h, { messageId, eventId, text: "once" }))).outcome, "accepted");
  await h.drain();
  assert.equal((await h.deliver(text(h, { messageId, eventId, text: "once" }))).outcome, "duplicate");
  assert.equal((await h.deliver(text(h, { messageId, text: "once" }))).outcome, "duplicate");
  await h.drain();
  assert.equal((await channelMessages(h)).length, 1);
  assert.equal(h.committed.length, 1, "notified once");
  assert.equal((await db.select().from(feishuIngressEvents)).length, 1);
});

test("4.1 cross-pair: a message queued while its pair is removed and the group re-paired to another channel never reaches the new channel", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const queued = om();
  const handedOff = om();
  // One handed off to the shared queue but not committed, one still in the inbox.
  await h.deliver(text(h, { messageId: handedOff, text: "handed off" }));
  const worker = createFeishuInboundWorker({ db, cipher: h.runtime.cipher, environment: "test", leaseOwner: "only-inbox", now: h.now });
  assert.equal((await worker.processOnce()).kind, "handed_off");
  await h.deliver(text(h, { messageId: queued, text: "queued" }));

  const as = { serverId: h.serverId, requestingUserId: h.ownerId };
  const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, h.bindingId));
  await h.runtime.controlPlane.unpair({ ...as, bindingId: h.bindingId, expectedBindingEpoch: binding!.bindingEpoch });
  const otherChannel = await seed.channel({ server: { id: h.serverId } as never, members: [] });
  await h.runtime.controlPlane.pair({ ...as, raftChannelId: otherChannel.id, feishuChatId: CHAT });
  const [newBinding] = await db.select().from(externalChannelBindings).where(and(
    eq(externalChannelBindings.channelId, otherChannel.id), eq(externalChannelBindings.providerConversationId, CHAT)));
  await db.update(externalChannelBindings).set({ state: "active", stateReason: null, bindingEpoch: newBinding!.bindingEpoch + 1 })
    .where(eq(externalChannelBindings.id, newBinding!.id));
  await h.drain();

  assert.equal((await channelMessages(h, otherChannel.id)).length, 0, "nothing lands in the new channel");
  assert.equal((await channelMessages(h)).length, 0, "nor in the old one");
  const ingressRows = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, queued));
  assert.equal(ingressRows[0]?.state, "discarded");
  assert.equal(ingressRows[0]?.outcomeReason, "binding_changed");
  const [shared] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, handedOff));
  assert.equal(shared?.status, "revoked");
  assert.equal(shared?.outcomeReason, "binding_changed");
  assert.equal(shared?.encryptedPayload, null);
});

test("4.1 cross-install: after a reconnect (connection epoch +1) the old install's queued messages are discarded", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const messageId = om();
  await h.deliver(text(h, { messageId, text: "before reinstall" }));
  const [install] = await db.select().from(externalAppInstalls).where(eq(externalAppInstalls.registrationId, h.registrationId));
  await db.update(externalAppInstalls).set({ connectionEpoch: install!.connectionEpoch + 1 }).where(eq(externalAppInstalls.id, install!.id));
  await h.drain();
  assert.equal((await channelMessages(h)).length, 0);
  const [row] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, messageId));
  assert.equal(row?.state, "discarded");
  assert.equal(row?.outcomeReason, "binding_changed");
});

test("order: one chat's messages commit in the order received; a reply waiting for its root holds back neither later roots nor standalone messages", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const root = om();
  const first = om();
  const reply = om();
  const standalone = om();
  await h.deliver(text(h, { messageId: first, text: "first" }));
  await h.deliver(text(h, { messageId: reply, text: "the reply", rootId: root }));
  await h.deliver(text(h, { messageId: standalone, text: "standalone" }));
  await h.drain();
  assert.deepEqual((await channelMessages(h)).map((m) => m.content), ["first", "standalone"]);
  const [wait] = await db.select().from(feishuThreadRootWaits);
  assert.equal(wait?.state, "waiting");

  await h.deliver(text(h, { messageId: root, text: "the root" }));
  await h.drain();
  const top = await channelMessages(h);
  assert.deepEqual(top.map((m) => m.content), ["first", "standalone", "the root"]);
  const replyLink = await linkOf(h, reply);
  const rootLink = await linkOf(h, root);
  assert.equal(await threadOf(h, replyLink!.raftMessageId), rootLink!.raftMessageId, "the reply is in its root's thread");
  const [settled] = await db.select().from(feishuThreadRootWaits);
  assert.equal(settled?.state, "root_linked");
  assert.ok(settled?.deliveredAt);
});

test("THREAD: reply arrives, the worker restarts, the root arrives: exactly one reply, in the original thread", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const root = om();
  const reply = om();
  await h.deliver(text(h, { messageId: reply, text: "early reply", rootId: root }));
  await h.drain();
  h.restart();
  await h.deliver(text(h, { messageId: root, text: "late root" }));
  await h.drain();
  h.restart();
  await h.drain();
  const replies = await db.select().from(messages).where(eq(messages.content, "early reply"));
  assert.equal(replies.length, 1);
  assert.equal(await threadOf(h, replies[0]!.id), (await linkOf(h, root))!.raftMessageId);
  assert.equal(h.committed.length, 2, "two messages, each committed once");
});

test("THREAD: 10 minutes without the root, the reply commits top-level with the notice; a root that comes later makes no second reply", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  await h.addAgent("Helper");
  const root = om();
  const reply = om();
  await h.deliver(text(h, { messageId: reply, text: "orphan reply @Helper @_user_1", rootId: root,
    mentions: [{ key: "@_user_1", openId: fake.app.botOpenId, name: "Raft" }] }));
  await h.drain();
  assert.equal((await channelMessages(h)).length, 0, "waiting");
  h.advance(FEISHU_THREAD_ROOT_WAIT_MS - 1_000);
  await h.drain();
  assert.equal((await channelMessages(h)).length, 0, "still waiting before the deadline");
  h.advance(2_000);
  await h.drain();
  const [top] = await channelMessages(h);
  assert.equal(top?.content, `${FEISHU_THREAD_ROOT_MISSING_NOTICE}\n\norphan reply @Helper @Raft`);
  assert.equal(await threadOf(h, top!.id), null, "top-level");
  assert.deepEqual(await db.select().from(messageMentions).where(eq(messageMentions.messageId, top!.id)), [],
    "a reply committed late, top-level, wakes nobody, by a typed @Agent or by an @ of the bot (peng #72, #81)");
  const [wait] = await db.select().from(feishuThreadRootWaits);
  assert.equal(wait?.state, "timed_out");
  assert.ok(wait?.deliveredAt);

  await h.deliver(text(h, { messageId: root, text: "root, too late" }));
  await h.drain();
  assert.equal((await db.select().from(messages).where(eq(messages.content, `${FEISHU_THREAD_ROOT_MISSING_NOTICE}\n\norphan reply @Helper @Raft`))).length, 1);
  assert.equal((await db.select().from(messages).where(eq(messages.content, "orphan reply @Helper @Raft"))).length, 0, "no second reply in the thread");
  assert.deepEqual((await channelMessages(h)).map((m) => m.content), [`${FEISHU_THREAD_ROOT_MISSING_NOTICE}\n\norphan reply @Helper @Raft`, "root, too late"]);
});

test("@: a picked member is written @名字; a typed @Agent name that matches one Agent wakes it once; an ambiguous one and @所有人 wake nobody; a re-push notifies no one again", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const helper = await h.addAgent("Helper");
  await h.addAgent("Twin");
  await h.addAgent("twin");
  const picked = om();
  await h.deliver(text(h, {
    messageId: picked,
    text: "@_user_1 and @_all, please @Helper look; @TWIN too",
    mentions: [
      { key: "@_user_1", openId: BOB, name: "Bob \"@Helper\" Li" },
      { key: "@_all", openId: "all", name: "所有人" },
    ],
  }));
  await h.drain();
  const [message] = await channelMessages(h);
  assert.ok(message);
  // Bob's name is someone else's text: it loses its `@` and quotes (Tenny #72), and a name with a space is marked
  // with its source (#82), so nothing breaks out of the label.
  assert.equal(message.content, "@Bob Helper Li（飞书） and @所有人, please @Helper look; @TWIN too");
  const mentions = await db.select().from(messageMentions).where(eq(messageMentions.messageId, message.id));
  assert.deepEqual(mentions.map((m) => [m.targetType, m.targetId, m.notifiableAtSend]), [["agent", helper, true]],
    "only the typed, unique @Helper: not Bob's label, not the ambiguous @TWIN, no @everyone");
  // The member's name Feishu sent refreshes the external member.
  const [bob] = await db.select().from(externalActorProjections).where(eq(externalActorProjections.externalActorId, BOB));
  assert.equal(bob?.displayName, "Bob \"@Helper\" Li");

  await h.deliver(text(h, { messageId: picked, text: "@_user_1 and @_all, please @Helper look; @TWIN too" }));
  await h.drain();
  assert.equal(h.committed.length, 1);
  assert.equal((await db.select().from(messageMentions)).length, 1);
});

test("peng #17974: a paired, enabled #all: an @ of the bot wakes the server's agents (#all's audience, not channel_agents rows), each delivered once as mentioned", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, pairAllChannel: true });
  const [channel] = await db.select().from(channels).where(eq(channels.id, h.channelId));
  assert.deepEqual([channel!.name, channel!.type], ["all", "channel"]);
  const [first] = await db.insert(agents).values({ serverId: channel!.serverId, name: "First", runtime: "codex" }).returning();
  const [second] = await db.insert(agents).values({ serverId: channel!.serverId, name: "Second", runtime: "codex" }).returning();
  assert.equal((await db.select().from(channelAgents).where(eq(channelAgents.channelId, h.channelId))).length, 0, "no channel_agents rows");
  await h.deliver(text(h, { text: "@_user_1 hello", mentions: [{ key: "@_user_1", openId: fake.app.botOpenId, name: "Bridge" }] }));
  await h.drain();
  const committed = h.committed.at(-1)!;
  const rows = await db.select().from(messageMentions).where(eq(messageMentions.messageId, committed));
  assert.deepEqual(rows.map((row) => row.targetId).sort(), [first!.id, second!.id].sort());
  const deliveries: Array<{ agentId: string; mentioned: boolean }> = [];
  await deliverExternalInboundCommittedMessageToAgents({
    deliverMessage: async (agentId: string, payload: { mentioned?: boolean }) => {
      deliveries.push({ agentId, mentioned: payload.mentioned === true });
      return { status: "delivered" as const };
    },
  } as unknown as Parameters<typeof deliverExternalInboundCommittedMessageToAgents>[0], committed);
  assert.deepEqual(deliveries.sort((a, b) => a.agentId.localeCompare(b.agentId)),
    [{ agentId: first!.id, mentioned: true }, { agentId: second!.id, mentioned: true }].sort((a, b) => a.agentId.localeCompare(b.agentId)));
});

test("peng #17974: a channel's Raft App Bot is woken by the bridge bot's @ only while its App binding is active: removed, it is left out; enabled again, it is back", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const helper = await h.addAgent("Helper");
  const { client } = await createOAuthClient({ serverId: h.serverId, createdByUserId: h.ownerId, name: "Bridge Bot App", enableBot: true });
  const [install] = await db.insert(oauthClientInstalls).values({
    serverId: h.serverId, clientId: client.id, installedByUserId: h.ownerId, status: "active", botGrant: "granted",
  }).returning();
  const [bot] = await db.insert(agents).values({
    serverId: h.serverId, name: "appbot", runtime: "external", status: "active", managedByAppInstallId: install!.id,
  }).returning();
  await db.insert(appBotBindings).values({ installId: install!.id, serverId: h.serverId, agentId: bot!.id, handle: "appbot", state: "active" });
  await db.insert(channelAgents).values({ channelId: h.channelId, agentId: bot!.id });
  const atBot = async () => {
    await h.deliver(text(h, { text: "@_user_1 hello", mentions: [{ key: "@_user_1", openId: fake.app.botOpenId, name: "Bridge" }] }));
    await h.drain();
    return (await db.select().from(messageMentions).where(eq(messageMentions.messageId, h.committed.at(-1)!))).map((row) => row.targetId).sort();
  };
  assert.deepEqual(await atBot(), [helper, bot!.id].sort(), "an active App Bot member is woken");
  await db.update(appBotBindings).set({ state: "disabled" }).where(eq(appBotBindings.agentId, bot!.id));
  assert.equal((await db.select().from(channelAgents).where(and(eq(channelAgents.channelId, h.channelId), eq(channelAgents.agentId, bot!.id)))).length, 1,
    "its channel row stays");
  assert.deepEqual(await atBot(), [helper], "a removed App Bot is not");
  await db.update(appBotBindings).set({ state: "active" }).where(eq(appBotBindings.agentId, bot!.id));
  assert.deepEqual(await atBot(), [helper, bot!.id].sort(), "enabled again, it is back");
});

test("peng #17974: a post's bot @ counts only in the locale Raft stores: an @ only in the other translation wakes nobody; in the stored one it wakes", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  await h.addAgent("Helper");
  await h.addAgent("Bystander");
  const post = (content: Record<string, unknown>) => h.sender.messageReceived({
    messageId: om(), chatId: h.chatId, senderOpenId: ALICE, messageType: "post", content,
    mentions: [{ key: "@_user_1", openId: fake.app.botOpenId, name: "Bridge" }],
  });
  await h.deliver(post({
    zh_cn: { title: "", content: [[{ tag: "text", text: "早上好" }]] },
    en_us: { title: "", content: [[{ tag: "at", user_id: "@_user_1", user_name: "Bridge" }, { tag: "text", text: " good morning" }]] },
  }));
  await h.drain();
  const other = h.committed.at(-1)!;
  const [stored] = await db.select().from(messages).where(eq(messages.id, other));
  assert.equal(stored!.content, "早上好");
  assert.deepEqual(await db.select().from(messageMentions).where(eq(messageMentions.messageId, other)), []);
  await h.deliver(post({
    zh_cn: { title: "", content: [[{ tag: "at", user_id: "@_user_1", user_name: "Bridge" }, { tag: "text", text: " 早上好" }]] },
    en_us: { title: "", content: [[{ tag: "text", text: "good morning" }]] },
  }));
  await h.drain();
  const own = h.committed.at(-1)!;
  assert.equal((await db.select().from(messageMentions).where(eq(messageMentions.messageId, own))).length, 2);
});

test("#81 (Slack parity): an @ of the app's bot wakes every Agent of the bound channel once, even a bot named like one Agent; @所有人 still wakes nobody", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const helper = await h.addAgent("Helper");
  const bystander = await h.addAgent("Bystander");
  const deliveries: Array<{ agentId: string; mentioned: boolean }> = [];
  const orchestrator = {
    deliverMessage: async (agentId: string, payload: { mentioned?: boolean }) => {
      deliveries.push({ agentId, mentioned: payload.mentioned === true });
      return { status: "delivered" as const };
    },
  } as unknown as Parameters<typeof deliverExternalInboundCommittedMessageToAgents>[0];
  const mentionsOf = async (messageId: string) => (await db.select().from(messageMentions)
    .where(eq(messageMentions.messageId, messageId)))
    .map((m) => [m.targetType, m.targetId, m.handleAtSendTime, m.notifiableAtSend])
    .sort((a, b) => String(a[1]).localeCompare(String(b[1])));

  // The bot is named "Helper": its @ stays `@Helper` in the body and addresses the channel's Agents, not only Helper.
  await h.deliver(text(h, {
    text: "@_user_1 please look",
    mentions: [{ key: "@_user_1", openId: fake.app.botOpenId, name: "Helper" }],
  }));
  await h.drain();
  const botMention = h.committed.at(-1)!;
  const [message] = await db.select().from(messages).where(eq(messages.id, botMention));
  assert.equal(message!.content, "@Helper please look");
  assert.deepEqual(await mentionsOf(botMention), [
    ["agent", helper, fake.app.botOpenId, true],
    ["agent", bystander, fake.app.botOpenId, true],
  ].sort((a, b) => String(a[1]).localeCompare(String(b[1]))));
  await deliverExternalInboundCommittedMessageToAgents(orchestrator, botMention);
  assert.deepEqual(deliveries.sort((a, b) => a.agentId.localeCompare(b.agentId)),
    [{ agentId: helper, mentioned: true }, { agentId: bystander, mentioned: true }].sort((a, b) => a.agentId.localeCompare(b.agentId)));

  // The bot and a typed @Helper in one message: one mention row per Agent.
  await h.deliver(text(h, {
    text: "@_user_1 and @Helper",
    mentions: [{ key: "@_user_1", openId: fake.app.botOpenId, name: "Raft" }],
  }));
  await h.drain();
  const both = await mentionsOf(h.committed.at(-1)!);
  assert.deepEqual(both.map((row) => row[1]).sort(), [helper, bystander].sort());

  // @所有人 alone wakes nobody.
  deliveries.length = 0;
  await h.deliver(text(h, { text: "@_all hi", mentions: [{ key: "@_all", openId: "all", name: "所有人" }] }));
  await h.drain();
  const all = h.committed.at(-1)!;
  assert.deepEqual(await mentionsOf(all), []);
  await deliverExternalInboundCommittedMessageToAgents(orchestrator, all);
  assert.deepEqual(deliveries, []);
});

test("#81: `@机器人 Kirby 帮我看下` wakes only Kirby (handle or display name, right after the bot @); a bare @, a name elsewhere or a name two Agents share wakes every Agent", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const kirby = await h.addAgent("Kirby");
  const helper = await h.addAgent("helper-bot");
  const bystander = await h.addAgent("Bystander");
  await db.update(agents).set({ displayName: "小助手" }).where(eq(agents.id, helper));
  const deliveries: string[] = [];
  const orchestrator = {
    deliverMessage: async (agentId: string, payload: { mentioned?: boolean }) => {
      if (payload.mentioned === true) deliveries.push(agentId);
      return { status: "delivered" as const };
    },
  } as unknown as Parameters<typeof deliverExternalInboundCommittedMessageToAgents>[0];
  const woken = async (body: string) => {
    await h.deliver(text(h, { text: body, mentions: [{ key: "@_user_1", openId: fake.app.botOpenId, name: "Raft 小助手" }] }));
    await h.drain();
    const messageId = h.committed.at(-1)!;
    const rows = (await db.select().from(messageMentions).where(eq(messageMentions.messageId, messageId)))
      .map((row) => row.targetId).sort();
    deliveries.length = 0;
    await deliverExternalInboundCommittedMessageToAgents(orchestrator, messageId);
    assert.deepEqual([...deliveries].sort(), rows, "delivered as mentioned to exactly the rows");
    return rows;
  };
  const every = [kirby, helper, bystander].sort();

  assert.deepEqual(await woken("@_user_1 Kirby 帮我看下"), [kirby]);
  assert.deepEqual(await woken("@_user_1 kirby"), [kirby], "case");
  assert.deepEqual(await woken("@_user_1 小助手帮我看下"), [helper], "a Chinese display name, no space after it");
  assert.deepEqual(await woken("@_user_1 @Kirby 看下"), [kirby], "a typed @ right after the bot @");
  assert.deepEqual(await woken("@_user_1 帮我看下"), every, "no name: every Agent");
  assert.deepEqual(await woken("@_user_1"), every, "a bare @");
  assert.deepEqual(await woken("@_user_1 帮我问问 Kirby"), every, "a name later in the text does not narrow");
  assert.deepEqual(await woken("@_user_1 Kirby2 看下"), every, "a Latin name running on is not Kirby");
  // One place is read once (peng #18186): an Agent called Code and one shown as Code Reviewer.
  const code = await h.addAgent("Code");
  const reviewer = await h.addAgent("rev");
  await db.update(agents).set({ displayName: "Code Reviewer" }).where(eq(agents.id, reviewer));
  assert.deepEqual(await woken("@_user_1 Code Reviewer 请看"), [reviewer]);
  assert.deepEqual(await woken("@_user_1 @Code Reviewer 请看"), [reviewer], "not also Code by the typed-@ scan");
  assert.deepEqual(await woken("@_user_1 Code Reviewer 请看，也问问 @Code"), [code, reviewer].sort(), "a typed @ later still counts");
  // The message is read as written around the name (peng #18186): an address is not a mention, a `>` is not a quote.
  const taylor = await h.addAgent("Taylor");
  const review = await h.addAgent("review");
  const example = await h.addAgent("example");
  assert.deepEqual(await woken("@_user_1 review@example.com; cc @Taylor"), [review, taylor].sort(), "not the Agent called example");
  assert.deepEqual(await woken("@_user_1 Code>0 时问 @Taylor"), [code, taylor].sort());
  // A typed @ elsewhere is read by the typed reader's own boundaries: `@Code助手` is Code助手 only, `草案@Code` no one.
  const codeHelper = await h.addAgent("Code助手");
  assert.deepEqual(await woken("@_user_1 @Code Reviewer 请看，另请 @Code助手"), [reviewer, codeHelper].sort());
  assert.deepEqual(await woken("@_user_1 @Code Reviewer 请看，草案@Code"), [reviewer]);
  await db.update(agents).set({ displayName: "Kirby" }).where(eq(agents.id, bystander));
  assert.deepEqual(await woken("@_user_1 Kirby 看下"), [...every, code, reviewer, taylor, review, example, codeHelper].sort(), "two Agents answer to Kirby: every Agent");
});

test("peng #17974: with IM member labels (always on since #84), a post's bot @ at the byte cap wakes the channel's agents exactly when the stored body keeps it", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const helper = await h.addAgent("Helper");
  const bystander = await h.addAgent("Bystander");
  // The inbound renderer's byte budget: the cap, less its notice reserve and the truncation mark.
  const budget = FEISHU_MAX_INBOUND_CONTENT_BYTES - 256 - Buffer.byteLength("…");
  // A post: the picked member, filler, then the bot's @ ending exactly at the budget when the member's label is
  // `fitLabel`, then more text (so the body is always cut).
  const atCap = (member: string, fitLabel: string) => h.sender.messageReceived({
    messageId: om(), chatId: h.chatId, senderOpenId: ALICE, messageType: "post",
    content: { title: "", content: [[
      { tag: "at", user_id: "@_user_1", user_name: member },
      { tag: "text", text: ` ${"x".repeat(budget - Buffer.byteLength(fitLabel) - 1 - "@Raft".length)}` },
      { tag: "at", user_id: "@_user_2", user_name: "Raft" },
      { tag: "text", text: ` ${"y".repeat(64)}` },
    ]] },
    mentions: [
      { key: "@_user_1", openId: BOB, name: member },
      { key: "@_user_2", openId: fake.app.botOpenId, name: "Raft" },
    ],
  });
  const deliveries: Array<{ agentId: string; mentioned: boolean }> = [];
  const orchestrator = {
    deliverMessage: async (agentId: string, payload: { mentioned?: boolean }) => {
      deliveries.push({ agentId, mentioned: payload.mentioned === true });
      return { status: "delivered" as const };
    },
  } as unknown as Parameters<typeof deliverExternalInboundCommittedMessageToAgents>[0];
  const outcome = async () => {
    await h.drain();
    const id = h.committed.at(-1)!;
    const [stored] = await db.select().from(messages).where(eq(messages.id, id));
    const woken = (await db.select().from(messageMentions).where(eq(messageMentions.messageId, id))).map((row) => row.targetId).sort();
    deliveries.length = 0;
    await deliverExternalInboundCommittedMessageToAgents(orchestrator, id);
    return { content: stored!.content, woken, deliveries: [...deliveries].sort((a, b) => a.agentId.localeCompare(b.agentId)) };
  };
  const both = [helper, bystander].sort();

  // 1. The label `@张三` is shorter than `+feishu:"张三"`: the stored body keeps the whole bot @ (a +feishu render
  //    would have cut it), so both Agents are woken, each delivered as mentioned.
  await h.deliver(atCap("张三", "@张三"));
  const kept = await outcome();
  assert.ok(kept.content.startsWith("@张三 x"), kept.content.slice(0, 32));
  assert.ok(kept.content.endsWith("x@Raft…"), kept.content.slice(-32));
  assert.deepEqual(kept.woken, both);
  assert.deepEqual(kept.deliveries, both.map((agentId) => ({ agentId, mentioned: true })));

  // 2. The label `@a b（飞书）` is longer than `+feishu:"a b"`: the bot @ is cut off the stored body (a +feishu
  //    render would have kept it), so no Agent gets a mention row or a delivery.
  await h.deliver(atCap("a b", "+feishu:\"a b\""));
  const cut = await outcome();
  assert.ok(cut.content.startsWith("@a b（飞书） x"), cut.content.slice(0, 32));
  assert.ok(cut.content.endsWith("x…") && !cut.content.includes("@Raft"), cut.content.slice(-32));
  assert.deepEqual(cut.woken, []);
  assert.deepEqual(cut.deliveries, [], "no Agent is delivered to");
});

test("4.3 filter: a sender from another tenant, a non-user sender and the app's own bot are dropped with their reason", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const outsider = om();
  const app = om();
  const own = om();
  await h.deliver(text(h, { messageId: outsider, text: "from outside", senderTenantKey: "other-tenant" }));
  await h.deliver(h.sender.messageReceived({ messageId: app, chatId: CHAT, senderOpenId: ALICE, senderType: "app", content: { text: "an app" } }));
  await h.deliver(text(h, { messageId: own, text: "echo", senderOpenId: fake.app.botOpenId }));
  await h.drain();
  assert.equal((await channelMessages(h)).length, 0);
  const rows = await db.select().from(feishuIngressEvents).where(inArray(feishuIngressEvents.providerMessageId, [outsider, app, own]));
  assert.deepEqual(new Map(rows.map((r) => [r.providerMessageId, [r.state, r.outcomeReason, r.encryptedPayload]])), new Map([
    [outsider, ["discarded", "sender_other_tenant", null]],
    [app, ["discarded", "sender_not_user", null]],
    [own, ["discarded", "sender_is_own_bot", null]],
  ]));
});

test("4.4: the bot removed pauses the pair (messages wait), added back resumes it after reading the group; disbanding pauses it for good; each posts a notice", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const notices = async () => (await db.select({ content: messages.content }).from(messages)
    .where(and(eq(messages.channelId, h.channelId), eq(messages.systemSubtype, "im_bridge.feishu_pair_state")))
    .orderBy(asc(messages.seq))).map((m) => m.content);
  const bindingNow = async () => (await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, h.bindingId)))[0]!;

  const before = await bindingNow();
  await h.deliver(h.sender.chatLifecycle("im.chat.member.bot.deleted_v1", { chatId: CHAT }));
  await h.drain();
  let binding = await bindingNow();
  assert.deepEqual([binding.state, binding.stateReason, binding.bindingEpoch], ["paused", "provider_bot_removed", before.bindingEpoch + 1]);
  const waiting = om();
  await h.deliver(text(h, { messageId: waiting, text: "while removed" }));
  await h.drain();
  assert.equal((await channelMessages(h)).length, 0, "waits while paused");

  await h.deliver(h.sender.chatLifecycle("im.chat.member.bot.added_v1", { chatId: CHAT }));
  // The paused message is ahead of the bot event in the chat's queue: let its retry come round.
  h.advance(60_000);
  await h.drain();
  h.advance(60_000);
  await h.drain();
  binding = await bindingNow();
  assert.deepEqual([binding.state, binding.stateReason], ["active", null]);
  assert.ok(fake.requests.some((r) => r.route === "chat"), "the group was read before resuming");
  assert.deepEqual((await channelMessages(h)).map((m) => m.content), ["while removed"]);

  await h.deliver(h.sender.chatLifecycle("im.chat.disbanded_v1", { chatId: CHAT }));
  await h.drain();
  binding = await bindingNow();
  assert.deepEqual([binding.state, binding.stateReason], ["paused", "provider_channel_deleted"]);
  await h.deliver(h.sender.chatLifecycle("im.chat.member.bot.added_v1", { chatId: CHAT }));
  await h.drain();
  assert.equal((await bindingNow()).state, "paused", "a disbanded group's pair is not resumed by a bot event");
  assert.deepEqual(await notices(), [FEISHU_BOT_REMOVED_NOTICE, FEISHU_BOT_RESTORED_NOTICE, FEISHU_CHAT_DISBANDED_NOTICE]);
});

test("Tenny: an inbox row that does not open is ended (quarantined, sealed), not retried; nothing it held reaches a log line", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const broken = om();
  const fine = om();
  const secretText = `secret-body-${randomUUID()}`;
  await h.deliver(text(h, { messageId: broken, text: secretText }));
  await db.update(feishuIngressEvents).set({ eventId: "tampered-event-id" }).where(eq(feishuIngressEvents.providerMessageId, broken));
  await h.deliver(text(h, { messageId: fine, text: secretText, senderTenantKey: "other-tenant" }));
  await h.drain();
  await h.drain();
  const [row] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, broken));
  assert.equal(row?.state, "quarantined");
  assert.equal(row?.outcomeReason, "payload_unreadable");
  assert.ok(row?.encryptedPayload, "kept sealed for its 30 days");
  assert.equal(row?.attemptCount, 1, "never retried");
  const joined = h.logs.join("\n");
  assert.ok(h.logs.some((line) => line.includes("payload_unreadable")) && h.logs.some((line) => line.includes("sender_other_tenant")));
  for (const leak of [secretText, CHAT, ALICE, broken, fine, h.credentials.appSecret, h.credentials.encryptKey, h.credentials.verificationToken, fake.app.tenantKey]) {
    assert.ok(!joined.includes(leak), "no body, chat, sender, message id, tenant or credential in a log line");
  }
});

test("order is F3's position, not a clock: a later message handed off with an earlier time (another replica's clock) still commits second", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const first = om();
  const second = om();
  await h.deliver(text(h, { messageId: first, text: "first by position" }));
  await h.deliver(text(h, { messageId: second, text: "second by position" }));
  const worker = createFeishuInboundWorker({ db, cipher: h.runtime.cipher, environment: "test", leaseOwner: "inbox-only", now: h.now });
  assert.equal((await worker.processOnce()).kind, "handed_off");
  assert.equal((await worker.processOnce()).kind, "handed_off");
  // Received at the same millisecond, and then the second even earlier.
  const [a] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, first));
  await db.update(externalInboundEvents).set({ receivedAt: a!.receivedAt }).where(eq(externalInboundEvents.providerEventId, second));
  await h.drain();
  assert.deepEqual((await channelMessages(h)).map((m) => m.content), ["first by position", "second by position"]);
  await h.deliver(text(h, { messageId: om(), text: "third" }));
  await h.deliver(text(h, { messageId: om(), text: "fourth" }));
  assert.equal((await worker.processOnce()).kind, "handed_off");
  assert.equal((await worker.processOnce()).kind, "handed_off");
  const shared = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.status, "queued"));
  const third = shared.find((row) => row.receivedAt.getTime() === Math.min(...shared.map((r) => r.receivedAt.getTime())))!;
  await db.update(externalInboundEvents).set({ receivedAt: new Date(third.receivedAt.getTime() + 60_000) }).where(eq(externalInboundEvents.id, third.id));
  await h.drain();
  assert.deepEqual((await channelMessages(h)).map((m) => m.content).slice(2), ["third", "fourth"]);
});

test("4.4 with everything already in the inbox: bot removed, a message, bot added back, then the worker starts: the resume is not held back, the message commits once, one notice each", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  await h.deliver(h.sender.chatLifecycle("im.chat.member.bot.deleted_v1", { chatId: CHAT }));
  await h.deliver(text(h, { messageId: om(), text: "between" }));
  await h.deliver(h.sender.chatLifecycle("im.chat.member.bot.added_v1", { chatId: CHAT }));
  await h.drain();
  const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, h.bindingId));
  assert.deepEqual([binding!.state, binding!.stateReason], ["active", null], "the second lifecycle event was applied after the first moved the epoch");
  h.advance(60_000);
  await h.drain();
  assert.deepEqual((await channelMessages(h)).map((m) => m.content), ["between"]);
  const notices = await db.select().from(messages).where(and(eq(messages.channelId, h.channelId), eq(messages.systemSubtype, "im_bridge.feishu_pair_state")));
  assert.deepEqual(notices.map((m) => m.content).sort(), [FEISHU_BOT_REMOVED_NOTICE, FEISHU_BOT_RESTORED_NOTICE].sort());
});

test("4.4: an old bot-added event never resumes a pair paused by a person, still waiting for preflight, or disbanded", async ({ seed, db }) => {
  for (const [index, [state, stateReason]] of ([["paused", "manager_paused"], ["paused", "provisioning_preflight_pending"], ["paused", "provider_channel_deleted"]] as const).entries()) {
    const local = await createFakeFeishuServer({ app: { appId: `cli_oldevent000${index}` } });
    local.addChat({ chatId: CHAT, name: "Group", external: false, chatType: "private", chatMode: "group", members: [] });
    try {
      const h = await createFeishuInboundHarness(seed, db, local, { chatId: CHAT });
      await db.update(externalChannelBindings).set({ state, stateReason }).where(eq(externalChannelBindings.id, h.bindingId));
      await h.deliver(h.sender.chatLifecycle("im.chat.member.bot.added_v1", { chatId: CHAT }));
      await h.drain();
      const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, h.bindingId));
      assert.deepEqual([binding!.state, binding!.stateReason], [state, stateReason], stateReason);
    } finally {
      await local.close();
    }
  }
});

test("disconnect (peng #72): a message already handed off that never waited for a root is ended, and an old lease cannot commit it; another registration's work is untouched", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const otherFake = await createFakeFeishuServer({ app: { appId: "cli_otherapp0001" } });
  otherFake.addChat({ chatId: OTHER_CHAT, name: "Other", external: false, chatType: "private", chatMode: "group", members: [] });
  try {
    const other = await createFeishuInboundHarness(seed, db, otherFake, { chatId: OTHER_CHAT, cipher: h.runtime.cipher });
    const mine = om();
    const theirs = om();
    await h.deliver(text(h, { messageId: mine, text: "handed off before disconnect" }));
    await other.deliver(other.sender.messageReceived({ messageId: theirs, chatId: OTHER_CHAT, senderOpenId: ALICE, content: { text: "other registration" } }));
    for (const harness of [h, other]) {
      const worker = createFeishuInboundWorker({ db, cipher: harness.runtime.cipher, environment: "test", leaseOwner: "inbox-only", now: harness.now });
      assert.equal((await worker.processOnce()).kind, "handed_off");
    }
    // A worker holds the lease on mine when the disconnect commits.
    await db.update(externalInboundEvents).set({ status: "processing", leaseOwner: "old-lease", leaseExpiresAt: new Date(Date.now() + 60_000), leaseGeneration: 1 })
      .where(eq(externalInboundEvents.providerEventId, mine));
    const [install] = await db.select().from(externalAppInstalls).where(eq(externalAppInstalls.registrationId, h.registrationId));
    await h.runtime.controlPlane.disconnect({ serverId: h.serverId, requestingUserId: h.ownerId, expectedRegistrationId: h.registrationId, expectedConnectionEpoch: install!.connectionEpoch });
    const [ended] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, mine));
    assert.deepEqual([ended!.status, ended!.outcomeReason, ended!.encryptedPayload, ended!.leaseOwner], ["revoked", "registration_disconnected", null, null]);
    const [kept] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, theirs));
    assert.equal(kept!.status, "queued");
    h.advance(10 * 60_000);
    await h.drain();
    await other.drain();
    assert.equal((await channelMessages(h)).length, 0);
    assert.deepEqual((await channelMessages(other)).map((m) => m.content), ["other registration"]);
  } finally {
    await otherFake.close();
  }
});

test("only the Feishu loop claims a Feishu row: the Slack runtime's `other` scope and its legacy call (no scope) leave it alone", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  await h.deliver(text(h, { messageId: om(), text: "for the Feishu loop only" }));
  const worker = createFeishuInboundWorker({ db, cipher: h.runtime.cipher, environment: "test", leaseOwner: "inbox-only", now: h.now });
  assert.equal((await worker.processOnce()).kind, "handed_off");
  const slackLike = {
    decryptNormalizedPayload: async () => { throw new Error("a Slack decryptor must never see a Feishu row"); },
    resolveCurrentRuntime: async () => null,
  };
  for (const providerScope of ["other", undefined] as const) {
    const result = await processExternalInboundEventOnce({ db, leaseOwner: "slack-runtime", dependencies: slackLike, ...(providerScope ? { providerScope } : {}) });
    assert.equal(result.kind, "empty", String(providerScope));
  }
  const [row] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.provider, "feishu"));
  assert.deepEqual([row!.status, row!.outcomeReason, row!.leaseGeneration], ["queued", null, 0]);
  await h.drain();
  assert.deepEqual((await channelMessages(h)).map((m) => m.content), ["for the Feishu loop only"]);
});

test("Tenny #72: a message too long to seal once escaped twice is ended at once (payload_too_large) and does not hold back the next one in its chat", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const huge = om();
  const outcome = await h.deliver(text(h, { messageId: huge, text: "\"".repeat(80_000) }));
  assert.equal(outcome.outcome, "accepted", "F3 stores it: the callback itself is within its bound");
  await h.deliver(text(h, { messageId: om(), text: "after the long one" }));
  await h.drain();
  const [row] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, huge));
  assert.deepEqual([row!.state, row!.outcomeReason, row!.attemptCount], ["quarantined", "payload_too_large", 1]);
  assert.deepEqual((await channelMessages(h)).map((m) => m.content), ["after the long one"]);
});

test("Tenny #72: a row whose hand-off keeps throwing is logged with its id, retried with backoff, then quarantined (handoff_failed); its chat moves on", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const failing = om();
  await h.deliver(text(h, { messageId: failing, text: "this one fails" }));
  await h.deliver(text(h, { messageId: om(), text: "the next one" }));
  const logs: string[] = [];
  const broken = { ...h.runtime.cipher, sealInboundPayload: () => { throw new TypeError("seal failed"); } };
  const worker = createFeishuInboundWorker({ db, cipher: broken, environment: "test", leaseOwner: "broken", now: h.now, log: (line) => logs.push(line) });
  const [row0] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, failing));
  for (let attempt = 1; attempt <= FEISHU_INGRESS_MAX_ATTEMPTS; attempt += 1) {
    const result = await worker.processOnce();
    assert.equal(result.kind, attempt < FEISHU_INGRESS_MAX_ATTEMPTS ? "deferred" : "quarantined", `attempt ${attempt}`);
    // Nothing else of the chat is taken while it is still the head.
    if (attempt < FEISHU_INGRESS_MAX_ATTEMPTS) assert.equal((await worker.processOnce()).kind, "empty");
    h.advance(11 * 60_000);
  }
  const [row] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.id, row0!.id));
  assert.deepEqual([row!.state, row!.outcomeReason, row!.attemptCount], ["quarantined", "handoff_failed", FEISHU_INGRESS_MAX_ATTEMPTS]);
  assert.ok(logs.some((line) => line.includes(`handoff_error TypeError`) && line.includes(`ingress_event=${row0!.id}`)));
  assert.ok(!logs.join("\n").includes("seal failed"), "the error's message is not logged");
  await h.drain();
  assert.deepEqual((await channelMessages(h)).map((m) => m.content), ["the next one"]);
});

test("Tenny #72: a replica that does not hold the key a row is sealed under waits (payload_key_unavailable) and never ends it; a replica that holds it delivers it", async ({ seed, db }) => {
  const oldKey = randomBytes(32);
  const newKey = randomBytes(32);
  const both = feishuTestCipher(new Map([["old", oldKey], ["new", newKey]]), "new");
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, cipher: both });
  const lagging = feishuTestCipher(new Map([["old", oldKey]]), "old");
  const messageId = om();
  await h.deliver(text(h, { messageId, text: "sealed under the new key" }));
  // The inbox: the lagging replica defers it.
  const laggingInbox = createFeishuInboundWorker({ db, cipher: lagging, environment: "test", leaseOwner: "lagging", now: h.now });
  const deferred = await laggingInbox.processOnce();
  assert.deepEqual([deferred.kind, "reason" in deferred ? deferred.reason : null], ["deferred", "payload_key_unavailable"]);
  h.advance(60_000);
  // A replica with the key hands it off; then the lagging replica's shared loop releases it, never ends it.
  const holding = createFeishuInboundWorker({ db, cipher: both, environment: "test", leaseOwner: "holding", now: h.now });
  assert.equal((await holding.processOnce()).kind, "handed_off");
  const laggingShared = createFeishuInboundRuntime({ db, cipher: lagging, environment: "test", now: h.now, log: () => undefined });
  await laggingShared.runOnce();
  const [shared] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, messageId));
  assert.deepEqual([shared!.status, shared!.outcomeReason], ["queued", "payload_key_unavailable"]);
  h.advance(60_000);
  await h.drain();
  assert.deepEqual((await channelMessages(h)).map((m) => m.content), ["sealed under the new key"]);
});

test("peng #72: the same group re-paired with the same channel: a reply to the earlier pair's root waits, then lands once top-level, never in the old thread", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const root = om();
  await h.deliver(text(h, { messageId: root, text: "root of the first pair" }));
  await h.drain();
  const as = { serverId: h.serverId, requestingUserId: h.ownerId };
  const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, h.bindingId));
  await h.runtime.controlPlane.unpair({ ...as, bindingId: h.bindingId, expectedBindingEpoch: binding!.bindingEpoch });
  await h.runtime.controlPlane.pair({ ...as, raftChannelId: h.channelId, feishuChatId: CHAT });
  await db.update(externalChannelBindings).set({ state: "active", stateReason: null })
    .where(and(eq(externalChannelBindings.channelId, h.channelId), eq(externalChannelBindings.state, "paused")));
  await h.deliver(text(h, { messageId: om(), text: "reply in the new pair", rootId: root }));
  await h.drain();
  assert.equal((await db.select().from(messages).where(eq(messages.content, "reply in the new pair"))).length, 0, "waits");
  const [wait] = await db.select().from(feishuThreadRootWaits);
  assert.equal(wait?.state, "waiting");
  h.advance(FEISHU_THREAD_ROOT_WAIT_MS + 1_000);
  await h.drain();
  const landed = await db.select().from(messages).where(sql`${messages.content} LIKE '%reply in the new pair'`);
  assert.equal(landed.length, 1);
  assert.equal(landed[0]!.content, `${FEISHU_THREAD_ROOT_MISSING_NOTICE}\n\nreply in the new pair`);
  assert.equal(await threadOf(h, landed[0]!.id), null, "top-level, not the old pair's thread");
});

test("peng #72: a name Feishu sends with a mention renames a known member, and changes nothing else (a bot stays a bot)", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const [install] = await db.select().from(externalAppInstalls).where(eq(externalAppInstalls.registrationId, h.registrationId));
  await db.insert(externalActorProjections).values({
    provider: "feishu", appRegistrationId: h.registrationId, installId: install!.id, workspaceId: fake.app.tenantKey,
    externalActorId: "ou_calendar01", displayName: "Calendar", actorKind: "bot", projectionRevision: 3, observedAt: new Date(),
  });
  await h.deliver(text(h, { messageId: om(), text: "see @_user_1", mentions: [{ key: "@_user_1", openId: "ou_calendar01", name: "Team Calendar" }] }));
  await h.drain();
  const [calendar] = await db.select().from(externalActorProjections).where(eq(externalActorProjections.externalActorId, "ou_calendar01"));
  assert.deepEqual([calendar!.displayName, calendar!.actorKind, calendar!.state, calendar!.deactivated, calendar!.projectionRevision],
    ["Team Calendar", "bot", "active", false, 4]);
});

test("peng #72: a returning bot does not resume a pair whose install is no longer active (reauth_required), as a manual resume would not", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  await h.deliver(h.sender.chatLifecycle("im.chat.member.bot.deleted_v1", { chatId: CHAT }));
  await h.drain();
  await db.update(externalAppInstalls).set({ state: "reauth_required", stateReason: "provider_credentials_invalid" })
    .where(eq(externalAppInstalls.registrationId, h.registrationId));
  await h.deliver(h.sender.chatLifecycle("im.chat.member.bot.added_v1", { chatId: CHAT }));
  await h.drain();
  const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, h.bindingId));
  assert.deepEqual([binding!.state, binding!.stateReason], ["paused", "provider_bot_removed"]);
});

test("peng #72 / 6.4: a body still waiting 30 days after it was first received is erased (retention job or worker), however long the pair was paused; the chat goes on", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  await db.update(externalChannelBindings).set({ state: "paused", stateReason: "manager_paused" }).where(eq(externalChannelBindings.id, h.bindingId));
  const first = om();
  const second = om();
  await h.deliver(text(h, { messageId: first, text: "waited too long" }));
  await h.drain();
  h.advance(29 * 24 * 60 * 60_000);
  await h.drain();
  assert.ok((await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, first)))[0]!.encryptedPayload, "kept within 30 days");
  // The retention job, 31 days after receipt, while the pair is still paused.
  const result = await pruneFeishuIngress({ db, now: new Date(Date.now() + 31 * 24 * 60 * 60_000) });
  assert.equal(result.pendingExpired, 1);
  const [expired] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, first));
  assert.deepEqual([expired!.state, expired!.outcomeReason, expired!.encryptedPayload], ["discarded", "payload_retention_expired", null]);
  // The worker on its own does the same.
  await h.deliver(text(h, { messageId: second, text: "also waited" }));
  h.advance(2 * 24 * 60 * 60_000);
  await h.drain();
  h.advance(30 * 24 * 60 * 60_000);
  await h.drain();
  const [byWorker] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, second));
  assert.deepEqual([byWorker!.state, byWorker!.outcomeReason, byWorker!.encryptedPayload], ["discarded", "payload_retention_expired", null]);
  // Back to the wall clock F3 stamps receipts with.
  h.advance(-(61 * 24 * 60 * 60_000));
  await db.update(externalChannelBindings).set({ state: "active", stateReason: null }).where(eq(externalChannelBindings.id, h.bindingId));
  await h.deliver(text(h, { messageId: om(), text: "after the pause" }));
  await h.drain();
  assert.deepEqual((await channelMessages(h)).map((m) => m.content), ["after the pause"]);
});

test("peng #72: at the delivery boundary, a reply committed late and top-level reaches no Agent; a unique typed @Agent is delivered to (and so starts) only that Agent", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const helper = await h.addAgent("Helper");
  const bystander = await h.addAgent("Bystander");
  const deliveries: Array<{ agentId: string; mentioned: boolean }> = [];
  const orchestrator = {
    deliverMessage: async (agentId: string, payload: { mentioned?: boolean }) => {
      deliveries.push({ agentId, mentioned: payload.mentioned === true });
      return { status: "delivered" as const };
    },
  } as unknown as Parameters<typeof deliverExternalInboundCommittedMessageToAgents>[0];
  // A message naming one Agent: delivered (the orchestrator's start path for a sleeping Agent) to that Agent
  // only, once; the bystander is not delivered to, so not started, and still reads it in the channel.
  await h.deliver(text(h, { messageId: om(), text: "@Helper please look" }));
  await h.drain();
  const named = h.committed.at(-1)!;
  await deliverExternalInboundCommittedMessageToAgents(orchestrator, named);
  assert.deepEqual(deliveries, [{ agentId: helper, mentioned: true }]);
  const [readable] = await db.select().from(messages).where(eq(messages.id, named));
  assert.equal(readable!.channelId, h.channelId, "in the channel for every member to read");
  // A message naming nobody wakes nobody.
  deliveries.length = 0;
  const unnamedRoot = om();
  await h.deliver(text(h, { messageId: unnamedRoot, text: "no one named" }));
  await h.drain();
  await deliverExternalInboundCommittedMessageToAgents(orchestrator, h.committed.at(-1)!);
  assert.deepEqual(deliveries, []);
  // Not woken is not unread-less: the bystander still has these as ordinary unread in its inbox, in the channel
  // and in a thread it follows, with no mention (peng #72 276eec3d; the rw_agent_inbox_v7 reference).
  const rootLink = await linkOf(h, unnamedRoot);
  const thread = await getOrCreateThread(rootLink!.raftMessageId, bystander, "agent");
  await db.insert(threadFollows).values({ threadChannelId: thread.id, followerType: "agent", followerId: bystander, parentMessageId: rootLink!.raftMessageId, reason: "manual" });
  await h.deliver(text(h, { messageId: om(), text: "a reply naming no one", rootId: unnamedRoot }));
  await h.drain();
  await deliverExternalInboundCommittedMessageToAgents(orchestrator, h.committed.at(-1)!);
  assert.deepEqual(deliveries, [], "the thread reply wakes nobody either");
  const inbox = await referenceAgentInboxChain(bystander);
  const channelRow = inbox.find((row) => row.targetId === h.channelId);
  const threadRow = inbox.find((row) => row.targetId === thread.id);
  assert.ok(channelRow && channelRow.unreadCount >= 3 && channelRow.mentionUnread === 0, JSON.stringify(channelRow));
  assert.ok(threadRow && threadRow.unreadCount === 1 && threadRow.mentionUnread === 0, JSON.stringify(threadRow));
  // A reply whose root never comes: readable top-level after 10 minutes, delivered to no Agent.
  deliveries.length = 0;
  await h.deliver(text(h, { messageId: om(), text: "@Helper late reply", rootId: om() }));
  await h.drain();
  h.advance(FEISHU_THREAD_ROOT_WAIT_MS + 1_000);
  await h.drain();
  const late = h.committed.at(-1)!;
  const [message] = await db.select().from(messages).where(eq(messages.id, late));
  assert.equal(message!.content, `${FEISHU_THREAD_ROOT_MISSING_NOTICE}\n\n@Helper late reply`);
  await deliverExternalInboundCommittedMessageToAgents(orchestrator, late);
  assert.deepEqual(deliveries, [], "no Agent is woken");
});

test("Tenny #72: the cap counts consecutive failures only: a message claimed more than 8 times while its pair was paused still survives one failure after resuming and is delivered", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  await db.update(externalChannelBindings).set({ state: "paused", stateReason: "manager_paused" }).where(eq(externalChannelBindings.id, h.bindingId));
  const messageId = om();
  await h.deliver(text(h, { messageId, text: "waited, then failed once" }));
  for (let claim = 0; claim < FEISHU_INGRESS_MAX_ATTEMPTS + 3; claim += 1) {
    await h.drain();
    h.advance(60_000);
  }
  const [paused] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, messageId));
  assert.deepEqual([paused!.state, paused!.outcomeReason, paused!.attemptCount], ["queued", "pair_paused", 0]);
  await db.update(externalChannelBindings).set({ state: "active", stateReason: null }).where(eq(externalChannelBindings.id, h.bindingId));
  const broken = { ...h.runtime.cipher, sealInboundPayload: () => { throw new TypeError("transient"); } };
  const once = createFeishuInboundWorker({ db, cipher: broken, environment: "test", leaseOwner: "transient", now: h.now });
  assert.equal((await once.processOnce()).kind, "deferred");
  h.advance(60_000);
  await h.drain();
  assert.deepEqual((await channelMessages(h)).map((m) => m.content), ["waited, then failed once"]);
});

test("peng #72: a reply received while the Raft channel was private is not posted top-level after the channel became public: ended (raft_audience_widened)", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  await db.update(channels).set({ type: "private" }).where(eq(channels.id, h.channelId));
  await h.deliver(text(h, { messageId: om(), text: "said in private", rootId: om() }));
  await h.drain();
  await db.update(channels).set({ type: "channel" }).where(eq(channels.id, h.channelId));
  h.advance(FEISHU_THREAD_ROOT_WAIT_MS + 1_000);
  await h.drain();
  assert.equal((await db.select().from(messages).where(sql`${messages.content} LIKE '%said in private'`)).length, 0);
  const [shared] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.provider, "feishu"));
  assert.deepEqual([shared!.status, shared!.outcomeReason, shared!.encryptedPayload], ["revoked", "raft_audience_widened", null]);
});

test("rollback precondition: with feishu_bridge_v0 off, what was handed off still commits (the queue drains without loss) while new messages stay in the inbox", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  await h.deliver(text(h, { messageId: om(), text: "handed off before the switch" }));
  const inboxOnly = createFeishuInboundWorker({ db, cipher: h.runtime.cipher, environment: "test", leaseOwner: "inbox-only", now: h.now });
  assert.equal((await inboxOnly.processOnce()).kind, "handed_off");
  await db.update(featureFlags).set({ defaultEnabled: false }).where(eq(featureFlags.key, "feishu_bridge_v0"));
  const later = om();
  await h.deliver(text(h, { messageId: later, text: "arrived after" }));
  await h.drain();
  assert.deepEqual((await channelMessages(h)).map((m) => m.content), ["handed off before the switch"]);
  assert.equal((await db.select().from(externalInboundEvents).where(inArray(externalInboundEvents.status, ["queued", "processing"]))).length, 0, "drained");
  const [waiting] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, later));
  assert.deepEqual([waiting!.state, waiting!.outcomeReason], ["queued", "launch_disabled"]);
});

test("rollback precondition (peng #72): the loss count in rollback-preconditions.md counts a message expired at claim and one expired between claim and commit", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const switchedOffAt = new Date(Date.now() - 1_000);
  const inboxOnly = createFeishuInboundWorker({ db, cipher: h.runtime.cipher, environment: "test", leaseOwner: "inbox-only", now: h.now });
  // One expires before any worker claims it.
  await h.deliver(text(h, { messageId: om(), text: "expired at claim" }));
  assert.equal((await inboxOnly.processOnce()).kind, "handed_off");
  h.advance(25 * 60 * 60_000);
  await h.drain();
  h.advance(-(25 * 60 * 60_000));
  // One is claimed in time and crosses its expiry before its commit.
  const late = om();
  await h.deliver(text(h, { messageId: late, text: "expired before commit" }));
  assert.equal((await inboxOnly.processOnce()).kind, "handed_off");
  await db.update(externalInboundEvents).set({ payloadExpiresAt: new Date(h.now().getTime() + 30_000) })
    .where(eq(externalInboundEvents.providerEventId, late));
  // Claimed with 30 s left; 40 s pass inside the commit (well within the 60 s lease).
  __setExternalInboundEventRowLockHookForTests(() => { h.advance(40_000); });
  try {
    await h.drain();
  } finally {
    __setExternalInboundEventRowLockHookForTests(null);
  }
  const reasons = (await db.select().from(externalInboundEvents)).map((row) => [row.status, row.outcomeReason]).sort();
  assert.deepEqual(reasons, [["dead", "payload_expired"], ["dead", "payload_expired_before_canonical_commit"]]);
  assert.equal((await channelMessages(h)).length, 0);
  // The runbook's own query, as written.
  const doc = readFileSync(fileURLToPath(new URL("../../../../docs/operations/rollback-preconditions.md", import.meta.url)), "utf8");
  const query = doc.match(/`(SELECT count\(\*\) FROM external_inbound_events WHERE provider = 'feishu' AND status = 'dead'[^`]*)`/u)?.[1];
  assert.ok(query, "the loss query is in the feishu-bridge-inbound-r1 entry");
  const run = query.replace("<time of step 1>", `'${switchedOffAt.toISOString()}'::timestamptz`);
  const result = await db.execute<{ count: number }>(sql.raw(run));
  assert.equal(Number(result.rows[0]!.count), 2, "both lost messages are counted");
});

test("peng #72: another install's retained receipt for the same root does not stop a reply from going into the current pair's root thread", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const root = om();
  await h.deliver(text(h, { messageId: root, text: "the current root" }));
  await h.drain();
  const current = await linkOf(h, root);
  // A schema-valid receipt of the same Feishu message from an earlier installation, kept as history.
  const [older] = await db.insert(messages).values({ channelId: h.channelId, senderType: "user", senderId: h.ownerId, content: "older copy", seq: 999_999 }).returning();
  await db.insert(externalMessageLinks).values({
    provider: "feishu", installId: randomUUID(), providerAuthorityId: current!.providerAuthorityId, providerConversationId: CHAT,
    providerMessageId: root, bindingId: randomUUID(), bindingEpoch: 1, connectionEpoch: 1, raftMessageId: older!.id,
    firstDirection: "provider_inbound", payloadFingerprint: "e".repeat(64), outcomeState: "accepted", authorityState: "active",
  });
  await h.deliver(text(h, { messageId: om(), text: "reply to the current root", rootId: root }));
  await h.drain();
  const [reply] = await db.select().from(messages).where(eq(messages.content, "reply to the current root"));
  assert.ok(reply, "committed, not left queued");
  assert.equal(await threadOf(h, reply!.id), current!.raftMessageId);
});

test("peng #72: the Raft audience is the one when F3 accepted the callback: private then and public by hand-off ends a late top-level reply; a row stored without it goes out only into a channel private now", async ({ seed, db }) => {
  // Private when the callback was accepted, public before the worker handed it off.
  {
    const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
    await db.update(channels).set({ type: "private" }).where(eq(channels.id, h.channelId));
    await h.deliver(text(h, { messageId: om(), text: "private at intake", rootId: om() }));
    await db.update(channels).set({ type: "channel" }).where(eq(channels.id, h.channelId));
    await h.drain();
    h.advance(FEISHU_THREAD_ROOT_WAIT_MS + 1_000);
    await h.drain();
    assert.equal((await db.select().from(messages).where(sql`${messages.content} LIKE '%private at intake'`)).length, 0);
    const [shared] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.provider, "feishu"));
    assert.deepEqual([shared!.status, shared!.outcomeReason], ["revoked", "raft_audience_widened"]);
  }
  // A row stored before F3 recorded the audience (no intake key): unknown.
  for (const nowPrivate of [false, true]) {
    const local = await createFakeFeishuServer({ app: { appId: `cli_audience000${nowPrivate ? 1 : 0}` } });
    local.addChat({ chatId: CHAT, name: "Group", external: false, chatType: "private", chatMode: "group", members: [] });
    try {
      const h = await createFeishuInboundHarness(seed, db, local, { chatId: CHAT, cipher: feishuTestCipher() });
      const body = `stored without intake ${nowPrivate}`;
      const messageId = om();
      await h.deliver(text(h, { messageId, text: body, rootId: om() }));
      const [row] = await db.select().from(feishuIngressEvents).where(eq(feishuIngressEvents.providerMessageId, messageId));
      const opened = JSON.parse(h.runtime.cipher.openIngressPayload({ registrationId: row!.registrationId, eventId: row!.eventId },
        { encryptedPayload: row!.encryptedPayload!, envelopeKeyId: row!.envelopeKeyId! })!) as Record<string, unknown>;
      assert.deepEqual(opened.raft_intake, { raft_audience: "channel" }, "F3 sealed the intake audience with the event");
      delete opened.raft_intake;
      const resealed = h.runtime.cipher.sealIngressPayload({ registrationId: row!.registrationId, eventId: row!.eventId }, JSON.stringify(opened));
      await db.update(feishuIngressEvents).set(resealed).where(eq(feishuIngressEvents.id, row!.id));
      await h.drain();
      if (nowPrivate) await db.update(channels).set({ type: "private" }).where(eq(channels.id, h.channelId));
      h.advance(FEISHU_THREAD_ROOT_WAIT_MS + 1_000);
      await h.drain();
      const landed = await db.select().from(messages).where(sql`${messages.content} LIKE ${`%${body}`}`);
      assert.equal(landed.length, nowPrivate ? 1 : 0, nowPrivate ? "a private channel is narrow enough" : "an unknown audience never goes public");
    } finally {
      await local.close();
    }
  }
});

test("peng #72: when the root receipt a wait chose is gone before the reply is delivered, the reply and its wait are settled with a reason, once; no retries, no duplicate", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const root = om();
  await h.deliver(text(h, { messageId: om(), text: "reply whose root goes away", rootId: root }));
  await h.drain();
  await h.deliver(text(h, { messageId: root, text: "the root" }));
  // One row a pass: the root commits and settles the wait; the reply is not yet taken.
  const onePass = createFeishuInboundRuntime({ db, cipher: h.runtime.cipher, environment: "test", now: h.now, batch: 1, log: () => undefined });
  await onePass.runOnce();
  const [linked] = await db.select().from(feishuThreadRootWaits);
  assert.deepEqual([linked!.state, linked!.deliveredAt], ["root_linked", null]);
  await db.delete(externalMessageLinks).where(eq(externalMessageLinks.id, linked!.rootLinkId!));
  h.advance(FEISHU_THREAD_ROOT_WAIT_MS + 1_000);
  await h.drain();
  await h.drain();
  const [shared] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.id, linked!.inboundEventId));
  assert.deepEqual([shared!.status, shared!.outcomeReason, shared!.encryptedPayload], ["revoked", "thread_root_link_gone", null]);
  const [settled] = await db.select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.id, linked!.id));
  assert.equal(settled!.state, "binding_changed", "its undelivered wait is ended with it");
  assert.equal((await db.select().from(messages).where(sql`${messages.content} LIKE '%reply whose root goes away'`)).length, 0);
  assert.equal((await db.select().from(externalInboundEvents).where(inArray(externalInboundEvents.status, ["queued", "processing"]))).length, 0, "nothing left to retry");
});

// ② Feishu → Raft files (#botiverse-raft-IM-bridge:#81): from a callback through the real ingress, hand-off, shared
// worker and Feishu inbound attachment worker (adapter against the fake Feishu) to Raft attachments.

/** A message's Raft attachments, in order, with the bytes stored for each. */
async function attachmentsOf(h: FeishuInboundHarness, messageId: string) {
  const rows = await h.db.select({ filename: attachments.filename, storageKey: attachmentObjects.storageKey, mimeType: attachmentObjects.mimeType })
    .from(attachments).innerJoin(attachmentObjects, eq(attachmentObjects.id, attachments.objectId))
    .where(eq(attachments.messageId, messageId)).orderBy(asc(attachments.messagePosition));
  return rows.map((row) => ({ filename: row.filename, mimeType: row.mimeType, bytes: h.stored.get(row.storageKey) ?? null }));
}

const resourceRequests = () => fake.requests.filter((request) => request.route === "resource");
/** Bytes that are what their type says (the storage checks a PNG, JPEG or PDF's signature). */
const png = (size: number) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), randomBytes(size)]);
const jpeg = (size: number) => Buffer.concat([Buffer.from("ffd8ffe0", "hex"), randomBytes(size)]);
const pdf = (size: number) => Buffer.concat([Buffer.from("%PDF-1.7\n"), randomBytes(size)]);

function fileMessage(h: FeishuInboundHarness, messageId: string, messageType: string, content: Record<string, unknown>) {
  return h.sender.messageReceived({ messageId, chatId: h.chatId, senderOpenId: ALICE, messageType, content });
}

test("② an image, a file and a post with an image arrive as Raft attachments with Feishu's bytes; a sticker keeps its placeholder", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, attachments: {} });
  const image = { messageId: om(), key: "img_v3_inbound01", bytes: png(6_000) };
  const file = { messageId: om(), key: "file_v3_inbound01", bytes: pdf(9_000) };
  const post = { messageId: om(), key: "img_v3_inbound02", bytes: jpeg(3_000) };
  const sticker = om();
  fake.addResource({ messageId: image.messageId, key: image.key, type: "image", bytes: image.bytes, contentType: "image/png" });
  fake.addResource({ messageId: file.messageId, key: file.key, type: "file", bytes: file.bytes, contentType: "application/pdf" });
  fake.addResource({ messageId: post.messageId, key: post.key, type: "image", bytes: post.bytes, contentType: "image/jpeg" });
  fake.addResource({ messageId: sticker, key: "file_v3_sticker", type: "file", bytes: randomBytes(100) });

  assert.equal((await h.deliver(fileMessage(h, image.messageId, "image", { image_key: image.key }))).outcome, "accepted");
  assert.equal((await h.deliver(fileMessage(h, file.messageId, "file", { file_key: file.key, file_name: "季度/报告.pdf" }))).outcome, "accepted");
  assert.equal((await h.deliver(fileMessage(h, post.messageId, "post", {
    zh_cn: { title: "", content: [[{ tag: "text", text: "看这个" }, { tag: "img", image_key: post.key }]] },
  }))).outcome, "accepted");
  assert.equal((await h.deliver(fileMessage(h, sticker, "sticker", { file_key: "file_v3_sticker" }))).outcome, "accepted");
  await h.drainWithFiles();

  const committed = await channelMessages(h);
  assert.deepEqual(committed.map((message) => message.content), ["[Attachment]", "[Attachment]", "看这个", "[飞书表情包消息，暂不支持同步]"]);
  const [imageMessage, fileMessageRow, postMessage, stickerMessage] = committed;
  const imageFiles = await attachmentsOf(h, imageMessage!.id);
  assert.deepEqual(imageFiles.map(({ filename, mimeType }) => ({ filename, mimeType })), [{ filename: "image.png", mimeType: "image/png" }]);
  assert.ok(imageFiles[0]!.bytes?.equals(image.bytes), "the image's bytes are the fake's");
  const files = await attachmentsOf(h, fileMessageRow!.id);
  assert.deepEqual(files.map(({ filename, mimeType }) => ({ filename, mimeType })), [{ filename: "报告.pdf", mimeType: "application/pdf" }]);
  assert.ok(files[0]!.bytes?.equals(file.bytes), "the file's bytes are the fake's");
  const postFiles = await attachmentsOf(h, postMessage!.id);
  assert.deepEqual(postFiles.map(({ filename }) => filename), ["image.jpg"]);
  assert.ok(postFiles[0]!.bytes?.equals(post.bytes), "the post image's bytes are the fake's");
  assert.deepEqual(await attachmentsOf(h, stickerMessage!.id), [], "a sticker is never downloaded");
  // Each file: one read per kernel phase (metadata, download) and the download itself; nothing for the sticker.
  assert.deepEqual(resourceRequests().map((request) => request.path).sort(), [
    ...Array(3).fill(`/open-apis/im/v1/messages/${image.messageId}/resources/${image.key}?type=image`),
    ...Array(3).fill(`/open-apis/im/v1/messages/${file.messageId}/resources/${file.key}?type=file`),
    ...Array(3).fill(`/open-apis/im/v1/messages/${post.messageId}/resources/${post.key}?type=image`),
  ].sort());
  // The bodies are erased at commit, as for any Feishu message.
  const shared = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.provider, "feishu"));
  assert.ok(shared.every((event) => event.status === "committed" && event.encryptedPayload === null));
});

test("② Tenny: only a file the stored event of this exact pair listed is downloaded; anything else is refused before any request", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, attachments: {} });
  const messageId = om();
  const key = "img_v3_tenny01";
  fake.addResource({ messageId, key, type: "image", bytes: png(1_000), contentType: "image/png" });
  // Feishu would serve this one too: Raft never received it by event.
  const neverReceived = om();
  fake.addResource({ messageId: neverReceived, key, type: "image", bytes: png(1_000), contentType: "image/png" });
  await h.deliver(fileMessage(h, messageId, "image", { image_key: key }));
  // Handed off; the shared event waits for its file.
  await h.inbound().runOnce();
  const [event] = await db.select().from(externalInboundEvents).where(eq(externalInboundEvents.providerEventId, messageId));
  assert.equal(event?.status, "queued");
  assert.equal(event?.outcomeReason, "attachment_transfer_pending");
  const authority: ExternalAttachmentAuthority = {
    provider: "feishu",
    appRegistrationId: event!.appRegistrationId,
    installId: event!.installId,
    workspaceId: event!.workspaceId,
    providerAuthorityId: event!.providerAuthorityId,
    providerConversationId: event!.providerConversationId,
    connectionEpoch: event!.connectionEpoch,
    bindingId: event!.bindingId,
    bindingEpoch: event!.bindingEpoch,
  };
  const adapter = createFeishuInboundAttachmentAdapter({
    api: h.runtime.api,
    tokens: h.runtime.tokens,
    resolveSource: createFeishuStoredInboundFileResolver({ db, cipher: h.runtime.cipher, now: h.now }),
  });
  const signal = new AbortController().signal;
  const refused = async (input: { authority: ExternalAttachmentAuthority; providerFileId: string }) => {
    try {
      await adapter.inspectInboundAsset({ ...input, signal });
    } catch (error) {
      assert.ok(error instanceof FeishuInboundAttachmentError);
      return error.failure.reason;
    }
    return "downloaded";
  };
  const listed = `${messageId}:image:${key}`;
  for (const attempt of [
    { authority, providerFileId: `${neverReceived}:image:${key}` },
    { authority, providerFileId: `${messageId}:image:img_v3_notlisted` },
    { authority, providerFileId: `${messageId}:file:${key}` },
    { authority: { ...authority, bindingId: randomUUID() }, providerFileId: listed },
    { authority: { ...authority, providerConversationId: OTHER_CHAT }, providerFileId: listed },
    { authority: { ...authority, bindingEpoch: authority.bindingEpoch + 1 }, providerFileId: listed },
    { authority: { ...authority, connectionEpoch: authority.connectionEpoch + 1 }, providerFileId: listed },
  ]) {
    assert.equal(await refused(attempt), "provider_file_not_in_received_message", JSON.stringify(attempt));
  }
  assert.equal(resourceRequests().length, 0, "no request for any of them");
  // The file the event listed, for its own pair: read.
  assert.equal(await refused({ authority, providerFileId: listed }), "downloaded");
  assert.equal(resourceRequests().length, 1);

  await h.drainWithFiles();
  const [message] = await channelMessages(h);
  assert.equal((await attachmentsOf(h, message!.id)).length, 1);
  // Once committed (its body erased) the event no longer stands for a download either.
  const before = resourceRequests().length;
  assert.equal(await refused({ authority, providerFileId: listed }), "provider_file_not_in_received_message");
  assert.equal(resourceRequests().length, before);
});

test("② the read scope missing (99991672) or an external group (234009): the message still arrives, marked, with the reason recorded", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, attachments: {} });
  const noScope = om();
  const external = om();
  fake.addResource({ messageId: noScope, key: "img_v3_noscope", type: "image", bytes: png(500), contentType: "image/png" });
  fake.addResource({ messageId: external, key: "file_v3_external", type: "file", bytes: randomBytes(500) });
  fake.injectFault("resource", { kind: "error_code", code: 99991672, httpStatus: 403 });
  fake.injectFault("resource", { kind: "error_code", code: 234009, httpStatus: 400 });
  await h.deliver(fileMessage(h, noScope, "image", { image_key: "img_v3_noscope" }));
  await h.deliver(fileMessage(h, external, "file", { file_key: "file_v3_external", file_name: "a.zip" }));
  await h.drainWithFiles();
  const committed = await channelMessages(h);
  assert.deepEqual(committed.map((message) => message.content), [
    "[Attachment]\n\n[One or more attachments unavailable]",
    "[Attachment]\n\n[One or more attachments unavailable]",
  ]);
  for (const message of committed) assert.deepEqual(await attachmentsOf(h, message.id), []);
  // Occurrence-local: this message's file is unavailable; the asset itself is not marked bad (the scope can be added).
  const assets = await db.select({ state: externalAttachmentAssets.state }).from(externalAttachmentAssets)
    .where(eq(externalAttachmentAssets.provider, "feishu"));
  assert.equal(assets.length, 2);
  const [noScopeJob] = await db.execute(sql`SELECT j.last_error_class AS reason FROM external_attachment_transfer_jobs j
    JOIN external_attachment_assets a ON a.id = j.asset_id WHERE a.provider_file_id = ${`${noScope}:image:img_v3_noscope`}`)
    .then((result) => (result as unknown as { rows: Array<{ reason: string | null }> }).rows);
  const [externalJob] = await db.execute(sql`SELECT j.last_error_class AS reason FROM external_attachment_transfer_jobs j
    JOIN external_attachment_assets a ON a.id = j.asset_id WHERE a.provider_file_id = ${`${external}:file:file_v3_external`}`)
    .then((result) => (result as unknown as { rows: Array<{ reason: string | null }> }).rows);
  assert.equal(noScopeJob?.reason, "feishu_scope_missing");
  assert.equal(externalJob?.reason, "provider_conversation_external");
  assert.ok(h.logs.some((line) => line.includes("attachment_unavailable reason=feishu_scope_missing")));
  assert.ok(!h.logs.some((line) => line.includes(noScope) || line.includes("img_v3_noscope")), "no message id or key in a log line");
});

test("② the owner's card reads a missing read scope from the latest Feishu file; a later file that comes in clears it", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, attachments: {} });
  const [install] = await db.select({ id: externalAppInstalls.id }).from(externalAppInstalls).where(eq(externalAppInstalls.registrationId, h.registrationId));
  const connection = { registrationId: h.registrationId, installId: install!.id };
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), []);
  const refused = om();
  fake.addResource({ messageId: refused, key: "img_v3_refused", type: "image", bytes: png(100), contentType: "image/png" });
  fake.injectFault("resource", { kind: "error_code", code: 99991672, httpStatus: 403 });
  await h.deliver(fileMessage(h, refused, "image", { image_key: "img_v3_refused" }));
  await h.drainWithFiles();
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), ["im:message:readonly"]);
  // Only a page that asks is told: the answer an older page gets is still the one its strict parser reads
  // (`missingScopes` of `im:resource` at most; peng, Tenny #18045).
  const as = { serverId: h.serverId, requestingUserId: h.ownerId };
  assert.deepEqual(await h.runtime.controlPlane.outboundNotes(as), { missingScopes: [], unsentFiles: [] });
  assert.deepEqual(await h.runtime.controlPlane.outboundNotes({ ...as, readScope: false }), { missingScopes: [], unsentFiles: [] });
  assert.deepEqual(await h.runtime.controlPlane.outboundNotes({ ...as, readScope: true }), { missingScopes: ["im:message:readonly"], unsentFiles: [] });
  // The owner adds the scope: the next file comes in, and the card no longer asks.
  const later = om();
  fake.addResource({ messageId: later, key: "img_v3_later", type: "image", bytes: png(100), contentType: "image/png" });
  await h.deliver(fileMessage(h, later, "image", { image_key: "img_v3_later" }));
  await h.drainWithFiles();
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), []);
});

test("② the read-scope banner stays when a file fetched before the refusal is attached after it (no new request)", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, attachments: {} });
  const [install] = await db.select({ id: externalAppInstalls.id }).from(externalAppInstalls).where(eq(externalAppInstalls.registrationId, h.registrationId));
  const connection = { registrationId: h.registrationId, installId: install!.id };
  // A: downloaded while the scope still works.
  const early = om();
  fake.addResource({ messageId: early, key: "img_v3_early", type: "image", bytes: png(100), contentType: "image/png" });
  await h.deliver(fileMessage(h, early, "image", { image_key: "img_v3_early" }));
  await h.drainWithFiles();
  h.advance(60_000);
  // B (the same connection): the scope is removed; Feishu refuses it.
  const refused = om();
  fake.addResource({ messageId: refused, key: "img_v3_refused_late", type: "image", bytes: png(100), contentType: "image/png" });
  fake.injectFault("resource", { kind: "error_code", code: 99991672, httpStatus: 403 });
  await h.deliver(fileMessage(h, refused, "image", { image_key: "img_v3_refused_late" }));
  await h.drainWithFiles();
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), ["im:message:readonly"]);
  // A's already-fetched file is attached again later (its fact changes, no request to Feishu): it proves nothing about
  // the scope now, so the banner stays.
  h.advance(60_000);
  const requests = resourceRequests().length;
  const [earlyAsset] = await db.select({ id: externalAttachmentAssets.id }).from(externalAttachmentAssets)
    .where(and(eq(externalAttachmentAssets.provider, "feishu"), sql`${externalAttachmentAssets.providerFileId} LIKE ${`${early}:%`}`));
  await db.update(externalAttachmentMessageFacts).set({ updatedAt: h.now() })
    .where(eq(externalAttachmentMessageFacts.assetId, earlyAsset!.id));
  assert.equal(resourceRequests().length, requests);
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), ["im:message:readonly"]);
  // A file whose download starts after the refusal and comes in clears it.
  h.advance(60_000);
  const later = om();
  fake.addResource({ messageId: later, key: "img_v3_after", type: "image", bytes: png(100), contentType: "image/png" });
  await h.deliver(fileMessage(h, later, "image", { image_key: "img_v3_after" }));
  await h.drainWithFiles();
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), []);
});

test("② the read-scope banner follows Feishu's latest answer: a file that failed for a while, then downloads after a refusal, clears it", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, attachments: {} });
  const [install] = await db.select({ id: externalAppInstalls.id }).from(externalAppInstalls).where(eq(externalAppInstalls.registrationId, h.registrationId));
  const connection = { registrationId: h.registrationId, installId: install!.id };
  // One post, two images: the first file asked for fails for a while (Feishu unavailable), the second is refused
  // for the scope while the first waits.
  const messageId = om();
  for (const key of ["img_v3_two_a", "img_v3_two_b"]) {
    fake.addResource({ messageId, key, type: "image", bytes: png(100), contentType: "image/png" });
  }
  fake.injectFault("resource", { kind: "server_error" });
  fake.injectFault("resource", { kind: "error_code", code: 99991672, httpStatus: 403 });
  await h.deliver(fileMessage(h, messageId, "post", {
    zh_cn: { title: "", content: [[{ tag: "img", image_key: "img_v3_two_a" }, { tag: "img", image_key: "img_v3_two_b" }]] },
  }));
  await h.inbound().runOnce();
  const first = await h.inbound().processAttachmentOnce();
  h.advance(1_000);
  const second = await h.inbound().processAttachmentOnce();
  assert.deepEqual([first.kind === "retry" ? first.reason : null, second.kind === "unavailable" ? second.reason : null],
    ["feishu_resource_unavailable", "feishu_scope_missing"]);
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), ["im:message:readonly"]);
  // The owner adds the scope; the first file's retry downloads: Feishu's latest answer says the scope works.
  h.advance(60_000);
  await h.drainWithFiles();
  assert.equal((await channelMessages(h)).at(-1)!.content, "[Attachment]\n\n[One or more attachments unavailable]");
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), []);
});

test("② the read-scope banner: a download whose storage write lands after a newer refusal does not clear it", async ({ seed, db }) => {
  let slowWrite: (() => void) | null = null;
  const h = await createFeishuInboundHarness(seed, db, fake, {
    chatId: CHAT,
    attachments: { onPut: () => { slowWrite?.(); } },
  });
  const [install] = await db.select({ id: externalAppInstalls.id }).from(externalAppInstalls).where(eq(externalAppInstalls.registrationId, h.registrationId));
  const connection = { registrationId: h.registrationId, installId: install!.id };
  const messageId = om();
  for (const key of ["img_v3_slow_a", "img_v3_slow_b"]) {
    fake.addResource({ messageId, key, type: "image", bytes: png(188), contentType: "image/png" });
  }
  await h.deliver(fileMessage(h, messageId, "post", {
    zh_cn: { title: "", content: [[{ tag: "img", image_key: "img_v3_slow_a" }, { tag: "img", image_key: "img_v3_slow_b" }]] },
  }));
  await h.inbound().runOnce();
  // Both files inspected.
  assert.equal((await h.inbound().processAttachmentOnce()).kind, "metadata_ready");
  assert.equal((await h.inbound().processAttachmentOnce()).kind, "metadata_ready");
  h.advance(1_000);
  // A: Feishu's bytes are read, then the object-storage write takes a minute.
  slowWrite = () => { h.advance(60_000); slowWrite = null; };
  const requests = resourceRequests().length;
  assert.equal((await h.inbound().processAttachmentOnce()).kind, "stored");
  assert.ok(resourceRequests().length > requests, "A was read from Feishu in this pass");
  // B: Feishu refused it for the scope half way through A's write (after A's answer, before A's write landed).
  h.advance(-30_000);
  fake.injectFault("resource", { kind: "error_code", code: 99991672, httpStatus: 403 });
  const refusal = await h.inbound().processAttachmentOnce();
  assert.equal(refusal.kind === "unavailable" ? refusal.reason : null, "feishu_scope_missing");
  h.advance(60_000);
  await h.drainWithFiles();
  // Feishu's latest answer is the refusal.
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), ["im:message:readonly"]);
});

test("② Feishu's rate-limit reset is waited for in full: no request before it; an hour's reset ends the file at once", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, attachments: {} });
  const messageId = om();
  fake.addResource({ messageId, key: "img_v3_limited", type: "image", bytes: png(500), contentType: "image/png" });
  fake.injectFault("resource", { kind: "rate_limited", resetSeconds: 20 * 60 });
  await h.deliver(fileMessage(h, messageId, "image", { image_key: "img_v3_limited" }));
  await h.inbound().runOnce();
  const limited = await h.inbound().processAttachmentOnce();
  assert.equal(limited.kind, "retry");
  const waitMs = limited.kind === "retry" ? limited.retryAt.getTime() - h.now().getTime() : 0;
  assert.ok(waitMs > 20 * 60_000 - 10_000 && waitMs <= 20 * 60_000, `waits for Feishu's 20-minute reset (${waitMs} ms)`);
  const requests = resourceRequests().length;
  h.advance(11 * 60_000);
  assert.equal((await h.inbound().processAttachmentOnce()).kind, "empty", "not asked again at minute 11");
  assert.equal(resourceRequests().length, requests);
  h.advance(9 * 60_000 + 1_000);
  await h.drainWithFiles();
  assert.equal((await channelMessages(h)).at(-1)!.content, "[Attachment]");

  // Feishu asks for an hour: the group would wait that long, so the file ends now and the message commits.
  const hour = om();
  fake.addResource({ messageId: hour, key: "img_v3_hour", type: "image", bytes: png(500), contentType: "image/png" });
  fake.injectFault("resource", { kind: "rate_limited", resetSeconds: 3_600 });
  await h.deliver(fileMessage(h, hour, "image", { image_key: "img_v3_hour" }));
  await h.inbound().runOnce();
  const ended = await h.inbound().processAttachmentOnce();
  assert.equal(ended.kind === "unavailable" ? ended.reason : null, "provider_attachment_retry_exhausted");
  const afterHour = resourceRequests().length;
  await h.drainWithFiles();
  assert.equal(resourceRequests().length, afterHour, "Feishu is not asked again before its reset");
  assert.equal((await channelMessages(h)).at(-1)!.content, "[Attachment]\n\n[One or more attachments unavailable]");
});

test("② each bridge's attachment worker claims its own files: Slack's worker leaves a Feishu file alone", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, attachments: {} });
  const messageId = om();
  fake.addResource({ messageId, key: "img_v3_scoped", type: "image", bytes: png(100), contentType: "image/png" });
  await h.deliver(fileMessage(h, messageId, "image", { image_key: "img_v3_scoped" }));
  await h.inbound().runOnce();
  const untouchable = new Proxy({ now: h.now }, {
    get(target, key) {
      if (key === "now") return target.now;
      throw new Error("the Slack worker must not touch a Feishu file");
    },
  });
  assert.deepEqual(await processExternalInboundAttachmentOnce({
    db, leaseOwner: "slack-inbound-attachment-test", provider: "slack",
    dependencies: untouchable as Parameters<typeof processExternalInboundAttachmentOnce>[0]["dependencies"],
  }), { kind: "empty" });
  await h.drainWithFiles();
  const [message] = await channelMessages(h);
  assert.equal((await attachmentsOf(h, message!.id)).length, 1);
});

test("② with feishu_bridge_inbound_files_v0 off (a rolling deploy), files keep their placeholders and nothing is downloaded; on, the next file comes in", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, attachments: { filesFlag: false } });
  const off = { messageId: om(), key: "img_v3_flagoff" };
  fake.addResource({ ...off, type: "image", bytes: png(500), contentType: "image/png" });
  await h.deliver(fileMessage(h, off.messageId, "image", { image_key: off.key }));
  await h.drainWithFiles();
  const [placeholder] = await channelMessages(h);
  assert.equal(placeholder!.content, "[飞书图片消息，暂不支持同步]", "handed off as feishu.v1, as before this release");
  assert.deepEqual(await attachmentsOf(h, placeholder!.id), []);
  assert.equal((await db.select().from(externalAttachmentAssets).where(eq(externalAttachmentAssets.provider, "feishu"))).length, 0,
    "no file handed off: a replica of the release before has nothing it cannot read");
  assert.equal(resourceRequests().length, 0);

  // Every replica runs this release: the switch goes on.
  await setFeishuInboundFilesFlag(db, true);
  const on = { messageId: om(), key: "img_v3_flagon" };
  fake.addResource({ ...on, type: "image", bytes: png(500), contentType: "image/png" });
  await h.deliver(fileMessage(h, on.messageId, "image", { image_key: on.key }));
  await h.drainWithFiles();
  const [, attached] = await channelMessages(h);
  assert.equal(attached!.content, "[Attachment]");
  assert.equal((await attachmentsOf(h, attached!.id)).length, 1);
});

test("② a file that keeps failing is retried for 30 minutes, then left unavailable: its message and the group's next one commit", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, attachments: {} });
  const messageId = om();
  fake.addResource({ messageId, key: "img_v3_flaky", type: "image", bytes: png(500), contentType: "image/png" });
  fake.injectFault("resource", { kind: "server_error" });
  await h.deliver(fileMessage(h, messageId, "image", { image_key: "img_v3_flaky" }));
  await h.deliver(h.sender.messageReceived({ messageId: om(), chatId: h.chatId, senderOpenId: ALICE, messageType: "text", content: { text: "the next one" } }));
  await h.inbound().runOnce();
  const first = await h.inbound().processAttachmentOnce();
  assert.equal(first.kind, "retry");
  assert.equal(first.kind === "retry" ? first.reason : null, "feishu_resource_unavailable");
  assert.equal((await channelMessages(h)).length, 0, "the group's next message waits behind the file");

  // The window has passed, but a file always gets INBOUND_ATTACHMENT_MIN_ATTEMPTS tries.
  h.advance(INBOUND_ATTACHMENT_RETRY_WINDOW_MS + 1_000);
  for (let attempt = 2; attempt < INBOUND_ATTACHMENT_MIN_ATTEMPTS; attempt += 1) {
    fake.injectFault("resource", { kind: "server_error" });
    const retried = await h.inbound().processAttachmentOnce();
    assert.equal(retried.kind, "retry", `try ${attempt}`);
    h.advance(15 * 60_000);
  }
  fake.injectFault("resource", { kind: "server_error" });
  const last = await h.inbound().processAttachmentOnce();
  assert.equal(last.kind, "unavailable");
  assert.equal(last.kind === "unavailable" ? last.reason : null, "provider_attachment_retry_exhausted");
  await h.drainWithFiles();
  assert.deepEqual((await channelMessages(h)).map((message) => message.content), [
    "[Attachment]\n\n[One or more attachments unavailable]",
    "the next one",
  ]);
  const events = await db.select({ status: externalInboundEvents.status }).from(externalInboundEvents)
    .where(eq(externalInboundEvents.appRegistrationId, h.registrationId));
  assert.ok(events.every((event) => event.status === "committed"), "nothing lost to payload_expired");
});

test("② the read-scope banner: a file left out for another reason keeps it; a file that comes in clears it", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, attachments: {} });
  const [install] = await db.select({ id: externalAppInstalls.id }).from(externalAppInstalls).where(eq(externalAppInstalls.registrationId, h.registrationId));
  const connection = { registrationId: h.registrationId, installId: install!.id };
  const refused = om();
  fake.addResource({ messageId: refused, key: "img_v3_scope", type: "image", bytes: png(100), contentType: "image/png" });
  fake.injectFault("resource", { kind: "error_code", code: 99991672, httpStatus: 403 });
  await h.deliver(fileMessage(h, refused, "image", { image_key: "img_v3_scope" }));
  await h.drainWithFiles();
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), ["im:message:readonly"]);

  // A later file refused for another reason says nothing about the scope.
  const other = om();
  fake.addResource({ messageId: other, key: "file_v3_other", type: "file", bytes: pdf(100), contentType: "application/pdf" });
  fake.injectFault("resource", { kind: "error_code", code: 234003, httpStatus: 400 });
  await h.deliver(fileMessage(h, other, "file", { file_key: "file_v3_other", file_name: "a.pdf" }));
  await h.drainWithFiles();
  assert.equal((await channelMessages(h)).at(-1)!.content, "[Attachment]\n\n[One or more attachments unavailable]");
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), ["im:message:readonly"], "an unrelated failure keeps the banner");
  // Another connection's files are not this one's.
  assert.deepEqual(await feishuBridgeMissingScopes(db, { registrationId: randomUUID(), installId: install!.id }, { readScope: true }), []);

  const later = om();
  fake.addResource({ messageId: later, key: "img_v3_stored", type: "image", bytes: png(100), contentType: "image/png" });
  await h.deliver(fileMessage(h, later, "image", { image_key: "img_v3_stored" }));
  await h.drainWithFiles();
  assert.deepEqual(await feishuBridgeMissingScopes(db, connection, { readScope: true }), []);
});

test("② the Feishu attachment worker never takes another bridge's file", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, attachments: {} });
  const messageId = om();
  fake.addResource({ messageId, key: "img_v3_slackish", type: "image", bytes: png(100), contentType: "image/png" });
  await h.deliver(fileMessage(h, messageId, "image", { image_key: "img_v3_slackish" }));
  await h.inbound().runOnce();
  // The queued file as Slack's worker would see one of its own.
  const [asset] = await db.update(externalAttachmentAssets).set({ provider: "slack" })
    .where(eq(externalAttachmentAssets.providerFileId, `${messageId}:image:img_v3_slackish`)).returning();
  assert.ok(asset);
  assert.deepEqual(await h.inbound().processAttachmentOnce(), { kind: "empty" });
  const [job] = await db.select().from(externalAttachmentTransferJobs).where(eq(externalAttachmentTransferJobs.assetId, asset.id));
  assert.equal(job?.state, "queued");
  assert.equal(job?.attempts, 0);
  assert.equal(resourceRequests().length, 0);
});

test("② a download longer than the lease keeps it: no other worker takes the job mid-download", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, attachments: {} });
  const messageId = om();
  const bytes = png(200_000);
  fake.addResource({ messageId, key: "img_v3_slow", type: "image", bytes, contentType: "image/png" });
  await h.deliver(fileMessage(h, messageId, "image", { image_key: "img_v3_slow" }));
  await h.inbound().runOnce();
  assert.equal((await h.inbound().processAttachmentOnce()).kind, "metadata_ready");

  // The download phase on a worker whose download stalls after its first chunk until the test lets it go.
  let entered!: () => void;
  const downloading = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const api: Pick<FeishuOpenApi, "downloadMessageResource"> = {
    async downloadMessageResource(token, input) {
      const answer = await h.runtime.api.downloadMessageResource(token, input);
      if (!answer.ok) return answer;
      const body = answer.body;
      return {
        ...answer,
        body: (async function* () {
          let first = true;
          for await (const chunk of body) {
            yield chunk;
            if (first) {
              first = false;
              entered();
              await released;
            }
          }
        })(),
      };
    },
  };
  const storedBytes = new Map<string, Buffer>();
  const storage: StorageBackend = {
    async put(key, data) { storedBytes.set(key, Buffer.from(data)); },
    async get(key) { return Readable.from(storedBytes.get(key)!); },
    async delete(key) { storedBytes.delete(key); },
  };
  const slow = processExternalInboundAttachmentOnce({
    db,
    leaseOwner: "feishu-slow-download",
    provider: "feishu",
    leaseRenewIntervalMs: 20,
    dependencies: createFeishuInboundAttachmentWorkerDependencies({
      db, cipher: h.runtime.cipher, api, tokens: h.runtime.tokens, storage,
      maximumFileSizeBytes: async () => 20 * 1024 * 1024, now: h.now,
    }),
  });
  await downloading;
  // Five minutes into the download: well past the 60 s lease it was claimed with.
  h.advance(5 * 60_000);
  const leaseHeld = async () => {
    const [job] = await db.select({ leaseExpiresAt: externalAttachmentTransferJobs.leaseExpiresAt }).from(externalAttachmentTransferJobs)
      .innerJoin(externalAttachmentAssets, eq(externalAttachmentAssets.id, externalAttachmentTransferJobs.assetId))
      .where(eq(externalAttachmentAssets.providerFileId, `${messageId}:image:img_v3_slow`));
    return (job?.leaseExpiresAt?.getTime() ?? 0) > h.now().getTime();
  };
  for (let wait = 0; wait < 100 && !(await leaseHeld()); wait += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(await h.inbound().processAttachmentOnce(), { kind: "empty" }, "the job is still held by the downloading worker");
  release();
  assert.equal((await slow).kind, "stored");
  await h.drainWithFiles();
  const [message] = await channelMessages(h);
  assert.equal((await attachmentsOf(h, message!.id)).length, 1);
  assert.ok([...storedBytes.values()].some((value) => value.equals(bytes)), "the slow worker stored Feishu's bytes");
});
