// One channel's IM link over HTTP (routes/imBridgeChannel.ts, #botiverse-raft-IM-bridge:#87): Feishu end to end with
// its real control plane against the fake Feishu server: the connection's group_msg statement (Tenny bcc9e2f2),
// pair + check + enable in one PUT, idempotency, one IM per channel, pause and resume, unlink, the audit rows,
// and who may do what. Slack is not configured in this app (its adapter's own tests: imBridgeProviderAdapters.test.ts).
import assert from "node:assert/strict";

import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import { imBridgeChannelLinkResponseSchema, imBridgeChannelStateResponseSchema, imBridgeConversationsResponseSchema } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { channels, externalAppIngressEndpoints, externalAppInstalls, externalChannelBindings, integrationAuditEvents, messages, serverMembers } from "../db/schema";
import { createFakeFeishuServer, type FakeFeishuServer } from "../services/feishuBridgeFakeServer.testkit";
import { createFeishuTestRuntime, fakeAppCredentials } from "../test/feishuBridgeFixture";
import { enableFeishuLaunchFlag } from "../test/feishuBridgeInboundFixture";
import { createApiTest } from "../test/integration/apiTest";
import type { createHttpClient } from "../test/integration/http";
import type { createSeed } from "../test/integration/seed";
import { FeishuBridgeError, type FeishuBridgeErrorCode } from "../services/feishuBridgeControlPlane";
import type { FeishuBridgeRouteDependencies } from "./feishuBridge";

const FEISHU = "/api/im-bridges/feishu/provisioning";
const state: {
  fake: FakeFeishuServer | null;
  launch: boolean;
  controlPlane: (() => FeishuBridgeRouteDependencies["controlPlane"]) | null;
  failLoad: boolean;
  /** The next enable is refused with this Feishu code (a check that fails after the pair was saved). */
  refuseEnable: FeishuBridgeErrorCode | null;
  /** Runs once, right before the next provider read (a change racing the channel's read). */
  beforeLoad: ((controlPlane: FeishuBridgeRouteDependencies["controlPlane"]) => Promise<void>) | null;
  /** Runs once, right after the next pair is prepared and before its transaction (a change racing a replace). */
  afterPreparePair: ((controlPlane: FeishuBridgeRouteDependencies["controlPlane"]) => Promise<void>) | null;
} = { fake: null, launch: true, controlPlane: null, failLoad: false, refuseEnable: null, beforeLoad: null, afterPreparePair: null };

const test = createApiTest({
  feishuBridgeFactory: (): FeishuBridgeRouteDependencies => {
    // The fake server is replaced per test: one runtime (and its cipher) per fake server, looked up per request.
    const runtimes = new WeakMap<FakeFeishuServer, ReturnType<typeof createFeishuTestRuntime>>();
    const current = () => {
      let runtime = runtimes.get(state.fake!);
      if (!runtime) runtimes.set(state.fake!, runtime = createFeishuTestRuntime(getDb(), state.fake!));
      return runtime.controlPlane;
    };
    state.controlPlane = current;
    const controlPlane = new Proxy(current(), {
      get: (_target, key) => {
        if (key === "load" && state.failLoad) return async () => { throw new Error("feishu read failed"); };
        if (key === "enable" && state.refuseEnable) {
          const code = state.refuseEnable;
          state.refuseEnable = null;
          return async () => { throw new FeishuBridgeError(code); };
        }
        if (key === "load" && state.beforeLoad) {
          return async (input: Parameters<ReturnType<typeof current>["load"]>[0]) => {
            const before = state.beforeLoad;
            state.beforeLoad = null;
            await before?.(current());
            return current().load(input);
          };
        }
        if (key === "preparePair" && state.afterPreparePair) {
          return async (input: Parameters<ReturnType<typeof current>["preparePair"]>[0]) => {
            const prepared = await current().preparePair(input);
            const after = state.afterPreparePair;
            state.afterPreparePair = null;
            await after?.(current());
            return prepared;
          };
        }
        return Reflect.get(current(), key);
      },
    });
    return { controlPlane, isLaunchEnabled: async () => state.launch };
  },
});

beforeEach(async () => {
  state.fake = await createFakeFeishuServer();
  state.fake.addChat({ chatId: "oc_link01", name: "Link group", external: false, chatType: "public", chatMode: "group", members: [] });
  state.fake.addChat({ chatId: "oc_link02", name: "Other group", external: false, chatType: "public", chatMode: "group", members: [] });
  state.launch = true;
  state.failLoad = false;
  state.beforeLoad = null;
  state.afterPreparePair = null;
  state.refuseEnable = null;
});
afterEach(async () => {
  await state.fake?.close();
});

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const path = (channelId: string, suffix = "") => `/api/channels/${channelId}/im-bridge${suffix}`;

