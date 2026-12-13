// F6b, design "飞书 bridge MVP" 1.1 step 5 (task #botiverse-raft-IM-bridge:#74;
// peng and Tenny's conditions): preflight and the first enable of pairs waiting
// since pairing. Every case runs the real control plane and F4b's member sync
// against the fake Feishu server, and the inbound runtime for messages a group
// sent while its pair waited.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";

import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import { channels, externalAppIngressEndpoints, externalChannelBindings, integrationAuditEvents, messages, serverMembers } from "../db/schema";
import { createFeishuTestRuntime } from "../test/feishuBridgeFixture";
import { createFeishuInboundHarness, type FeishuInboundHarness } from "../test/feishuBridgeInboundFixture";
import { dbTest as test } from "../test/integration/dbTest";
import { FEISHU_BINDING_PENDING_REASON, FeishuBridgeError, type FeishuBridgeControlPlane } from "./feishuBridgeControlPlane";
import { resetFeishuCredentialRateLimitForTests } from "./feishuBridgeCredentialRateLimit";
import { createFakeFeishuServer, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import { createFeishuOpenApi } from "./feishuBridgeOpenApi";
import { createFeishuBridgeServerRuntimeFromEnv } from "./feishuBridgeServerRuntime";

const CHAT = "oc_enable01";
/** Past the inbound worker's retry of a paused pair's event. */
const FEISHU_PAUSED_RETRY_TEST_MS = 10 * 60_000;
const OTHER_CHAT = "oc_enable02";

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

async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof FeishuBridgeError) return error.code;
    throw error;
  }
  throw new Error("expected a FeishuBridgeError");
}

/** The harness's pair as pairing left it (waiting), with Feishu's callback check done. */
async function pending(seed: Parameters<typeof createFeishuInboundHarness>[0], db: FeishuInboundHarness["db"], options: { verify?: boolean } = {}) {
  const h = await createFeishuInboundHarness(seed, db, fake, { chatId: CHAT, keepPending: true });
  if (options.verify !== false) {
    await db.update(externalAppIngressEndpoints).set({ urlVerifiedAt: new Date() }).where(eq(externalAppIngressEndpoints.id, h.endpointId));
  }
  const as = { serverId: h.serverId, requestingUserId: h.ownerId };
  return { h, as };
}

async function binding(h: FeishuInboundHarness, bindingId = h.bindingId) {
  const [row] = await h.db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, bindingId));
  return row!;
}

async function request(h: FeishuInboundHarness, controlPlane: FeishuBridgeControlPlane, as: { serverId: string; requestingUserId: string }, bindingIds = [h.bindingId]) {
  const state = await controlPlane.load(as);
  const pairs = [];
  for (const id of bindingIds) pairs.push({ bindingId: id, expectedBindingEpoch: (await binding(h, id)).bindingEpoch });
  return { ...as, expectedRegistrationId: state.connection!.registrationId, expectedConnectionEpoch: state.connection!.connectionEpoch, pairs };
}

async function feishuMessages(h: FeishuInboundHarness) {
  return h.db.select().from(messages).where(and(eq(messages.channelId, h.channelId), eq(messages.senderType, "external_projection")))
    .orderBy(asc(messages.seq));
}

async function enableNotices(h: FeishuInboundHarness) {
  const rows = await h.db.select().from(messages).where(and(eq(messages.channelId, h.channelId), eq(messages.systemSubtype, "im_bridge.feishu_pairing")));
  return rows.filter((row) => row.content.includes("turned on syncing"));
}

