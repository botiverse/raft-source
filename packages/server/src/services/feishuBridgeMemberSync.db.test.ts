// Feishu member sync and chat check (F4b; design "飞书 bridge MVP" 4.4, 6.2;
// peng and Tenny, #botiverse-raft-IM-bridge:#72): names from the group's
// member list, this pair's addressability, departure only from a complete
// list and only for this group, external groups paused from the sync and the
// daily check, privacy freshness, one sync a window across replicas, nothing
// written for a pair that moved during the requests, nothing while the switch
// is off, no identity data in the logs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import {
  externalActorProjections,
  externalAddressabilityProjections,
  externalAppInstalls,
  externalChannelBindings,
  externalMentionFacts,
  featureFlags,
  messages,
} from "../db/schema";
import { createFeishuTestRuntime } from "../test/feishuBridgeFixture";
import { createFeishuInboundHarness, type FeishuInboundHarness } from "../test/feishuBridgeInboundFixture";
import { dbTest as test } from "../test/integration/dbTest";
import { prepareExternalBindingsForChannelConversion } from "./channelConversionPreparation";
import { getChannelExternalMembers } from "./channelService";
import { resetFeishuCredentialRateLimitForTests } from "./feishuBridgeCredentialRateLimit";
import { createFakeFeishuServer, type FakeFeishuChat, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import { createFeishuBridgeControlPlane } from "./feishuBridgeControlPlane";
import { FEISHU_CHAT_EXTERNAL_NOTICE } from "./feishuBridgeInboundWorker";
import { __setFeishuMemberMaintenanceBatchForTests } from "./feishuBridgeInboundRuntime";
import { createFeishuMemberSync } from "./feishuBridgeMemberSync";
import { createFeishuOpenApi } from "./feishuBridgeOpenApi";
import { feishuPairGenerationKey } from "./feishuBridgeSyncClaims";

const CHAT = "oc_members01";
const OTHER_CHAT = "oc_members02";

let fake: FakeFeishuServer;
let chat: FakeFeishuChat;
beforeEach(async () => {
  fake = await createFakeFeishuServer();
  chat = { chatId: CHAT, name: "Members group", external: false, chatType: "private", chatMode: "group", members: [] };
  fake.addChat(chat);
  fake.addChat({ chatId: OTHER_CHAT, name: "Other group", external: false, chatType: "private", chatMode: "group", members: [] });
  resetFeishuCredentialRateLimitForTests();
});
afterEach(async () => {
  await fake.close();
});

const member = (n: number, name = `Member ${n}`) => ({ openId: `ou_member${String(n).padStart(5, "0")}`, name, tenantKey: fake.app.tenantKey });
const om = () => `om_${randomUUID().replace(/-/gu, "")}`;
const requests = (route: string) => fake.requests.filter((request) => request.route === route).length;

async function addressability(h: FeishuInboundHarness, bindingId = h.bindingId) {
  return h.db.select({
    externalActorId: externalActorProjections.externalActorId,
    state: externalAddressabilityProjections.state,
    memberRevision: externalAddressabilityProjections.memberRevision,
    expiresAt: externalAddressabilityProjections.expiresAt,
  }).from(externalAddressabilityProjections)
    .innerJoin(externalActorProjections, eq(externalActorProjections.id, externalAddressabilityProjections.projectionId))
    .where(eq(externalAddressabilityProjections.bindingId, bindingId))
    .orderBy(asc(externalActorProjections.externalActorId));
}

test("the first message of a sender nobody has named yet is committed under the name the group's member list gives; the pair's members list in the channel", async ({ seed, db }) => {
  chat.members.push({ openId: "ou_alice0001", name: "Alice Wang", tenantKey: fake.app.tenantKey }, member(2, "Bob Li"));
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  await h.deliver(h.sender.messageReceived({ messageId: om(), chatId: CHAT, senderOpenId: "ou_alice0001", content: { text: "hi" } }));
  await h.drain();
  const [message] = await db.select().from(messages).where(and(eq(messages.channelId, h.channelId), eq(messages.senderType, "external_projection")));
  const [author] = await db.select().from(externalActorProjections).where(eq(externalActorProjections.id, message!.senderId));
  assert.deepEqual([author!.displayName, author!.actorKind], ["Alice Wang", "human"]);
  assert.deepEqual((await addressability(h)).map((row) => [row.externalActorId, row.state]), [["ou_alice0001", "active"], ["ou_member00002", "active"]]);
  const listed = await getChannelExternalMembers(h.channelId, h.now());
  assert.deepEqual(listed.map((entry) => entry.displayName).sort(), ["Alice Wang", "Bob Li"]);
  // The window is taken: a second unknown sender within 30 minutes does not fetch again.
  const before = requests("members");
  await h.deliver(h.sender.messageReceived({ messageId: om(), chatId: CHAT, senderOpenId: "ou_stranger01", content: { text: "who am I" } }));
  await h.drain();
  assert.equal(requests("members"), before);
});

test("paging: five full pages are a complete list; more than 500 members is a partial list that removes nobody and refreshes only who it shows", async ({ seed, db }) => {
  for (let n = 1; n <= 500; n += 1) chat.members.push(member(n));
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "synced");
  assert.equal(requests("members"), 5);
  assert.equal((await addressability(h)).filter((row) => row.state === "active").length, 500);
  // Member 1 leaves and 60 join: 559 now, the list stops at 500.
  chat.members.splice(0, 1);
  for (let n = 501; n <= 560; n += 1) chat.members.push(member(n));
  h.advance(31 * 60_000);
  const before = await addressability(h);
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "synced_partial");
  const after = await addressability(h);
  const first = after.find((row) => row.externalActorId === member(1).openId)!;
  assert.equal(first.state, "active", "absent from a partial list is not departed");
  assert.equal(first.expiresAt.getTime(), before.find((row) => row.externalActorId === member(1).openId)!.expiresAt.getTime(), "and not refreshed");
  assert.ok(after.length <= 501);
});