async function auditOf(eventType: string) {
  return getDb().select().from(integrationAuditEvents).where(eq(integrationAuditEvents.eventType, eventType));
}

test("link a channel to a Feishu group from channel settings: the statement first, then pair + check + enable in one PUT; idempotent; one IM per channel", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const other = await seed.channel({ server, members: [owner] });
  const asOwner = http.as(owner, server);
  await enableFeishuLaunchFlag(getDb());
  const connected = await (await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)))).json();

  // The channel's state: Feishu is connected but still setting up (callback unverified).
  const before = imBridgeChannelStateResponseSchema.parse(await (await asOwner.get(path(channel.id))).json());
  assert.equal(before.canManage, true);
  assert.equal(before.link, null);
  assert.deepEqual(before.providers.map((provider) => [provider.id, provider.usable, provider.unusableReason]), [
    ["slack", false, "disabled"],
    ["feishu", false, "setting_up"],
  ]);

  // No statement on the connection: refused before anything is paired.
  const noStatement = await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link01" }));
  assert.equal(noStatement.status, 409);
  assert.equal((await noStatement.json()).code, "feishu_group_msg_statement_required");
  assert.equal((await auditOf("im_bridge.link_created")).length, 0);

  const statement = await asOwner.request(`${FEISHU}/group-msg-statement`, json("POST", {
    expectedRegistrationId: connected.connection.registrationId,
    expectedConnectionEpoch: connected.connection.connectionEpoch,
    groupMsgApprovalConfirmed: true,
  }));
  assert.equal(statement.status, 200, await statement.clone().text());
  const [statementRow] = await auditOf("im_bridge.feishu_group_msg_stated");

  // Linked, but its first enable waits: Feishu has not verified the callback yet.
  const waiting = await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link01" }));
  assert.equal(waiting.status, 200, await waiting.clone().text());
  const waitingBody = imBridgeChannelLinkResponseSchema.parse(await waiting.json());
  assert.equal(waitingBody.outcome, "waiting");
  assert.equal(waitingBody.waitingReason, "callback_unverified");
  assert.equal(waitingBody.link?.status, "pending");
  const created = await auditOf("im_bridge.link_created");
  assert.equal(created.length, 1);
  assert.deepEqual(created[0]!.metadata, {
    provider: "feishu", bindingId: waitingBody.link!.bindingId, channelId: channel.id, providerConversationId: "oc_link01", bindingEpoch: 1,
  });
  assert.equal(created[0]!.actorId, owner.id);

  // The same PUT again, once the callback is verified: enabled with the connection's statement.
  await getDb().update(externalAppIngressEndpoints).set({ urlVerifiedAt: new Date() })
    .where(eq(externalAppIngressEndpoints.registrationId, connected.connection.registrationId));
  const linked = imBridgeChannelLinkResponseSchema.parse(await (await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link01" }))).json());
  assert.equal(linked.outcome, "linked");
  assert.equal(linked.link?.status, "syncing");
  const [enabledAudit] = await auditOf("im_bridge.feishu_pair_enabled");
  assert.equal((enabledAudit!.metadata as Record<string, unknown>).groupMsgStatementEventId, statementRow!.id);
  assert.equal((await auditOf("im_bridge.link_created")).length, 1, "no second link");
  const notices = await getDb().select().from(messages).where(and(eq(messages.channelId, channel.id), eq(messages.systemSubtype, "im_bridge.feishu_pairing")));
  assert.equal(notices.length, 2, "paired, then enabled");

  const again = imBridgeChannelLinkResponseSchema.parse(await (await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link01" }))).json());
  assert.equal(again.outcome, "unchanged");

  const elsewhere = await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link02" }));
  assert.equal(elsewhere.status, 409);
  assert.equal((await elsewhere.json()).code, "im_bridge_channel_already_linked");
  // The group is taken: another channel can't have it (the shared words, as Slack says it: choose another; Kirby #87).
  const taken = await asOwner.request(path(other.id), json("PUT", { provider: "feishu", conversationId: "oc_link01" }));
  assert.equal(taken.status, 409);
  assert.equal((await taken.json()).code, "im_bridge_conversation_linked_elsewhere");

  const conversations = imBridgeConversationsResponseSchema.parse(await (await asOwner.get(path(other.id, "/conversations?provider=feishu"))).json());
  assert.deepEqual(conversations.conversations, [
    { id: "oc_link01", name: "Link group", available: false, unavailableReason: "linked_elsewhere", current: false },
    { id: "oc_link02", name: "Other group", available: true, unavailableReason: null, current: false },
  ]);

  const after = imBridgeChannelStateResponseSchema.parse(await (await asOwner.get(path(channel.id))).json());
  assert.deepEqual(after.link?.remoteConversation, { id: "oc_link01", name: "Link group" });
  const feishu = after.providers.find((provider) => provider.id === "feishu")!;
  assert.equal(feishu.usable, true);
  assert.equal(feishu.conversationsPath, `/api/channels/${channel.id}/im-bridge/conversations?provider=feishu`);

  // Slack is off here.
  const slack = await asOwner.request(path(other.id), json("PUT", { provider: "slack", conversationId: "C1" }));
  assert.equal(slack.status, 403);
  assert.equal((await slack.json()).code, "im_bridge_provider_disabled");
});

test("pause, resume and unlink a channel's Feishu link: audited, idempotent; pause and unlink work with the flag off", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const asOwner = http.as(owner, server);
  await enableFeishuLaunchFlag(getDb());
  const connected = await (await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)))).json();
  await asOwner.request(`${FEISHU}/group-msg-statement`, json("POST", {
    expectedRegistrationId: connected.connection.registrationId, expectedConnectionEpoch: connected.connection.connectionEpoch, groupMsgApprovalConfirmed: true,
  }));
  await getDb().update(externalAppIngressEndpoints).set({ urlVerifiedAt: new Date() })
    .where(eq(externalAppIngressEndpoints.registrationId, connected.connection.registrationId));
  const linked = imBridgeChannelLinkResponseSchema.parse(await (await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link01" }))).json());
  assert.equal(linked.outcome, "linked");

  state.launch = false;
  const paused = imBridgeChannelLinkResponseSchema.parse(await (await asOwner.request(path(channel.id, "/pause"), json("POST", {}))).json());
  assert.equal(paused.outcome, "paused");
  assert.equal(paused.link?.status, "paused");
  assert.equal(paused.link?.reason, "manager_paused");
  assert.equal((await asOwner.request(path(channel.id, "/pause"), json("POST", {})).then((response) => response.json())).outcome, "unchanged");
  const refusedResume = await asOwner.request(path(channel.id, "/resume"), json("POST", {}));
  assert.equal(refusedResume.status, 403);
  assert.equal((await refusedResume.json()).code, "im_bridge_provider_disabled");

  state.launch = true;
  // The link the person saw, by id and epoch: an older epoch, or another binding, changes nothing.
  const stale = await asOwner.request(path(channel.id, "/resume"), json("POST", { expectedBindingEpoch: 1 }));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "im_bridge_link_changed");
  const otherBinding = await asOwner.request(path(channel.id, "/resume"), json("POST", { expectedBindingId: "6f1c1f43-7a4c-4d9a-9b55-5f1d3c1e0a99" }));
  assert.equal(otherBinding.status, 409);
  assert.equal((await otherBinding.json()).code, "im_bridge_link_changed");
  const resumed = imBridgeChannelLinkResponseSchema.parse(await (await asOwner.request(path(channel.id, "/resume"), json("POST", {}))).json());
  assert.equal(resumed.outcome, "resumed");
  assert.equal(resumed.link?.status, "syncing");

  state.launch = false;
  const unlinked = imBridgeChannelLinkResponseSchema.parse(await (await asOwner.request(path(channel.id), { method: "DELETE" })).json());
  assert.deepEqual([unlinked.outcome, unlinked.link], ["unlinked", null]);
  const again = imBridgeChannelLinkResponseSchema.parse(await (await asOwner.request(path(channel.id), { method: "DELETE" })).json());
  assert.equal(again.outcome, "unchanged");
  const notLinked = await asOwner.request(path(channel.id, "/pause"), json("POST", {}));
  assert.equal(notLinked.status, 404);
  assert.equal((await notLinked.json()).code, "im_bridge_not_linked");

  // Each audited as its own write left the binding: paired at 1, enabled at 2, paused at 3, resumed at 4, removed at 5.
  const epochs = async (eventType: string) => (await auditOf(eventType)).map((row) => (row.metadata as Record<string, unknown>).bindingEpoch);
  assert.deepEqual(await epochs("im_bridge.link_created"), [1]);
  assert.deepEqual(await epochs("im_bridge.link_paused"), [3]);
  assert.deepEqual(await epochs("im_bridge.link_resumed"), [4]);
  assert.deepEqual(await epochs("im_bridge.link_removed"), [5]);
  for (const [eventType, count] of [["im_bridge.link_created", 1], ["im_bridge.link_paused", 1], ["im_bridge.link_resumed", 1], ["im_bridge.link_removed", 1]] as const) {
    const rows = await auditOf(eventType);
    assert.equal(rows.length, count, eventType);
    assert.equal((rows[0]!.metadata as Record<string, unknown>).provider, "feishu", eventType);
  }
});