test("a group's message from the wait is not in the channel before enable and appears once after; enabling twice enables once", async ({ seed, db }) => {
  const { h, as } = await pending(seed, db);
  const controlPlane = h.runtime.controlPlane;
  const messageId = `om_${randomUUID().replace(/-/gu, "")}`;
  await h.deliver(h.sender.messageReceived({ messageId, chatId: CHAT, senderOpenId: "ou_alice0001", content: { text: "sent while waiting" } }));
  await h.drain();
  assert.equal((await feishuMessages(h)).length, 0, "nothing reaches the channel while the pair waits");

  // Preflight checks and writes nothing.
  const checked = await controlPlane.preflight(await request(h, controlPlane, as));
  assert.deepEqual(checked.results, [{ bindingId: h.bindingId, result: "passed" }]);
  assert.equal((await binding(h)).stateReason, FEISHU_BINDING_PENDING_REASON);
  assert.deepEqual(checked.notices, []);

  const asked = await request(h, controlPlane, as);
  const enabled = await controlPlane.enable({ ...asked, groupMsgApprovalConfirmed: true });
  assert.deepEqual(enabled.results, [{ bindingId: h.bindingId, result: "enabled" }]);
  const after = await binding(h);
  assert.equal(after.state, "active");
  assert.equal(after.stateReason, null);
  assert.equal(after.bindingEpoch, asked.pairs[0]!.expectedBindingEpoch + 1);
  assert.equal(enabled.notices.length, 1);
  assert.match(enabled.notices[0]!.content, /turned on syncing this channel with the Feishu group `Group oc_enable01`/u);
  assert.equal(enabled.response.pairs[0]?.state, "active");

  // The confirmation is on record: who stated the group_msg approval, for which pair, when.
  const audit = await db.select().from(integrationAuditEvents).where(eq(integrationAuditEvents.eventType, "im_bridge.feishu_pair_enabled"));
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.actorId, h.ownerId);
  assert.deepEqual((audit[0]!.metadata as Record<string, unknown>).groupMsgApprovalConfirmed, true);
  assert.equal((audit[0]!.metadata as Record<string, unknown>).bindingId, h.bindingId);

  // A double click: the same request again finds the pair moved on; nothing more is written.
  const again = await controlPlane.enable({ ...asked, groupMsgApprovalConfirmed: true });
  assert.deepEqual(again.results, [{ bindingId: h.bindingId, result: "state_changed" }]);
  assert.equal((await binding(h)).bindingEpoch, after.bindingEpoch);
  assert.equal((await enableNotices(h)).length, 1);

  // The held message waits for its next retry (a paused pair's), then goes in.
  h.advance(FEISHU_PAUSED_RETRY_TEST_MS);
  await h.drain();
  const synced = await feishuMessages(h);
  assert.deepEqual(synced.map((row) => row.content), ["sent while waiting"], "the held message arrives once");
  await h.drain();
  assert.equal((await feishuMessages(h)).length, 1);
});

test("an external group keeps the pair waiting (never an external pause), so turning internal again still needs enable, not resume", async ({ seed, db }) => {
  const { h, as } = await pending(seed, db);
  const controlPlane = h.runtime.controlPlane;
  fake.chats.get(CHAT)!.external = true;
  const refused = await controlPlane.enable({ ...await request(h, controlPlane, as), groupMsgApprovalConfirmed: true });
  assert.deepEqual(refused.results, [{ bindingId: h.bindingId, result: "external" }]);
  const waiting = await binding(h);
  assert.equal(waiting.state, "paused");
  assert.equal(waiting.stateReason, FEISHU_BINDING_PENDING_REASON);
  assert.deepEqual(refused.notices, []);

  fake.chats.get(CHAT)!.external = false;
  assert.equal(await refusal(controlPlane.resume({ ...as, bindingId: h.bindingId, expectedBindingEpoch: waiting.bindingEpoch })), "state_changed");
  const enabled = await controlPlane.enable({ ...await request(h, controlPlane, as), groupMsgApprovalConfirmed: true });
  assert.deepEqual(enabled.results, [{ bindingId: h.bindingId, result: "enabled" }]);
});

test("the bot must be in the group by Feishu's own membership answer; an unclear answer keeps the pair waiting", async ({ seed, db }) => {
  const { h, as } = await pending(seed, db);
  const controlPlane = h.runtime.controlPlane;
  // The group's details stay readable from outside it; membership is asked on its own.
  fake.chats.get(CHAT)!.botInChat = false;
  const outside = await controlPlane.enable({ ...await request(h, controlPlane, as), groupMsgApprovalConfirmed: true });
  assert.deepEqual(outside.results, [{ bindingId: h.bindingId, result: "bot_not_in_chat" }]);
  assert.equal((await binding(h)).stateReason, FEISHU_BINDING_PENDING_REASON);

  fake.chats.get(CHAT)!.botInChat = true;
  fake.injectFault("is_in_chat", { kind: "server_error" });
  const unclear = await controlPlane.enable({ ...await request(h, controlPlane, as), groupMsgApprovalConfirmed: true });
  assert.deepEqual(unclear.results, [{ bindingId: h.bindingId, result: "unverified" }]);
  assert.equal((await binding(h)).stateReason, FEISHU_BINDING_PENDING_REASON);
  assert.ok(fake.requests.some((entry) => entry.route === "is_in_chat"));
});