test("departure only from a complete list, and only for that group: the member is no longer a candidate or a mention fact there, and still is in another group", async ({ seed, db }) => {
  chat.members.push(member(1, "Alice"), member(2, "Bob"));
  const other = fake.chats.get(OTHER_CHAT)!;
  other.members.push(member(2, "Bob"));
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  // The same registration pairs a second group with a second channel.
  const otherChannel = await seed.channel({ server: { id: h.serverId } as never, members: [] });
  await h.runtime.controlPlane.pair({ serverId: h.serverId, requestingUserId: h.ownerId, raftChannelId: otherChannel.id, feishuChatId: OTHER_CHAT });
  const [otherBinding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.channelId, otherChannel.id));
  await db.update(externalChannelBindings).set({ state: "active", stateReason: null, bindingEpoch: otherBinding!.bindingEpoch + 1 })
    .where(eq(externalChannelBindings.id, otherBinding!.id));
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "synced");
  assert.equal(await h.inbound().memberSync!.syncPair(otherBinding!.id), "synced");

  chat.members.splice(1, 1); // Bob leaves this group only
  h.advance(31 * 60_000);
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "synced");
  assert.equal(await h.inbound().memberSync!.syncPair(otherBinding!.id), "synced", "the other group's own window (its rows last 30 minutes)");
  assert.deepEqual((await addressability(h)).map((row) => [row.externalActorId, row.state]), [[member(1).openId, "active"], [member(2).openId, "removed"]]);
  assert.deepEqual((await addressability(h, otherBinding!.id)).map((row) => [row.externalActorId, row.state]), [[member(2).openId, "active"]]);
  // The member list: gone from this channel, still in the other.
  assert.deepEqual((await getChannelExternalMembers(h.channelId, h.now())).map((entry) => entry.displayName), ["Alice"]);
  assert.deepEqual((await getChannelExternalMembers(otherChannel.id, h.now())).map((entry) => entry.displayName), ["Bob"]);
  // A message here picking Bob makes no mention fact for him; Alice still gets one.
  await h.deliver(h.sender.messageReceived({
    messageId: om(), chatId: CHAT, senderOpenId: member(1).openId, content: { text: "@_user_1 @_user_2" },
    mentions: [{ key: "@_user_1", openId: member(1).openId, name: "Alice" }, { key: "@_user_2", openId: member(2).openId, name: "Bob" }],
  }));
  await h.drain();
  const [posted] = await db.select().from(messages).where(and(eq(messages.channelId, h.channelId), eq(messages.senderType, "external_projection")));
  const facts = await db.select({ actor: externalMentionFacts.externalActorId }).from(externalMentionFacts).where(eq(externalMentionFacts.messageId, posted!.id));
  assert.deepEqual(facts.map((fact) => fact.actor), [member(1).openId]);
});

test("an external group: the sync pauses the pair once with one notice and never lists members; the daily check does the same; Feishu's 232033 counts as external", async ({ seed, db }) => {
  const notices = async (h: FeishuInboundHarness) => (await db.select({ content: messages.content }).from(messages)
    .where(and(eq(messages.channelId, h.channelId), eq(messages.systemSubtype, "im_bridge.feishu_pair_state")))).map((m) => m.content);
  // From the member sync (paired while internal; external since).
  chat.members.push(member(1));
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  chat.external = true;
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "paused_external");
  assert.equal(requests("members"), 0);
  const [paused] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, h.bindingId));
  assert.deepEqual([paused!.state, paused!.stateReason], ["paused", "provider_conversation_external"]);
  assert.deepEqual(await notices(h), [FEISHU_CHAT_EXTERNAL_NOTICE]);
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "not_active", "paused: nothing more");
  assert.deepEqual(await notices(h), [FEISHU_CHAT_EXTERNAL_NOTICE]);

  // From the daily check, through Feishu's refusal 232033.
  for (const via of ["external", "232033"] as const) {
    const local = await createFakeFeishuServer({ app: { appId: `cli_patrol${via}` } });
    const localChat: FakeFeishuChat = { chatId: CHAT, name: "Patrolled", external: false, chatType: "private", chatMode: "group", members: [] };
    local.addChat(localChat);
    try {
      const p = await createFeishuInboundHarness(seed, db, local, { chatId: CHAT });
      if (via === "external") localChat.external = true;
      else local.injectFault("chat", { kind: "error_code", code: 232033, httpStatus: 400 });
      assert.equal(await p.inbound().memberSync!.checkPair(p.bindingId), "paused_external", via);
      assert.equal(local.requests.filter((request) => request.route === "members").length, 0);
      const [b] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, p.bindingId));
      assert.equal(b!.stateReason, "provider_conversation_external");
    } finally {
      await local.close();
    }
  }
});