test("who may: a member reads (no conversations list), a member can't change it, a guest is refused, a channel they can't open is not found", async ({ seed, http, db }) => {
  const owner = await seed.human();
  const member = await seed.human();
  const guest = await seed.human();
  const server = await seed.server({ owner, members: [member, guest] });
  const open = await seed.channel({ server, members: [owner, member] });
  const hidden = await seed.channel({ server, members: [owner], visibility: "private" });
  const guestChannel = await seed.channel({ server, members: [owner, guest] });
  await db.update(serverMembers).set({ role: "guest", guestChannelId: guestChannel.id })
    .where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, guest.id)));
  await http.as(owner, server).request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)));
  const asMember = http.as(member, server);

  const read = imBridgeChannelStateResponseSchema.parse(await (await asMember.get(path(open.id))).json());
  assert.equal(read.canManage, false);
  assert.ok(read.providers.every((provider) => provider.conversationsPath === null));

  for (const [method, suffix, body] of [
    ["PUT", "", { provider: "feishu", conversationId: "oc_link01" }],
    ["DELETE", "", undefined],
    ["POST", "/pause", {}],
    ["GET", "/conversations?provider=feishu", undefined],
  ] as const) {
    const response = method === "GET" ? await asMember.get(path(open.id, suffix))
      : await asMember.request(path(open.id, suffix), body === undefined ? { method } : json(method, body));
    assert.equal(response.status, 403, `${method} ${suffix}`);
    assert.equal((await response.json()).code, "im_bridge_manager_required");
  }

  const hiddenRead = await asMember.get(path(hidden.id));
  assert.equal(hiddenRead.status, 404);
  assert.equal((await hiddenRead.json()).code, "im_bridge_channel_not_found");

  const guestRead = await http.as(guest, server).get(path(guestChannel.id));
  assert.equal(guestRead.status, 403);
  assert.equal((await guestRead.json()).code, "im_bridges_not_authorized");

  const invalid = await http.as(owner, server).request(path(open.id), json("PUT", { provider: "teams", conversationId: "x" }));
  assert.equal(invalid.status, 400);
});