test("each pair is answered for itself: one external group does not hold back the other", async ({ seed, db }) => {
  const { h, as } = await pending(seed, db);
  const controlPlane = h.runtime.controlPlane;
  const second = await seed.channel({ server: { id: h.serverId } as never, members: [{ id: h.ownerId } as never] });
  await controlPlane.pair({ ...as, raftChannelId: second.id, feishuChatId: OTHER_CHAT });
  const [other] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.providerConversationId, OTHER_CHAT));
  fake.chats.get(OTHER_CHAT)!.external = true;
  const result = await controlPlane.enable({ ...await request(h, controlPlane, as, [h.bindingId, other!.id]), groupMsgApprovalConfirmed: true });
  assert.deepEqual(result.results, [
    { bindingId: h.bindingId, result: "enabled" },
    { bindingId: other!.id, result: "external" },
  ]);
  assert.equal((await binding(h, other!.id)).stateReason, FEISHU_BINDING_PENDING_REASON);
});

test("refused before any group is read: outbound not running, callback not proven with the current keys, an old connection, a member, the budget", async ({ seed, db }) => {
  const { h, as } = await pending(seed, db);
  const controlPlane = h.runtime.controlPlane;
  const asked = await request(h, controlPlane, as);
  const before = fake.requests.length;

  // F5's outbound runtime not installed: no first enable (preflight still answers).
  const noOutbound = createFeishuTestRuntime(db, fake, { cipher: h.runtime.cipher, outboundReady: false }).controlPlane;
  assert.equal(await refusal(noOutbound.enable({ ...asked, groupMsgApprovalConfirmed: true })), "outbound_unavailable");

  // A member cannot check or enable.
  const member = await seed.human();
  await db.insert(serverMembers).values({ serverId: h.serverId, userId: member.id, role: "member" });
  assert.equal(await refusal(controlPlane.enable({ ...asked, requestingUserId: member.id, groupMsgApprovalConfirmed: true })), "not_authorized");

  // Per server budget, apart from credential entry's.
  const limited = createFeishuTestRuntime(db, fake, {
    cipher: h.runtime.cipher,
    admitPairCheck: async () => ({ admitted: false, reason: "rate_limited", retryAfterSeconds: 120 }),
  }).controlPlane;
  assert.equal(await refusal(limited.preflight(asked)), "pair_check_rate_limited");

  // A connection the person did not see.
  assert.equal(await refusal(controlPlane.enable({ ...asked, expectedConnectionEpoch: asked.expectedConnectionEpoch + 1, groupMsgApprovalConfirmed: true })), "state_changed");
  assert.equal(fake.requests.slice(before).filter((entry) => entry.route === "chat" || entry.route === "is_in_chat").length, 0);

  // Replacing the Encrypt Key clears the callback proof until Feishu answers with it.
  await controlPlane.replaceCredentials({
    ...as,
    request: { expectedRegistrationId: asked.expectedRegistrationId, expectedConnectionEpoch: asked.expectedConnectionEpoch, encryptKey: "encrypt-replaced" },
  });
  assert.equal(await refusal(controlPlane.enable({ ...asked, groupMsgApprovalConfirmed: true })), "callback_unverified");
  assert.equal((await binding(h)).stateReason, FEISHU_BINDING_PENDING_REASON);
});

test("after a disconnect and a new connection, the old request enables nothing", async ({ seed, db }) => {
  const { h, as } = await pending(seed, db);
  const controlPlane = h.runtime.controlPlane;
  const asked = await request(h, controlPlane, as);
  await controlPlane.disconnect({ ...as, expectedRegistrationId: asked.expectedRegistrationId, expectedConnectionEpoch: asked.expectedConnectionEpoch });
  await controlPlane.connect({ ...as, request: { ...h.credentials } });
  await db.update(externalAppIngressEndpoints).set({ urlVerifiedAt: new Date() }).where(eq(externalAppIngressEndpoints.registrationId, asked.expectedRegistrationId));
  const outcome = await controlPlane.enable({ ...asked, groupMsgApprovalConfirmed: true }).then(
    (value) => value.results.map((entry) => entry.result).join(","),
    (error: unknown) => (error instanceof FeishuBridgeError ? error.code : "thrown"),
  );
  assert.ok(outcome === "state_changed", `refused as changed (got ${outcome})`);
  assert.equal((await binding(h)).state, "revoked");
});