test("a group Feishu did not say is internal (no `external` field, or a 429) is unverified: no pause, no privacy refresh, counted in the unverified-pairs metric until a check succeeds", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  chat.external = null;
  assert.equal(await h.inbound().memberSync!.checkPair(h.bindingId), "chat_unverified");
  const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, h.bindingId));
  assert.equal(binding!.state, "active");
  assert.equal(await h.inbound().memberSync!.countUnverified([h.bindingId]), 1);
  // Retried after its 30-minute cooldown; a 429 is unverified too.
  h.advance(31 * 60_000);
  fake.injectFault("chat", { kind: "rate_limited" });
  assert.equal(await h.inbound().memberSync!.checkPair(h.bindingId), "chat_unverified");
  h.advance(31 * 60_000);
  chat.external = false;
  assert.equal(await h.inbound().memberSync!.checkPair(h.bindingId), "checked");
  assert.equal(await h.inbound().memberSync!.countUnverified([h.bindingId]), 0);
  assert.ok(h.logs.some((line) => line.includes("chat_external_unstated")) && h.logs.some((line) => line.includes("chat_rate_limited")));
});

test("privacy: a matching class is fresh for 10 minutes after the read; a mismatch cuts the freshness to now (conversion refuses at once) and keeps the class", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  await db.update(externalChannelBindings).set({ privacyClass: "public" }).where(eq(externalChannelBindings.id, h.bindingId));
  chat.chatType = "public";
  assert.equal(await h.inbound().memberSync!.checkPair(h.bindingId), "checked");
  const [fresh] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, h.bindingId));
  assert.ok(fresh!.privacyFreshUntil.getTime() > Date.now() + 9 * 60_000);
  // The group turned private: the next read (here the member sync's) cuts the old proof to now, the class stays.
  chat.chatType = "private";
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "synced");
  const [cut] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, h.bindingId));
  assert.equal(cut!.privacyClass, "public");
  assert.ok(cut!.privacyFreshUntil.getTime() <= h.now().getTime());
  await assert.rejects(db.transaction((tx) => prepareExternalBindingsForChannelConversion(tx, h.serverId, h.channelId, false)), /privacy must be verified/u);
});

test("one sync a window across replicas: two runtimes syncing one pair at once fetch it once; a pair that moved during the requests gets nothing written", async ({ seed, db }) => {
  chat.members.push(member(1));
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const first = h.inbound();
  h.restart(); // another replica: same claims (the shared Redis), its own runtime
  const second = h.inbound();
  const outcomes = await Promise.all([first.memberSync!.syncPair(h.bindingId), second.memberSync!.syncPair(h.bindingId)]);
  assert.deepEqual(outcomes.sort(), ["held", "synced"]);
  assert.equal(requests("members"), 1);

  // During the requests, the pair is removed: the read is not written back.
  const local = await createFakeFeishuServer({ app: { appId: "cli_moving0001" } });
  local.addChat({ chatId: CHAT, name: "Moving", external: false, chatType: "private", chatMode: "group", members: [member(9)] });
  try {
    const p = await createFeishuInboundHarness(seed, db, local, { chatId: CHAT });
    const realApi = createFeishuOpenApi({ region: "feishu", originOverride: local.baseUrl });
    const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, p.bindingId));
    const sync = createFeishuMemberSync({
      db, tokens: p.runtime.tokens, claims: p.claims, now: p.now,
      api: {
        ...realApi,
        listChatMembers: async (token, chatId) => {
          await p.runtime.controlPlane.unpair({ serverId: p.serverId, requestingUserId: p.ownerId, bindingId: p.bindingId, expectedBindingEpoch: binding!.bindingEpoch });
          return realApi.listChatMembers(token, chatId);
        },
      },
    });
    assert.equal(await sync.syncPair(p.bindingId), "pair_changed");
    assert.deepEqual(await addressability(p), []);
  } finally {
    await local.close();
  }
});

test("with feishu_bridge_v0 off nothing calls Feishu; log lines carry no name, open_id or chat_id", async ({ seed, db }) => {
  chat.members.push({ openId: "ou_secretname1", name: "Secret Person", tenantKey: fake.app.tenantKey });
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  await db.update(featureFlags).set({ defaultEnabled: false }).where(eq(featureFlags.key, "feishu_bridge_v0"));
  const before = fake.requests.length;
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "launch_disabled");
  assert.equal(await h.inbound().memberSync!.checkPair(h.bindingId), "launch_disabled");
  await h.inbound().maintainOnce();
  assert.equal(fake.requests.length, before);
  await db.update(featureFlags).set({ defaultEnabled: true }).where(eq(featureFlags.key, "feishu_bridge_v0"));
  fake.injectFault("members", { kind: "server_error" });
  await h.inbound().maintainOnce();
  h.advance(31 * 60_000);
  await h.inbound().maintainOnce();
  assert.ok(h.logs.some((line) => line.includes("member_sync")));
  const joined = h.logs.join("\n");
  for (const leak of ["Secret Person", "ou_secretname1", CHAT, fake.app.tenantKey]) assert.ok(!joined.includes(leak), leak);
});