test("a statement made for another connection epoch enables nothing: checked inside the enable's transaction (Tenny)", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const asOwner = http.as(owner, server);
  await enableFeishuLaunchFlag(getDb());
  const connected = await (await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)))).json();
  const { registrationId, connectionEpoch } = connected.connection;
  await asOwner.request(`${FEISHU}/group-msg-statement`, json("POST", { expectedRegistrationId: registrationId, expectedConnectionEpoch: connectionEpoch, groupMsgApprovalConfirmed: true }));
  const [statementRow] = await auditOf("im_bridge.feishu_group_msg_stated");
  // Paired and waiting (callback unverified), then the callback verifies.
  const waiting = imBridgeChannelLinkResponseSchema.parse(await (await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link01" }))).json());
  assert.equal(waiting.outcome, "waiting");
  await getDb().update(externalAppIngressEndpoints).set({ urlVerifiedAt: new Date() }).where(eq(externalAppIngressEndpoints.registrationId, registrationId));

  // The statement row as it would read after a reconnect raced the enable: made for another connection epoch.
  const metadata = statementRow!.metadata as Record<string, unknown>;
  await getDb().update(integrationAuditEvents).set({ metadata: { ...metadata, connectionEpoch: connectionEpoch + 1 } }).where(eq(integrationAuditEvents.id, statementRow!.id));
  const enable = () => state.controlPlane!().enable({
    serverId: server.id,
    requestingUserId: owner.id,
    expectedRegistrationId: registrationId,
    expectedConnectionEpoch: connectionEpoch,
    pairs: [{ bindingId: waiting.link!.bindingId, expectedBindingEpoch: waiting.link!.bindingEpoch }],
    groupMsgApprovalConfirmed: true,
    groupMsgStatementEventId: statementRow!.id,
  });
  const refused = await enable();
  assert.deepEqual(refused.results, [{ bindingId: waiting.link!.bindingId, result: "state_changed" }]);
  assert.equal((await auditOf("im_bridge.feishu_pair_enabled")).length, 0);
  // And the channel's PUT finds no statement for this connection.
  const required = await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link01" }));
  assert.equal(required.status, 409);
  assert.equal((await required.json()).code, "feishu_group_msg_statement_required");

  await getDb().update(integrationAuditEvents).set({ metadata }).where(eq(integrationAuditEvents.id, statementRow!.id));
  const enabled = await enable();
  assert.deepEqual(enabled.results, [{ bindingId: waiting.link!.bindingId, result: "enabled" }]);
});