test("a pair whose check fails outright is answered `unverified`; pairs already enabled keep their result and notice", async ({ seed, db }) => {
  const { h, as } = await pending(seed, db);
  const second = await seed.channel({ server: { id: h.serverId } as never, members: [{ id: h.ownerId } as never] });
  await h.runtime.controlPlane.pair({ ...as, raftChannelId: second.id, feishuChatId: OTHER_CHAT });
  const [other] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.providerConversationId, OTHER_CHAT));
  const failing = createFeishuTestRuntime(db, fake, {
    cipher: h.runtime.cipher,
    wrapPairChecks: (sync) => ({
      checkPendingPair: async (input, options) => {
        if (input.bindingId === other!.id) throw new Error("connection reset");
        return sync.checkPendingPair(input, options);
      },
    }),
  }).controlPlane;
  const result = await failing.enable({ ...await request(h, failing, as, [h.bindingId, other!.id]), groupMsgApprovalConfirmed: true });
  assert.deepEqual(result.results, [
    { bindingId: h.bindingId, result: "enabled" },
    { bindingId: other!.id, result: "unverified" },
  ]);
  assert.equal(result.notices.length, 1, "the committed pair's notice is still broadcast");
  assert.equal((await binding(h, other!.id)).stateReason, FEISHU_BINDING_PENDING_REASON);
});

test("resuming by hand needs the bot in the group by Feishu's own answer; otherwise the pair stays paused at its epoch", async ({ seed, db }) => {
  const { h, as } = await pending(seed, db);
  const controlPlane = h.runtime.controlPlane;
  await controlPlane.enable({ ...await request(h, controlPlane, as), groupMsgApprovalConfirmed: true });
  await controlPlane.pause({ ...as, bindingId: h.bindingId, expectedBindingEpoch: (await binding(h)).bindingEpoch });
  const paused = await binding(h);
  // The bot left; the group's details stay readable from outside it.
  fake.chats.get(CHAT)!.botInChat = false;
  assert.equal(await refusal(controlPlane.resume({ ...as, bindingId: h.bindingId, expectedBindingEpoch: paused.bindingEpoch })), "bot_not_in_chat");
  fake.chats.get(CHAT)!.botInChat = true;
  fake.injectFault("is_in_chat", { kind: "server_error" });
  assert.equal(await refusal(controlPlane.resume({ ...as, bindingId: h.bindingId, expectedBindingEpoch: paused.bindingEpoch })), "membership_unverified");
  const still = await binding(h);
  assert.equal(still.state, "paused");
  assert.equal(still.bindingEpoch, paused.bindingEpoch);
  await controlPlane.resume({ ...as, bindingId: h.bindingId, expectedBindingEpoch: paused.bindingEpoch });
  assert.equal((await binding(h)).state, "active");
});

test("a Raft channel archived after pairing keeps its pair waiting; the batch's other pairs go on", async ({ seed, db }) => {
  const { h, as } = await pending(seed, db);
  const controlPlane = h.runtime.controlPlane;
  const second = await seed.channel({ server: { id: h.serverId } as never, members: [{ id: h.ownerId } as never] });
  await controlPlane.pair({ ...as, raftChannelId: second.id, feishuChatId: OTHER_CHAT });
  const [other] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.providerConversationId, OTHER_CHAT));
  await db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, h.channelId));
  const result = await controlPlane.enable({ ...await request(h, controlPlane, as, [h.bindingId, other!.id]), groupMsgApprovalConfirmed: true });
  assert.deepEqual(result.results, [
    { bindingId: h.bindingId, result: "channel_unavailable" },
    { bindingId: other!.id, result: "enabled" },
  ]);
  assert.equal((await binding(h)).stateReason, FEISHU_BINDING_PENDING_REASON);
  assert.equal((await enableNotices(h)).length, 0, "no notice in the archived channel");
  const audit = await db.select().from(integrationAuditEvents).where(eq(integrationAuditEvents.eventType, "im_bridge.feishu_pair_enabled"));
  assert.deepEqual(audit.map((row) => (row.metadata as Record<string, unknown>).bindingId), [other!.id]);
});