test("budget (peng #72): over an hour, with two replicas running the maintenance pass every minute and unknown senders arriving, one pair costs at most 14 Feishu business GETs", async ({ seed, db }) => {
  for (const scenario of ["full roster", "group unverified"] as const) {
    const local = await createFakeFeishuServer({ app: { appId: `cli_budget${scenario === "full roster" ? 1 : 2}` } });
    const localChat: FakeFeishuChat = { chatId: CHAT, name: "Budget", external: false, chatType: "private", chatMode: "group", members: [] };
    for (let n = 1; n <= 500; n += 1) localChat.members.push({ openId: `ou_budget${String(n).padStart(5, "0")}`, name: `B${n}`, tenantKey: local.app.tenantKey });
    local.addChat(localChat);
    try {
      const h = await createFeishuInboundHarness(seed, db, local, { chatId: CHAT });
      if (scenario === "group unverified") localChat.external = null;
      const replicaA = h.inbound();
      h.restart();
      const replicaB = h.inbound();
      const business = () => local.requests.filter((request) => request.route === "chat" || request.route === "members").length;
      const start = business();
      for (let minute = 0; minute < 60; minute += 1) {
        await replicaA.maintainOnce();
        await replicaB.maintainOnce();
        await h.deliver(h.sender.messageReceived({ messageId: om(), chatId: CHAT, senderOpenId: `ou_newcomer${minute}`, content: { text: "hi" } }));
        await h.drain();
        h.advance(60_000);
      }
      const used = business() - start;
      assert.ok(used <= 14, `${scenario}: ${used} business GETs in an hour`);
      assert.ok(used >= 2, `${scenario}: it did run (${used})`);
    } finally {
      await local.close();
    }
  }
});

test("cold token cache (peng #72): a token that never comes back lets the message hand off at the deadline as 飞书用户; the late token makes this sync read nothing", async ({ seed, db }) => {
  chat.members.push({ openId: "ou_alice0001", name: "Alice Wang", tenantKey: fake.app.tenantKey });
  let release: (() => void) | undefined;
  const stalled = new Promise<void>((resolve) => { release = resolve; });
  const realTokens = createFeishuTestRuntime(db, fake).tokens;
  const slowTokens = {
    ...realTokens,
    acquire: async (registrationId: string) => {
      await stalled;
      return realTokens.acquire(registrationId);
    },
  };
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, inboundTokens: slowTokens, memberSyncTimeoutMs: 400 });
  await h.deliver(h.sender.messageReceived({ messageId: om(), chatId: CHAT, senderOpenId: "ou_alice0001", content: { text: "hi" } }));
  const started = Date.now();
  await h.drain();
  const waited = Date.now() - started;
  assert.ok(waited < 5_000, `handed off at the deadline, not after the token (${waited} ms)`);
  const [message] = await db.select().from(messages).where(and(eq(messages.channelId, h.channelId), eq(messages.senderType, "external_projection")));
  const [author] = await db.select().from(externalActorProjections).where(eq(externalActorProjections.id, message!.senderId));
  assert.equal(author!.displayName, "飞书用户");
  const before = requests("chat") + requests("members");
  release!();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(requests("chat") + requests("members"), before, "the late token sends nothing for that sync");
});

test("Tenny #72: a maintenance pass walks every active pair a page at a time (none left out past the first page); a pair whose switch is off is not counted unverified", async ({ seed, db }) => {
  const restore = __setFeishuMemberMaintenanceBatchForTests(2);
  try {
    const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
    const bindings = [h.bindingId];
    for (const extra of ["oc_page03", "oc_page04", "oc_page05", "oc_page06"]) {
      fake.addChat({ chatId: extra, name: extra, external: false, chatType: "private", chatMode: "group", members: [] });
      const channel = await seed.channel({ server: { id: h.serverId } as never, members: [] });
      await h.runtime.controlPlane.pair({ serverId: h.serverId, requestingUserId: h.ownerId, raftChannelId: channel.id, feishuChatId: extra });
      const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.channelId, channel.id));
      await db.update(externalChannelBindings).set({ state: "active", stateReason: null, bindingEpoch: binding!.bindingEpoch + 1 })
        .where(eq(externalChannelBindings.id, binding!.id));
      bindings.push(binding!.id);
    }
    fake.chats.get("oc_page06")!.external = true;
    const pass = await h.inbound().maintainOnce();
    assert.equal(pass.checked + pass.synced >= 4, true, JSON.stringify(pass));
    const rows = await db.select().from(externalChannelBindings).where(inArray(externalChannelBindings.id, bindings));
    assert.equal(rows.find((row) => row.providerConversationId === "oc_page06")!.stateReason, "provider_conversation_external",
      "the last page's external group is paused too");
    assert.equal(pass.unverified, 0);
    // Switch off: those pairs are not called unverified (nothing checks them on purpose).
    await db.update(featureFlags).set({ defaultEnabled: false }).where(eq(featureFlags.key, "feishu_bridge_v0"));
    h.advance(25 * 60 * 60_000);
    assert.equal((await h.inbound().maintainOnce()).unverified, 0);
  } finally {
    restore();
  }
});