test("a channel's link shows only when its provider's own read shows it: none when that read fails", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const asOwner = http.as(owner, server);
  await enableFeishuLaunchFlag(getDb());
  const connected = await (await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)))).json();
  await asOwner.request(`${FEISHU}/group-msg-statement`, json("POST", {
    expectedRegistrationId: connected.connection.registrationId, expectedConnectionEpoch: connected.connection.connectionEpoch, groupMsgApprovalConfirmed: true,
  }));
  await getDb().update(externalAppIngressEndpoints).set({ urlVerifiedAt: new Date() })
    .where(eq(externalAppIngressEndpoints.registrationId, connected.connection.registrationId));
  const linked = imBridgeChannelLinkResponseSchema.parse(await (await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link01" }))).json());
  assert.deepEqual([linked.outcome, linked.link?.remoteConversation], ["linked", { id: "oc_link01", name: "Link group" }]);
  const shown = imBridgeChannelStateResponseSchema.parse(await (await asOwner.get(path(channel.id))).json());
  assert.equal(shown.link?.status, "syncing");

  state.failLoad = true;
  const failed = imBridgeChannelStateResponseSchema.parse(await (await asOwner.get(path(channel.id))).json());
  assert.equal(failed.link, null);
  assert.deepEqual(failed.providers.find((provider) => provider.id === "feishu")?.unusableReason, "unavailable");
  // A change's answer shows the link by the same rule: paused, but not shown while the provider's read fails (Tenny).
  const paused = imBridgeChannelLinkResponseSchema.parse(await (await asOwner.request(path(channel.id, "/pause"), json("POST", {}))).json());
  assert.deepEqual([paused.outcome, paused.link], ["paused", null]);
  // With the flag off the link is still read through the provider (it stays visible and removable).
  state.failLoad = false;
  state.launch = false;
  const off = imBridgeChannelStateResponseSchema.parse(await (await asOwner.get(path(channel.id))).json());
  assert.equal(off.link?.remoteConversation.id, "oc_link01");
});

test("the link the person saw: a relink during the channel's read never shows the retired binding; a disconnect naming another binding changes nothing (peng)", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const asOwner = http.as(owner, server);
  await enableFeishuLaunchFlag(getDb());
  const connected = await (await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)))).json();
  await asOwner.request(`${FEISHU}/group-msg-statement`, json("POST", {
    expectedRegistrationId: connected.connection.registrationId, expectedConnectionEpoch: connected.connection.connectionEpoch, groupMsgApprovalConfirmed: true,
  }));
  const linked = imBridgeChannelLinkResponseSchema.parse(await (await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link01" }))).json());
  const retired = linked.link!;

  state.beforeLoad = async (controlPlane) => {
    const authority = { serverId: server.id, requestingUserId: owner.id };
    await controlPlane.unpair({ ...authority, bindingId: retired.bindingId, expectedBindingEpoch: retired.bindingEpoch });
    await controlPlane.pair({ ...authority, raftChannelId: channel.id, feishuChatId: "oc_link01" });
  };
  const racing = imBridgeChannelStateResponseSchema.parse(await (await asOwner.get(path(channel.id))).json());
  assert.equal(state.beforeLoad, null, "the relink ran inside the channel's read");
  assert.notEqual(racing.link?.bindingId, retired.bindingId);
  const current = imBridgeChannelStateResponseSchema.parse(await (await asOwner.get(path(channel.id))).json()).link!;
  assert.notEqual(current.bindingId, retired.bindingId);

  // A delayed disconnect of the retired link: refused, the new link stays.
  const stale = await asOwner.request(path(channel.id), json("DELETE", { expectedBindingId: retired.bindingId, expectedBindingEpoch: retired.bindingEpoch }));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "im_bridge_link_changed");
  assert.equal(imBridgeChannelStateResponseSchema.parse(await (await asOwner.get(path(channel.id))).json()).link?.bindingId, current.bindingId);
  const removed = imBridgeChannelLinkResponseSchema.parse(await (await asOwner.request(path(channel.id), json("DELETE", {
    expectedBindingId: current.bindingId, expectedBindingEpoch: current.bindingEpoch,
  }))).json());
  assert.equal(removed.outcome, "unlinked");
  const [removedAudit] = (await auditOf("im_bridge.link_removed"));
  assert.equal((removedAudit!.metadata as Record<string, unknown>).bindingId, current.bindingId);
});

test("a connection that needs reauthorization: no picker, its recovery named; listing and linking refused as such (peng)", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const asOwner = http.as(owner, server);
  await enableFeishuLaunchFlag(getDb());
  const connected = await (await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)))).json();
  await getDb().update(externalAppIngressEndpoints).set({ urlVerifiedAt: new Date() })
    .where(eq(externalAppIngressEndpoints.registrationId, connected.connection.registrationId));
  await getDb().update(externalAppInstalls).set({ state: "reauth_required", stateReason: "provider_credentials_invalid" })
    .where(eq(externalAppInstalls.registrationId, connected.connection.registrationId));

  const read = imBridgeChannelStateResponseSchema.parse(await (await asOwner.get(path(channel.id))).json());
  const feishu = read.providers.find((provider) => provider.id === "feishu")!;
  assert.deepEqual([feishu.usable, feishu.unusableReason, feishu.attentionReason, feishu.conversationsPath], [false, "needs_attention", "reauth_required", null]);
  for (const response of [
    await asOwner.get(path(channel.id, "/conversations?provider=feishu")),
    await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link01" })),
  ]) {
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, "im_bridge_provider_needs_attention");
  }
  assert.equal((await auditOf("im_bridge.link_created")).length, 0);
});