test("outbound stopping during a batch: the pairs already enabled keep it, the rest wait and say so", async ({ seed, db }) => {
  const { h, as } = await pending(seed, db);
  const second = await seed.channel({ server: { id: h.serverId } as never, members: [{ id: h.ownerId } as never] });
  await h.runtime.controlPlane.pair({ ...as, raftChannelId: second.id, feishuChatId: OTHER_CHAT });
  const [other] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.providerConversationId, OTHER_CHAT));
  let ready = true;
  const runtime = createFeishuTestRuntime(db, fake, {
    cipher: h.runtime.cipher,
    outboundReady: () => ready,
    wrapPairChecks: (sync) => ({
      checkPendingPair: async (input, options) => {
        const outcome = await sync.checkPendingPair(input, options);
        ready = false;
        return outcome;
      },
    }),
  });
  const result = await runtime.controlPlane.enable({ ...await request(h, runtime.controlPlane, as, [h.bindingId, other!.id]), groupMsgApprovalConfirmed: true });
  assert.deepEqual(result.results, [
    { bindingId: h.bindingId, result: "enabled" },
    { bindingId: other!.id, result: "outbound_unavailable" },
  ]);
  assert.equal((await binding(h, other!.id)).stateReason, FEISHU_BINDING_PENDING_REASON);

  // Stopping while Feishu is read, before the write: nothing is written for that pair either.
  const third = await seed.channel({ server: { id: h.serverId } as never, members: [{ id: h.ownerId } as never] });
  fake.addChat({ chatId: "oc_enable03", name: "Group 3", external: false, chatType: "private", chatMode: "group", members: [] });
  await h.runtime.controlPlane.pair({ ...as, raftChannelId: third.id, feishuChatId: "oc_enable03" });
  const [late] = await db.select().from(externalChannelBindings).where(eq(externalChannelBindings.providerConversationId, "oc_enable03"));
  let readyLate = true;
  const stopping = createFeishuTestRuntime(db, fake, {
    cipher: h.runtime.cipher,
    outboundReady: () => readyLate,
    wrapPairChecks: (sync) => ({
      checkPendingPair: async (input, options) => {
        readyLate = false;
        return sync.checkPendingPair(input, options);
      },
    }),
  });
  const lateResult = await stopping.controlPlane.enable({ ...await request(h, stopping.controlPlane, as, [late!.id]), groupMsgApprovalConfirmed: true });
  assert.deepEqual(lateResult.results, [{ bindingId: late!.id, result: "outbound_unavailable" }]);
  assert.equal((await binding(h, late!.id)).stateReason, FEISHU_BINDING_PENDING_REASON);
});

test("the server runtime's first-enable gate follows F5's outbound runtime: off before start and after stop", async ({ seed, db }) => {
  const { as } = await pending(seed, db);
  const runtime = createFeishuBridgeServerRuntimeFromEnv({
    FEISHU_BRIDGE_SECRET_KEYS: JSON.stringify({ k1: randomBytes(32).toString("base64") }),
    FEISHU_BRIDGE_SECRET_ACTIVE_KEY_ID: "k1",
    FEISHU_BRIDGE_ENVIRONMENT: "test",
    FEISHU_BRIDGE_EVENTS_BASE_URL: "https://api.raft.test/api/im-bridges/feishu/events",
  }, { db, api: createFeishuOpenApi({ region: "feishu", originOverride: fake.baseUrl }), log: () => {} });
  assert.ok(runtime.outbound, "configured");
  const readiness = async () => (await runtime.routes.controlPlane.load(as)).outboundReady;
  assert.equal(await readiness(), false, "not started");
  runtime.outbound!.start();
  try {
    assert.equal(await readiness(), true, "started");
  } finally {
    await runtime.outbound!.stop();
  }
  assert.equal(await readiness(), false, "stopped");
});