/** The Open API against this fake, with the member pages' JSON rewritten (page index from 0). */
function apiRewritingMembers(server: FakeFeishuServer, rewrite: (page: number, body: Record<string, unknown>) => Record<string, unknown>) {
  let page = 0;
  return createFeishuOpenApi({
    region: "feishu",
    originOverride: server.baseUrl,
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (!String(input).includes("/members")) return response;
      const body = rewrite(page++, await response.json() as Record<string, unknown>);
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
}

test("peng #72: the group's verdict stands whatever the member list does: a privacy mismatch is recorded even when the first member page fails", async ({ seed, db }) => {
  chat.members.push(member(1));
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  await db.update(externalChannelBindings).set({ privacyClass: "public", privacyFreshUntil: new Date(Date.now() + 3_600_000) })
    .where(eq(externalChannelBindings.id, h.bindingId));
  fake.injectFault("members", { kind: "server_error" });
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "members_unavailable");
  const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, h.bindingId));
  assert.ok(binding!.privacyFreshUntil.getTime() <= Date.now(), "the private group's read cut the public proof");
  await assert.rejects(db.transaction((tx) => prepareExternalBindingsForChannelConversion(tx, h.serverId, h.channelId, false)), /privacy must be verified/u,
    "conversion refuses at once, while the old proof would still have been fresh");
});

test("peng #72: one group read at a time per pair: a check started while a sync's read is still out waits its turn instead of writing beside it", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const realApi = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
  let releaseRead: (() => void) | undefined;
  const slowRead = new Promise<void>((resolve) => { releaseRead = resolve; });
  const slowSync = createFeishuMemberSync({
    db, tokens: h.runtime.tokens, claims: h.claims, now: h.now,
    api: { ...realApi, getChat: async (token, chatId, signal) => { await slowRead; return realApi.getChat(token, chatId, signal); } },
  });
  const syncing = slowSync.syncPair(h.bindingId);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await h.inbound().memberSync!.checkPair(h.bindingId), "held", "the check does not read while the sync's read is out");
  releaseRead!();
  assert.equal(await syncing, "synced");
});

test("peng #72: a member page without `items`, without `has_more`, or with an entry that cannot be read is not a complete list: nobody is removed", async ({ seed, db }) => {
  chat.members.push(member(1), member(2));
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "synced");
  for (const [label, rewrite] of [
    ["no items", (_page: number, body: Record<string, unknown>) => ({ ...body, data: { has_more: false } })],
    ["no has_more", (_page: number, body: Record<string, unknown>) => {
      const data = { ...(body.data as Record<string, unknown>) };
      delete data.has_more;
      data.items = (data.items as unknown[]).slice(0, 1);
      return { ...body, data };
    }],
    ["an unreadable entry", (_page: number, body: Record<string, unknown>) => {
      const data = { ...(body.data as Record<string, unknown>) };
      const items = data.items as Array<Record<string, unknown>>;
      data.items = [items[0], { ...items[1], member_id_type: "user_id" }];
      return { ...body, data };
    }],
  ] as const) {
    h.advance(31 * 60_000);
    const sync = createFeishuMemberSync({ db, tokens: h.runtime.tokens, claims: h.claims, now: h.now, api: apiRewritingMembers(fake, rewrite) });
    const outcome = await sync.syncPair(h.bindingId);
    assert.ok(outcome === "members_unavailable" || outcome === "synced_partial", `${label}: ${outcome}`);
    assert.deepEqual((await addressability(h)).map((row) => row.state), ["active", "active"], label);
  }
});

test("peng #72: Feishu's external refusal 232033 from the member list, on the first page or a later one, pauses the pair once", async ({ seed, db }) => {
  for (const onPage of [0, 1]) {
    const local = await createFakeFeishuServer({ app: { appId: `cli_memext000${onPage}` } });
    const localChat: FakeFeishuChat = { chatId: CHAT, name: "Ext", external: false, chatType: "private", chatMode: "group", members: [] };
    for (let n = 1; n <= 150; n += 1) localChat.members.push({ openId: `ou_ext${String(n).padStart(5, "0")}`, name: `E${n}`, tenantKey: local.app.tenantKey });
    local.addChat(localChat);
    try {
      const h = await createFeishuInboundHarness(seed, db, local, { chatId: CHAT });
      const api = apiRewritingMembers(local, (page, body) => page === onPage ? { code: 232033, msg: "external chat" } : body);
      const sync = createFeishuMemberSync({ db, tokens: h.runtime.tokens, claims: h.claims, now: h.now, api });
      assert.equal(await sync.syncPair(h.bindingId), "paused_external", `page ${onPage}`);
      const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, h.bindingId));
      assert.equal(binding!.stateReason, "provider_conversation_external");
      assert.deepEqual(await addressability(h), [], "the list is dropped");
      const notices = await db.select().from(messages).where(and(eq(messages.channelId, h.channelId), eq(messages.systemSubtype, "im_bridge.feishu_pair_state")));
      assert.equal(notices.length, 1);
    } finally {
      await local.close();
    }
  }
});

test("peng #72: the switch turned off after the group read stops the member request (and any later page)", async ({ seed, db }) => {
  chat.members.push(member(1));
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const realApi = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
  const sync = createFeishuMemberSync({
    db, tokens: h.runtime.tokens, claims: h.claims, now: h.now,
    api: {
      ...realApi,
      getChat: async (token, chatId, signal) => {
        const read = await realApi.getChat(token, chatId, signal);
        await db.update(featureFlags).set({ defaultEnabled: false }).where(eq(featureFlags.key, "feishu_bridge_v0"));
        return read;
      },
    },
  });
  const before = requests("members");
  assert.equal(await sync.syncPair(h.bindingId), "launch_disabled");
  assert.equal(requests("members"), before, "no member page was requested");
});