test("retrying a waiting link once its connection needs reauthorization answers the shared recovery code (peng)", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const asOwner = http.as(owner, server);
  await enableFeishuLaunchFlag(getDb());
  const connected = await (await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)))).json();
  await asOwner.request(`${FEISHU}/group-msg-statement`, json("POST", {
    expectedRegistrationId: connected.connection.registrationId, expectedConnectionEpoch: connected.connection.connectionEpoch, groupMsgApprovalConfirmed: true,
  }));
  const waiting = imBridgeChannelLinkResponseSchema.parse(await (await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link01" }))).json());
  assert.equal(waiting.outcome, "waiting");
  await getDb().update(externalAppInstalls).set({ state: "reauth_required", stateReason: "provider_credentials_invalid" })
    .where(eq(externalAppInstalls.registrationId, connected.connection.registrationId));
  const retry = await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link01" }));
  assert.equal(retry.status, 409);
  assert.equal((await retry.json()).code, "im_bridge_provider_needs_attention");
});

test("a first PUT whose enable is refused after the pair was saved answers waiting with the code, never a 409 for a pair that stands (peng)", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const asOwner = http.as(owner, server);
  await enableFeishuLaunchFlag(getDb());
  const connected = await (await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)))).json();
  await asOwner.request(`${FEISHU}/group-msg-statement`, json("POST", {
    expectedRegistrationId: connected.connection.registrationId, expectedConnectionEpoch: connected.connection.connectionEpoch, groupMsgApprovalConfirmed: true,
  }));
  state.refuseEnable = "reauth_required";
  const response = await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link01" }));
  assert.equal(response.status, 200, await response.clone().text());
  const body = imBridgeChannelLinkResponseSchema.parse(await response.json());
  assert.deepEqual([body.outcome, body.waitingReason, body.link?.status], ["waiting", "provider_needs_attention", "pending"]);
  assert.equal((await auditOf("im_bridge.link_created")).length, 1);
});

// Changing a channel's link (#87 option A): one PUT naming the link it replaces; the old link goes and the new one
// is saved in one transaction, or nothing changes (Tenny 499a4831).