test("a token Feishu refuses on a later member page fails that sync and is dropped: the next window asks for a fresh one", async ({ seed, db }) => {
  for (let n = 1; n <= 150; n += 1) chat.members.push(member(n));
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const api = apiRewritingMembers(fake, (page, body) => page === 1 ? { code: 99991663, msg: "invalid tenant access token" } : body);
  const sync = createFeishuMemberSync({ db, tokens: h.runtime.tokens, claims: h.claims, now: h.now, api });
  const tokensBefore = requests("token");
  assert.equal(await sync.syncPair(h.bindingId), "members_unavailable");
  assert.deepEqual(await addressability(h), [], "nothing written from a refused round");
  h.advance(31 * 60_000);
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "synced");
  assert.ok(requests("token") > tokensBefore, "a fresh token was requested");
});

test("#82: a member list Feishu refuses for a missing scope (99991672) is logged with its code, and the connection's outbound notes name im:chat:readonly to a page that asks, until a list is read again", async ({ seed, db }) => {
  chat.members.push(member(1, "用户516535"));
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const sync = h.inbound().memberSync!;
  const controlPlane = createFeishuBridgeControlPlane({ db, credentials: null, memberNotes: sync });
  const as = { serverId: h.serverId, requestingUserId: h.ownerId };
  fake.injectFault("members", { kind: "error_code", code: 99991672, httpStatus: 400 });
  assert.equal(await sync.syncPair(h.bindingId), "members_unavailable");
  assert.deepEqual(await addressability(h), [], "nobody in the group can be named or @-ed");
  assert.ok(h.logs.some((line) => line.includes("member_sync members_unavailable kind=refused code=99991672")), h.logs.join("\n"));
  assert.deepEqual(await controlPlane.outboundNotes({ ...as, membersScope: true }), { missingScopes: ["im:chat:readonly"], unsentFiles: [] });
  // A page that does not ask (one from before #82: its strict parser knows the older scopes only) is not told.
  assert.deepEqual(await controlPlane.outboundNotes(as), { missingScopes: [], unsentFiles: [] });
  // Any other failure is no missing scope.
  h.advance(31 * 60_000);
  fake.injectFault("members", { kind: "server_error" });
  assert.equal(await sync.syncPair(h.bindingId), "members_unavailable");
  assert.ok(h.logs.some((line) => line.includes("member_sync members_unavailable kind=unavailable")), h.logs.join("\n"));
  assert.deepEqual((await controlPlane.outboundNotes({ ...as, membersScope: true })).missingScopes, ["im:chat:readonly"], "the last scope refusal stands");
  // The owner adds the scope: the next list is read, the members are current, the note goes away.
  h.advance(31 * 60_000);
  assert.equal(await sync.syncPair(h.bindingId), "synced");
  assert.deepEqual((await addressability(h)).map((row) => [row.externalActorId, row.state]), [[member(1).openId, "active"]]);
  assert.deepEqual(await controlPlane.outboundNotes({ ...as, membersScope: true }), { missingScopes: [], unsentFiles: [] });
});

test("#82: members stay current past the sync window until the next pass has read the list again (no gap every half hour)", async ({ seed, db }) => {
  chat.members.push(member(1, "用户516535"));
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "synced");
  // The window has just passed; the next maintenance pass (every minute) has not run yet, or its requests are out.
  h.advance(30 * 60_000 + 90_000);
  const listed = await getChannelExternalMembers(h.channelId, h.now());
  assert.deepEqual(listed.map((entry) => entry.displayName), ["用户516535"]);
  await h.inbound().maintainOnce();
  h.advance(30 * 60_000 + 90_000);
  assert.deepEqual((await getChannelExternalMembers(h.channelId, h.now())).map((entry) => entry.displayName), ["用户516535"], "renewed by that pass");
});

/** The pair's generation, as the claims key it. */
async function generation(h: FeishuInboundHarness) {
  const [binding] = await h.db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, h.bindingId));
  return { bindingId: binding!.id, bindingEpoch: binding!.bindingEpoch, connectionEpoch: binding!.connectionEpoch };
}

/** A member sync of this harness whose group read waits until `release()`. */
function slowReadSync(h: FeishuInboundHarness) {
  const realApi = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
  let release: (() => void) | undefined;
  const slowRead = new Promise<void>((resolve) => { release = resolve; });
  const sync = createFeishuMemberSync({
    db: h.db, tokens: h.runtime.tokens, claims: h.claims, now: h.now,
    api: { ...realApi, getChat: async (token, chatId, signal) => { await slowRead; return realApi.getChat(token, chatId, signal); } },
  });
  return { sync, release: () => release!() };
}