/** A server with Feishu connected, its statement made and callback verified, and `channel` syncing with oc_link01. */
async function linkedToFeishu(seed: ReturnType<typeof createSeed>, http: ReturnType<typeof createHttpClient>) {
  const owner = await seed.human();
  const member = await seed.human();
  const admin = await seed.human();
  const server = await seed.server({ owner, members: [member, admin] });
  await getDb().update(serverMembers).set({ role: "admin" }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, admin.id)));
  const channel = await seed.channel({ server, members: [owner, member] });
  const other = await seed.channel({ server, members: [owner] });
  const asOwner = http.as(owner, server);
  await enableFeishuLaunchFlag(getDb());
  const connected = await (await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)))).json();
  await asOwner.request(`${FEISHU}/group-msg-statement`, json("POST", {
    expectedRegistrationId: connected.connection.registrationId, expectedConnectionEpoch: connected.connection.connectionEpoch, groupMsgApprovalConfirmed: true,
  }));
  await getDb().update(externalAppIngressEndpoints).set({ urlVerifiedAt: new Date() })
    .where(eq(externalAppIngressEndpoints.registrationId, connected.connection.registrationId));
  const linked = imBridgeChannelLinkResponseSchema.parse(await (await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link01" }))).json());
  assert.equal(linked.outcome, "linked");
  const seen = { bindingId: linked.link!.bindingId, bindingEpoch: linked.link!.bindingEpoch };
  const bindings = async () => getDb().select().from(externalChannelBindings).where(eq(externalChannelBindings.serverId, server.id));
  const pairingNotices = async () => (await getDb().select().from(messages)
    .where(and(eq(messages.channelId, channel.id), eq(messages.systemSubtype, "im_bridge.feishu_pairing")))).length;
  return { owner, member, admin, server, channel, other, asOwner, seen, bindings, pairingNotices };
}

test("changing a channel's Feishu group is one PUT: the old pair removed and the new one saved together, then its first enable; audited with the binding it replaced; a retry is unchanged", async ({ seed, http }) => {
  const { channel, asOwner, seen, bindings, pairingNotices } = await linkedToFeishu(seed, http);
  assert.equal(await pairingNotices(), 2, "paired, enabled");

  const response = await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link02", replaces: seen }));
  assert.equal(response.status, 200, await response.clone().text());
  const body = imBridgeChannelLinkResponseSchema.parse(await response.json());
  assert.deepEqual([body.outcome, body.link?.remoteConversation.id, body.link?.status], ["linked", "oc_link02", "syncing"]);
  const rows = new Map((await bindings()).map((row) => [row.id, row]));
  assert.deepEqual([rows.get(seen.bindingId)!.state, rows.get(seen.bindingId)!.bindingEpoch], ["revoked", seen.bindingEpoch + 1]);
  assert.equal(rows.get(body.link!.bindingId)!.state, "active");
  assert.equal(await pairingNotices(), 5, "then unpaired, paired, enabled");

  const [removed] = await auditOf("im_bridge.link_removed");
  assert.deepEqual(removed!.metadata, {
    provider: "feishu", bindingId: seen.bindingId, channelId: channel.id, providerConversationId: "oc_link01", bindingEpoch: seen.bindingEpoch + 1,
  });
  const created = await auditOf("im_bridge.link_created");
  assert.equal(created.length, 2);
  assert.deepEqual(created.find((row) => row.targetId === body.link!.bindingId)!.metadata, {
    provider: "feishu", bindingId: body.link!.bindingId, channelId: channel.id, providerConversationId: "oc_link02", bindingEpoch: 1, replacedBindingId: seen.bindingId,
  });

  // The same PUT again (its answer lost): the channel already has that group, so nothing more happens.
  const again = imBridgeChannelLinkResponseSchema.parse(await (await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link02", replaces: seen }))).json());
  assert.equal(again.outcome, "unchanged");
  assert.equal((await auditOf("im_bridge.link_removed")).length, 1);
});

test("a change naming a link the channel no longer has is 409 link_changed and changes nothing; with no link left, GET reads none (Tenny ①, ④)", async ({ seed, http }) => {
  const { channel, asOwner, seen, bindings } = await linkedToFeishu(seed, http);
  const before = await bindings();
  for (const replaces of [{ ...seen, bindingEpoch: seen.bindingEpoch + 1 }, { ...seen, bindingId: "6f1c1f43-7a4c-4d9a-9b55-5f1d3c1e0a99" }]) {
    const stale = await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link02", replaces }));
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, "im_bridge_link_changed");
  }
  assert.deepEqual(await bindings(), before);

  // Someone disconnected it meanwhile: the change answers link_changed, and the channel reads back with no link.
  await asOwner.request(path(channel.id), { method: "DELETE" });
  const gone = await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link02", replaces: seen }));
  assert.equal(gone.status, 409);
  assert.equal((await gone.json()).code, "im_bridge_link_changed");
  assert.equal(imBridgeChannelStateResponseSchema.parse(await (await asOwner.get(path(channel.id))).json()).link, null);
  assert.equal((await bindings()).filter((row) => row.state !== "revoked").length, 0);
});

test("the link is compared again inside the transaction, under the channel's lock: changed after the checks, the change is 409 link_changed and nothing is written (Tenny ①)", async ({ seed, http }) => {
  const { owner, server, channel, asOwner, seen, bindings, pairingNotices } = await linkedToFeishu(seed, http);
  // After both writes were prepared (every check before the transaction passed), another manager pauses the link.
  state.afterPreparePair = async (controlPlane) => {
    await controlPlane.pause({ serverId: server.id, requestingUserId: owner.id, bindingId: seen.bindingId, expectedBindingEpoch: seen.bindingEpoch });
  };
  const notices = await pairingNotices();
  const response = await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link02", replaces: seen }));
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.code, "im_bridge_link_changed");
  assert.equal(body.reason, undefined, "someone else changed the link: no connection reason");
  const rows = await bindings();
  assert.deepEqual(rows.map((row) => [row.id, row.state, row.bindingEpoch]), [[seen.bindingId, "paused", seen.bindingEpoch + 1]], "paused by the other manager; nothing removed or paired");
  assert.equal(await pairingNotices(), notices + 1, "only the pause's notice");
  assert.equal((await auditOf("im_bridge.link_removed")).length, 0);
  assert.equal((await auditOf("im_bridge.link_created")).length, 1);
});

test("the connection's group_msg statement is read again inside the transaction: no longer covering it after the checks, the change is 409 link_changed for the connection (confirm it again) and nothing is written (peng #18680, Kirby)", async ({ seed, http }) => {
  const { channel, asOwner, seen, bindings } = await linkedToFeishu(seed, http);
  const before = await bindings();
  const [statementRow] = await auditOf("im_bridge.feishu_group_msg_stated");
  const metadata = statementRow!.metadata as Record<string, unknown>;
  // After both writes were prepared: the statement row reads as made for another connection epoch.
  state.afterPreparePair = async () => {
    await getDb().update(integrationAuditEvents).set({ metadata: { ...metadata, connectionEpoch: Number(metadata.connectionEpoch) + 1 } }).where(eq(integrationAuditEvents.id, statementRow!.id));
  };
  const response = await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link02", replaces: seen }));
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.deepEqual([body.code, body.reason], ["im_bridge_link_changed", "connection_changed"]);
  assert.equal(body.error, "The Feishu connection was just updated. Confirm its access again before changing the link.");
  assert.deepEqual(await bindings(), before);
  assert.equal((await auditOf("im_bridge.link_removed")).length, 0);
});

test("the new group taken by another channel: the writer refuses it and the old link's removal rolls back, whether it was taken before or after the checks", async ({ seed, http }) => {
  const { owner, server, channel, other, asOwner, seen, bindings } = await linkedToFeishu(seed, http);
  const before = await bindings();

  // Taken after the checks: the removal was written in the transaction, then the pair refused, so both roll back.
  state.afterPreparePair = async (controlPlane) => {
    await controlPlane.pair({ serverId: server.id, requestingUserId: owner.id, raftChannelId: other.id, feishuChatId: "oc_link02" });
  };
  const raced = await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link02", replaces: seen }));
  assert.equal(raced.status, 409);
  assert.equal((await raced.json()).code, "im_bridge_conversation_linked_elsewhere");
  const after = new Map((await bindings()).map((row) => [row.id, row]));
  assert.deepEqual(after.get(seen.bindingId), before[0], "the old link is exactly as it was");
  assert.equal(imBridgeChannelStateResponseSchema.parse(await (await asOwner.get(path(channel.id))).json()).link?.bindingId, seen.bindingId);

  // Taken before: the writer answers the same (no early scan), and nothing stays written.
  const taken = await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link02", replaces: seen }));
  assert.equal(taken.status, 409);
  assert.equal((await taken.json()).code, "im_bridge_conversation_linked_elsewhere");
  assert.deepEqual(new Map((await bindings()).map((row) => [row.id, row])).get(seen.bindingId), before[0]);
  assert.equal((await auditOf("im_bridge.link_removed")).length, 0);
});

test("a Feishu group this connection can't read answers exactly as one that does not exist, even when another channel links it; a readable taken one is 409 (Tenny, peng #18680)", async ({ seed, http }) => {
  const { owner, server, channel, other, asOwner, seen, bindings } = await linkedToFeishu(seed, http);
  await state.controlPlane!().pair({ serverId: server.id, requestingUserId: owner.id, raftChannelId: other.id, feishuChatId: "oc_link02" });
  const before = await bindings();
  const changeTo = async (conversationId: string) => {
    const response = await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId, replaces: seen }));
    return { status: response.status, body: await response.json() };
  };
  const readable = await changeTo("oc_link02");
  assert.deepEqual([readable.status, readable.body.code], [409, "im_bridge_conversation_linked_elsewhere"]);

  // Feishu no longer shows the group to this app (the bot left, or it was disbanded): readChat refuses it first.
  state.fake!.chats.delete("oc_link02");
  const hidden = await changeTo("oc_link02");
  const missing = await changeTo("oc_no_such_group");
  assert.deepEqual(hidden, missing);
  assert.deepEqual([hidden.status, hidden.body.code], [409, "im_bridge_conversation_unavailable"]);
  assert.deepEqual(await bindings(), before, "the old link stays");
});

test("a change needs both the unlink and the link permission before anything is written: a member is 403, a manager who can't open the channel 404 (Tenny ②)", async ({ seed, http }) => {
  const { member, admin, server, channel, seen, bindings } = await linkedToFeishu(seed, http);
  const before = await bindings();
  const asMember = http.as(member, server);
  const refused = await asMember.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link02", replaces: seen }));
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).code, "im_bridge_manager_required");

  // An admin who can't open the (private) channel the link is in: not found, as for any change, and nothing written.
  await getDb().update(channels).set({ type: "private" }).where(eq(channels.id, channel.id));
  const notFound = await http.as(admin, server).request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link02", replaces: seen }));
  assert.equal(notFound.status, 404);
  assert.deepEqual(await bindings(), before);
  assert.equal((await auditOf("im_bridge.link_removed")).length, 0);
});

test("after a change commits, a refused first enable leaves the new link waiting; the old one stays removed (Tenny ③)", async ({ seed, http }) => {
  const { channel, asOwner, seen, bindings } = await linkedToFeishu(seed, http);
  state.refuseEnable = "reauth_required";
  const response = await asOwner.request(path(channel.id), json("PUT", { provider: "feishu", conversationId: "oc_link02", replaces: seen }));
  assert.equal(response.status, 200, await response.clone().text());
  const body = imBridgeChannelLinkResponseSchema.parse(await response.json());
  assert.deepEqual([body.outcome, body.waitingReason, body.link?.status], ["waiting", "provider_needs_attention", "pending"]);
  const rows = new Map((await bindings()).map((row) => [row.id, row]));
  assert.equal(rows.get(seen.bindingId)!.state, "revoked");
  assert.equal(rows.get(body.link!.bindingId)!.state, "paused");
});