test("Tenny #73: a sync or a check that finds the group read out gives its window back, so the next one runs; once Feishu is asked the window is spent", async ({ seed, db }) => {
  chat.members.push(member(1));
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const pair = await generation(h);

  // A check's read is out: a sync finds it, asks Feishu nothing, and leaves its 30-minute window.
  const check = slowReadSync(h);
  const checking = check.sync.checkPair(h.bindingId);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "held");
  assert.equal(requests("members"), 0);
  const probe = await h.claims.lock(feishuPairGenerationKey("member-sync", pair), 1);
  assert.equal(probe.kind, "locked", "the member window was given back");
  if (probe.kind === "locked") await h.claims.unlock(feishuPairGenerationKey("member-sync", pair), probe.token);
  check.release();
  assert.equal(await checking, "checked");
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "synced", "the next sync runs at once");
  assert.equal(requests("members"), 1);
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "held", "and spends the window");

  // A sync's read is out: a check finds it and leaves its 30-minute retry window.
  h.advance(25 * 60 * 60_000); // the day's mark has lapsed (the check would read) and the member window is open
  const slow = slowReadSync(h);
  const syncing = slow.sync.syncPair(h.bindingId);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const local = createFeishuMemberSync({ db, tokens: h.runtime.tokens, claims: h.claims, now: h.now, api: createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl }) });
  assert.equal(await local.checkPair(h.bindingId), "held");
  const retry = await h.claims.lock(feishuPairGenerationKey("chat-check", pair), 1);
  assert.equal(retry.kind, "locked", "the check's retry window was given back");
  slow.release();
  assert.equal(await syncing, "synced");
});

test("peng #17813: an external verdict whose read expired before the pause is logged `chat_read_stale`, not `pair_changed`; the pair stays active", async ({ seed, db }) => {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  chat.external = true;
  const realApi = createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl });
  const expired = new AbortController();
  const logs: string[] = [];
  const sync = createFeishuMemberSync({
    db, tokens: h.runtime.tokens, claims: h.claims, now: h.now, log: (line) => logs.push(line),
    api: { ...realApi, getChat: async (token, chatId, signal) => {
      const result = await realApi.getChat(token, chatId, signal);
      expired.abort(); // the read's deadline passes as its answer comes back
      return result;
    } },
  });
  assert.equal(await sync.syncPair(h.bindingId, { signal: expired.signal }), "chat_unverified");
  assert.ok(logs.some((line) => line.includes("member_sync chat_read_stale")), logs.join("\n"));
  assert.ok(!logs.some((line) => line.includes("pair_changed")), logs.join("\n"));
  const [binding] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, h.bindingId));
  assert.equal(binding!.state, "active");
});

type PgliteLike = {
  query: (...args: unknown[]) => Promise<unknown>;
  transaction: <T>(fn: (tx: PgliteLike) => Promise<T>, ...rest: unknown[]) => Promise<T>;
};

/** Statements run inside transactions while `run` runs (PGlite hands each transaction its own client). */
async function statementsIn<T>(db: unknown, run: () => Promise<T>): Promise<{ result: T; statements: number }> {
  const client = (db as { $client: PgliteLike }).$client;
  const original = client.transaction.bind(client);
  let statements = 0;
  client.transaction = (async <R,>(fn: (tx: PgliteLike) => Promise<R>, ...rest: unknown[]) => original(async (tx: PgliteLike) => {
    const query = tx.query.bind(tx);
    tx.query = ((...args: unknown[]) => {
      statements += 1;
      return query(...args);
    }) as PgliteLike["query"];
    return fn(tx);
  }, ...rest)) as PgliteLike["transaction"];
  try {
    return { result: await run(), statements };
  } finally {
    client.transaction = original;
  }
}

test("Tenny #72 a2b03e9f, peng #73: 500 members are written a batch at a time: a first sync, an unchanged refresh and a departure each take a few dozen statements; revisions move only with a state", async ({ seed, db }) => {
  for (let n = 1; n <= 500; n += 1) chat.members.push(member(n));
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  const sync = () => h.inbound().memberSync!.syncPair(h.bindingId);
  const actors = async () => db.select().from(externalActorProjections).where(eq(externalActorProjections.appRegistrationId, h.registrationId))
    .orderBy(asc(externalActorProjections.externalActorId));
  const rows = async () => (await addressability(h)).map((row) => [row.externalActorId, row.state, row.memberRevision]);

  const first = await statementsIn(db, sync);
  assert.equal(first.result, "synced");
  assert.ok(first.statements <= 40, `first sync: ${first.statements} statements`);
  assert.equal((await actors()).length, 500);
  assert.ok((await actors()).every((actor) => actor.actorKind === "human" && actor.projectionRevision === 1));
  const firstRows = await addressability(h);
  assert.ok(firstRows.every((row) => row.state === "active" && row.memberRevision === 1));

  // The same list again: renewed, no revision moves.
  h.advance(31 * 60_000);
  const again = await statementsIn(db, sync);
  assert.equal(again.result, "synced");
  assert.ok(again.statements <= 40, `unchanged refresh: ${again.statements} statements`);
  assert.ok((await actors()).every((actor) => actor.projectionRevision === 1), "no actor revision moved");
  const renewed = await addressability(h);
  assert.ok(renewed.every((row) => row.memberRevision === 1 && row.expiresAt > firstRows[0]!.expiresAt), "renewed, same revision");

  // Member 1 leaves, member 2 is renamed, member 3 is listed without a name (the stored one stays).
  chat.members.splice(0, 3, { ...member(2), name: "Renamed" }, { ...member(3), name: "  " });
  h.advance(31 * 60_000);
  const departed = await statementsIn(db, sync);
  assert.equal(departed.result, "synced");
  assert.ok(departed.statements <= 40, `departure: ${departed.statements} statements`);
  const byId = new Map((await actors()).map((actor) => [actor.externalActorId, actor]));
  assert.equal(byId.get(member(2).openId)!.displayName, "Renamed");
  assert.equal(byId.get(member(2).openId)!.projectionRevision, 2);
  assert.equal(byId.get(member(3).openId)!.displayName, "Member 3");
  assert.equal(byId.get(member(3).openId)!.projectionRevision, 1);
  const after = await rows();
  assert.deepEqual(after[0], [member(1).openId, "removed", 2]);
  assert.ok(after.slice(1).every(([, state, revision]) => state === "active" && revision === 1));

  // Member 1 comes back: active again, one more revision.
  chat.members.unshift(member(1));
  h.advance(31 * 60_000);
  assert.equal(await sync(), "synced");
  assert.deepEqual((await rows())[0], [member(1).openId, "active", 3]);
  assert.equal((await addressability(h)).length, 500, "one row per member: no duplicate rows");
});

test("peng #73: a complete list rewrites only this registration's rows: another registration's historical rows under this pair's coordinates stay as they are, a new revision goes above them, and this pair's real leavers are still removed", async ({ seed, db }) => {
  chat.members.push(member(1), member(2), member(3));
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT });
  assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "synced");
  const pairA = await generation(h);
  // Registration B, another app (its own server), whose member has the same open_id as A's member 1.
  const local = await createFakeFeishuServer({ app: { appId: "cli_foreignreg01" } });
  local.addChat({ chatId: OTHER_CHAT, name: "B group", external: false, chatType: "private", chatMode: "group", members: [member(1)] });
  try {
    const p = await createFeishuInboundHarness(seed, db, local, { chatId: OTHER_CHAT });
    assert.equal(await p.inbound().memberSync!.syncPair(p.bindingId), "synced");
    const [bindingB] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, p.bindingId));
    const [installB] = await db.select().from(externalAppInstalls).where(eq(externalAppInstalls.id, bindingB!.installId));
    const [actorB] = await db.select().from(externalActorProjections).where(and(
      eq(externalActorProjections.appRegistrationId, p.registrationId), eq(externalActorProjections.externalActorId, member(1).openId)));
    const [actorA3] = await db.select().from(externalActorProjections).where(and(
      eq(externalActorProjections.appRegistrationId, h.registrationId), eq(externalActorProjections.externalActorId, member(3).openId)));
    const foreign = {
      provider: "feishu", appRegistrationId: p.registrationId, installId: bindingB!.installId, workspaceId: installB!.providerAuthorityId,
      connectionEpoch: pairA.connectionEpoch, bindingId: pairA.bindingId, bindingEpoch: pairA.bindingEpoch, conversationId: CHAT,
      state: "active" as const, memberRevision: 1, observedAt: h.now(), expiresAt: new Date(h.now().getTime() + 3_600_000), updatedAt: h.now(),
    };
    // B's own member under A's binding, and a row of B's above A's member 3's own row.
    const [rowB] = await db.insert(externalAddressabilityProjections).values({ ...foreign, projectionId: actorB!.id, contextRevision: 1 }).returning();
    const [rowAbove] = await db.insert(externalAddressabilityProjections).values({ ...foreign, projectionId: actorA3!.id, contextRevision: 5 }).returning();

    chat.members.splice(0, chat.members.length, member(1)); // members 2 and 3 leave group A
    h.advance(31 * 60_000);
    assert.equal(await h.inbound().memberSync!.syncPair(h.bindingId), "synced");

    const [afterB] = await db.select().from(externalAddressabilityProjections).where(eq(externalAddressabilityProjections.id, rowB!.id));
    const [afterAbove] = await db.select().from(externalAddressabilityProjections).where(eq(externalAddressabilityProjections.id, rowAbove!.id));
    for (const [before, after] of [[rowB!, afterB!], [rowAbove!, afterAbove!]] as const) {
      assert.deepEqual(
        [after.appRegistrationId, after.installId, after.state, after.memberRevision, after.contextRevision],
        [before.appRegistrationId, before.installId, before.state, before.memberRevision, before.contextRevision],
        "another registration's row is left as it was",
      );
    }
    const own = await db.select().from(externalAddressabilityProjections).where(and(
      eq(externalAddressabilityProjections.bindingId, pairA.bindingId), eq(externalAddressabilityProjections.appRegistrationId, h.registrationId)));
    const byActor = new Map(await Promise.all(own.map(async (row) => {
      const [actor] = await db.select().from(externalActorProjections).where(eq(externalActorProjections.id, row.projectionId));
      return [actor!.externalActorId, row] as const;
    })));
    assert.deepEqual([byActor.get(member(1).openId)!.state, byActor.get(member(1).openId)!.memberRevision], ["active", 1]);
    assert.deepEqual([byActor.get(member(2).openId)!.state, byActor.get(member(2).openId)!.memberRevision], ["removed", 2], "A's real leaver is removed");
    assert.deepEqual([byActor.get(member(3).openId)!.state, byActor.get(member(3).openId)!.contextRevision], ["removed", 6],
      "its new revision goes above the foreign row's 5");
  } finally {
    await local.close();
  }
});
