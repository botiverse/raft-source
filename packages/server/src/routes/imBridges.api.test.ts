// GET /api/im-bridges over HTTP (routes/imBridges.ts, #botiverse-raft-IM-bridge:#87): every provider listed with
// its flag, the caller's role and a connection summary; links from external_channel_bindings with a member's
// filter; guests refused; no secret in the body. Feishu runs its real control plane against the fake Feishu
// server; Slack is not configured in this app (its adapter answers flag off), as on a deployment without it.
import assert from "node:assert/strict";

import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import { imBridgesOverviewResponseSchema, IM_BRIDGE_PROVIDER_USER_CAPABILITIES } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { externalAppIngressEndpoints, serverMembers } from "../db/schema";
import { createFakeFeishuServer, type FakeFeishuServer } from "../services/feishuBridgeFakeServer.testkit";
import { createFeishuTestRuntime, fakeAppCredentials, FEISHU_TEST_EVENTS_BASE_URL } from "../test/feishuBridgeFixture";
import { createApiTest } from "../test/integration/apiTest";
import type { FeishuBridgeRouteDependencies } from "./feishuBridge";

const FEISHU = "/api/im-bridges/feishu/provisioning";
const OVERVIEW = "/api/im-bridges";
const state: {
  fake: FakeFeishuServer | null;
  launch: boolean;
  failLoad: boolean;
  hideChat: string | null;
  /** Runs once, right before the next provider read (a change racing the overview). */
  beforeLoad: ((controlPlane: FeishuBridgeRouteDependencies["controlPlane"]) => Promise<void>) | null;
  /** Runs once, right after the next provider read: a change landing between the overview's reads. */
  afterLoad: (() => Promise<void>) | null;
  /** Runs right before every scopes read: a change landing between the overview's reads. */
  beforeNotes: (() => Promise<void>) | null;
} = {
  fake: null, launch: true, failLoad: false, hideChat: null, beforeLoad: null, afterLoad: null, beforeNotes: null,
};

const test = createApiTest({
  feishuBridgeFactory: (): FeishuBridgeRouteDependencies => {
    // The fake server is replaced per test: one runtime (and its cipher) per fake server, looked up per request.
    const runtimes = new WeakMap<FakeFeishuServer, ReturnType<typeof createFeishuTestRuntime>>();
    const current = () => {
      let runtime = runtimes.get(state.fake!);
      if (!runtime) runtimes.set(state.fake!, runtime = createFeishuTestRuntime(getDb(), state.fake!));
      return runtime.controlPlane;
    };
    const controlPlane = new Proxy(current(), {
      get: (_target, key) => {
        if (key === "outboundNotes") {
          return async (input: Parameters<ReturnType<typeof current>["outboundNotes"]>[0]) => {
            if (state.beforeNotes) await state.beforeNotes();
            return current().outboundNotes(input);
          };
        }
        if (key !== "load") return Reflect.get(current(), key);
        return async (input: Parameters<ReturnType<typeof current>["load"]>[0]) => {
          if (state.failLoad) throw new Error("Feishu state unreadable");
          const before = state.beforeLoad;
          state.beforeLoad = null;
          if (before) await before(current());
          const loaded = await current().load(input);
          const after = state.afterLoad;
          state.afterLoad = null;
          if (after) await after();
          // A provider rule narrower than the Raft channel filter (as Slack's private-channel evidence): its read drops a pair.
          return state.hideChat ? { ...loaded, pairs: loaded.pairs.filter((pair) => pair.feishuChatId !== state.hideChat) } : loaded;
        };
      },
    });
    return { controlPlane, isLaunchEnabled: async () => state.launch };
  },
});

beforeEach(async () => {
  state.fake = await createFakeFeishuServer();
  state.fake.addChat({ chatId: "oc_overview01", name: "Overview group", external: false, chatType: "public", chatMode: "group", members: [] });
  state.fake.addChat({ chatId: "oc_overview02", name: "Private group", external: false, chatType: "private", chatMode: "group", members: [] });
  state.launch = true;
  state.failLoad = false;
  state.hideChat = null;
  state.beforeLoad = null;
  state.afterLoad = null;
  state.beforeNotes = null;
});
afterEach(async () => {
  await state.fake?.close();
});

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("an owner reads every provider, the Feishu connection's summary and its links with the groups' names; nothing secret", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const asOwner = http.as(owner, server);

  const empty = await asOwner.get(OVERVIEW);
  assert.equal(empty.status, 200, await empty.clone().text());
  assert.equal(empty.headers.get("cache-control"), "no-store");
  const emptyBody = imBridgesOverviewResponseSchema.parse(await empty.json());
  assert.deepEqual(emptyBody.providers.map((provider) => [provider.id, provider.enabled, provider.connection, provider.error]), [
    ["slack", false, null, null],
    ["feishu", true, null, null],
  ]);
  assert.deepEqual(emptyBody.links, []);

  const credentials = fakeAppCredentials(state.fake!);
  const connected = await (await asOwner.request(`${FEISHU}/credentials`, json("POST", credentials))).json();
  const paired = await asOwner.request(`${FEISHU}/channel-pairs`, json("PUT", { raftChannelId: channel.id, feishuChatId: "oc_overview01" }));
  assert.equal(paired.status, 200, await paired.clone().text());
  const pair = (await paired.json()).pairs[0];

  const setup = await asOwner.get(OVERVIEW);
  const setupText = await setup.text();
  for (const secret of [credentials.appSecret, credentials.encryptKey, credentials.verificationToken, credentials.appId, FEISHU_TEST_EVENTS_BASE_URL]) {
    assert.ok(!setupText.includes(secret), `the overview carries no ${secret}`);
  }
  const setupBody = imBridgesOverviewResponseSchema.parse(JSON.parse(setupText));
  const feishu = setupBody.providers.find((provider) => provider.id === "feishu")!;
  assert.equal(feishu.canManage, true);
  assert.equal(feishu.displayName, "Feishu");
  // Feishu's inbound files are off unless their flag is on for the server.
  assert.deepEqual(feishu.capabilities, { ...IM_BRIDGE_PROVIDER_USER_CAPABILITIES.feishu, files: { toIm: true, fromIm: false } });
  assert.deepEqual(feishu.connection, {
    state: "setting_up",
    accountName: connected.connection.tenantName,
    health: { state: "unverified", reason: "callback_unverified" },
    linkCount: 1,
    groupMsgStatement: null,
    registrationId: connected.connection.registrationId,
    connectionEpoch: connected.connection.connectionEpoch,
  });
  assert.deepEqual(setupBody.links, [{
    provider: "feishu",
    raftChannelId: channel.id,
    remoteConversation: { id: "oc_overview01", name: "Overview group" },
    status: "pending",
    reason: "provisioning_preflight_pending",
    bindingId: pair.bindingId,
    bindingEpoch: 1,
  }]);

  await getDb().update(externalAppIngressEndpoints).set({ urlVerifiedAt: new Date() })
    .where(eq(externalAppIngressEndpoints.registrationId, connected.connection.registrationId));
  const verified = imBridgesOverviewResponseSchema.parse(await (await asOwner.get(OVERVIEW)).json());
  assert.equal(verified.providers.find((provider) => provider.id === "feishu")!.connection!.state, "connected");
});

test("a member reads without managing and sees only the links of channels they can open; a guest is refused", async ({ seed, http, db }) => {
  const owner = await seed.human();
  const member = await seed.human();
  const guest = await seed.human();
  const server = await seed.server({ owner, members: [member, guest] });
  const open = await seed.channel({ server, members: [owner, member] });
  const hidden = await seed.channel({ server, members: [owner], visibility: "private" });
  const guestChannel = await seed.channel({ server, members: [owner, guest] });
  await db.update(serverMembers).set({ role: "guest", guestChannelId: guestChannel.id })
    .where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, guest.id)));
  const asOwner = http.as(owner, server);
  await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)));
  for (const [channel, chatId] of [[open, "oc_overview01"], [hidden, "oc_overview02"]] as const) {
    const paired = await asOwner.request(`${FEISHU}/channel-pairs`, json("PUT", { raftChannelId: channel.id, feishuChatId: chatId }));
    assert.equal(paired.status, 200, await paired.clone().text());
  }

  const asMember = imBridgesOverviewResponseSchema.parse(await (await http.as(member, server).get(OVERVIEW)).json());
  assert.ok(asMember.providers.every((provider) => provider.canManage === false));
  // A member is not told the groups' names (only managers read Feishu's group list), nor about hidden channels.
  assert.deepEqual(asMember.links.map((link) => [link.raftChannelId, link.remoteConversation]), [[open.id, { id: "oc_overview01", name: null }]]);
  assert.equal(asMember.providers.find((provider) => provider.id === "feishu")!.connection!.linkCount, 1);

  const asManager = imBridgesOverviewResponseSchema.parse(await (await asOwner.get(OVERVIEW)).json());
  assert.equal(asManager.links.length, 2);

  const refused = await http.as(guest, server).get(OVERVIEW);
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).code, "im_bridges_not_authorized");
});

test("a provider whose flag is off is listed off, with no connection and no links", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const asOwner = http.as(owner, server);
  await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)));
  await asOwner.request(`${FEISHU}/channel-pairs`, json("PUT", { raftChannelId: channel.id, feishuChatId: "oc_overview01" }));

  state.launch = false;
  const body = imBridgesOverviewResponseSchema.parse(await (await asOwner.get(OVERVIEW)).json());
  assert.deepEqual(body.providers.find((provider) => provider.id === "feishu"), {
    id: "feishu",
    displayName: "Feishu",
    enabled: false,
    canManage: true,
    capabilities: { ...IM_BRIDGE_PROVIDER_USER_CAPABILITIES.feishu, files: { toIm: true, fromIm: false } },
    connection: null,
    error: null,
  });
  assert.deepEqual(body.links, []);
});

test("the group_msg statement, once per connection: an owner or admin makes it for the connection they saw; the overview names who and when", async ({ seed, http }) => {
  const owner = await seed.human();
  const member = await seed.human();
  const server = await seed.server({ owner, members: [member] });
  const asOwner = http.as(owner, server);
  const connected = await (await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)))).json();
  const body = {
    expectedRegistrationId: connected.connection.registrationId,
    expectedConnectionEpoch: connected.connection.connectionEpoch,
    groupMsgApprovalConfirmed: true,
  };

  const unconfirmed = await asOwner.request(`${FEISHU}/group-msg-statement`, json("POST", { ...body, groupMsgApprovalConfirmed: false }));
  assert.equal(unconfirmed.status, 400);
  const byMember = await http.as(member, server).request(`${FEISHU}/group-msg-statement`, json("POST", body));
  assert.equal(byMember.status, 403);
  assert.equal((await byMember.json()).code, "feishu_bridge_not_authorized");
  const stale = await asOwner.request(`${FEISHU}/group-msg-statement`, json("POST", { ...body, expectedConnectionEpoch: body.expectedConnectionEpoch + 1 }));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "feishu_state_changed");

  const stated = await asOwner.request(`${FEISHU}/group-msg-statement`, json("POST", body));
  assert.equal(stated.status, 200, await stated.clone().text());
  const { statement } = await stated.json();
  assert.equal(statement.byUserId, owner.id);

  // Members read it too (the Connections row shows it); it is not a secret.
  for (const viewer of [owner, member]) {
    const overview = imBridgesOverviewResponseSchema.parse(await (await http.as(viewer, server).get(OVERVIEW)).json());
    assert.deepEqual(overview.providers.find((provider) => provider.id === "feishu")!.connection!.groupMsgStatement, statement);
  }

  // A reconnection is a new connection: stated for again.
  const disconnected = await asOwner.request(`${FEISHU}/disconnect`, json("POST", {
    expectedRegistrationId: connected.connection.registrationId, expectedConnectionEpoch: connected.connection.connectionEpoch,
  }));
  assert.equal(disconnected.status, 200, await disconnected.clone().text());
  const reconnected = await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)));
  assert.equal(reconnected.status, 200, await reconnected.clone().text());
  const after = imBridgesOverviewResponseSchema.parse(await (await asOwner.get(OVERVIEW)).json());
  assert.equal(after.providers.find((provider) => provider.id === "feishu")!.connection!.groupMsgStatement, null);
});

test("a provider whose state can't be read is marked on its own entry and lists none of its links", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const asOwner = http.as(owner, server);
  await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)));
  await asOwner.request(`${FEISHU}/channel-pairs`, json("PUT", { raftChannelId: channel.id, feishuChatId: "oc_overview01" }));

  state.failLoad = true;
  const response = await asOwner.get(OVERVIEW);
  assert.equal(response.status, 200, await response.clone().text());
  const body = imBridgesOverviewResponseSchema.parse(await response.json());
  const feishu = body.providers.find((provider) => provider.id === "feishu")!;
  assert.equal(feishu.error, "unavailable");
  assert.equal(feishu.connection, null);
  assert.equal(body.providers.find((provider) => provider.id === "slack")!.error, null);
  // Which links the viewer may see is the provider's read's to say: none without it.
  assert.deepEqual(body.links, []);
});

test("only the links the provider's own read shows: a stored pair its read leaves out is neither listed nor counted", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const shown = await seed.channel({ server, members: [owner] });
  const hidden = await seed.channel({ server, members: [owner] });
  const asOwner = http.as(owner, server);
  await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)));
  for (const [channel, chatId] of [[shown, "oc_overview01"], [hidden, "oc_overview02"]] as const) {
    const paired = await asOwner.request(`${FEISHU}/channel-pairs`, json("PUT", { raftChannelId: channel.id, feishuChatId: chatId }));
    assert.equal(paired.status, 200, await paired.clone().text());
  }

  state.hideChat = "oc_overview02";
  const body = imBridgesOverviewResponseSchema.parse(await (await asOwner.get(OVERVIEW)).json());
  assert.deepEqual(body.links.map((link) => link.raftChannelId), [shown.id]);
  assert.equal(body.providers.find((provider) => provider.id === "feishu")!.connection!.linkCount, 1);
});

test("a pair unlinked and relinked while the overview reads is not shown with its retired binding (peng)", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const asOwner = http.as(owner, server);
  await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)));
  await asOwner.request(`${FEISHU}/channel-pairs`, json("PUT", { raftChannelId: channel.id, feishuChatId: "oc_overview01" }));
  const first = imBridgesOverviewResponseSchema.parse(await (await asOwner.get(OVERVIEW)).json());
  const retired = first.links[0]!;

  // After the overview read the stored rows, before the provider's own read.
  state.beforeLoad = async (controlPlane) => {
    const authority = { serverId: server.id, requestingUserId: owner.id };
    await controlPlane.unpair({ ...authority, bindingId: retired.bindingId, expectedBindingEpoch: retired.bindingEpoch });
    await controlPlane.pair({ ...authority, raftChannelId: channel.id, feishuChatId: "oc_overview01" });
  };
  const racing = imBridgesOverviewResponseSchema.parse(await (await asOwner.get(OVERVIEW)).json());
  assert.equal(state.beforeLoad, null, "the relink ran inside the overview's read");
  assert.ok(racing.links.every((link) => link.bindingId !== retired.bindingId), "never the retired binding");

  const after = imBridgesOverviewResponseSchema.parse(await (await asOwner.get(OVERVIEW)).json());
  assert.equal(after.links.length, 1);
  assert.notEqual(after.links[0]!.bindingId, retired.bindingId);
  assert.equal(after.providers.find((provider) => provider.id === "feishu")!.connection!.linkCount, 1);
});

test("a reconnect between the overview's reads: the summary is all of one connection, named by its registration and epoch", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const asOwner = http.as(owner, server);
  const first = (await (await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)))).json()).connection;
  const firstPair = { expectedRegistrationId: first.registrationId, expectedConnectionEpoch: first.connectionEpoch };
  await getDb().update(externalAppIngressEndpoints).set({ urlVerifiedAt: new Date() })
    .where(eq(externalAppIngressEndpoints.registrationId, first.registrationId));
  const stated = await asOwner.request(`${FEISHU}/group-msg-statement`, json("POST", { ...firstPair, groupMsgApprovalConfirmed: true }));
  assert.equal(stated.status, 200, await stated.clone().text());

  const before = imBridgesOverviewResponseSchema.parse(await (await asOwner.get(OVERVIEW)).json()).providers.find((provider) => provider.id === "feishu")!;
  assert.equal(before.connection!.registrationId, first.registrationId);
  assert.equal(before.connection!.connectionEpoch, first.connectionEpoch);
  assert.notEqual(before.connection!.groupMsgStatement, null);

  // The first connection is read, then replaced by another before its scopes are: that statement and that callback
  // check are not reported under the new connection, nor the new one's scopes under the old.
  let second: { registrationId: string; connectionEpoch: number } | null = null;
  state.beforeNotes = async () => {
    state.beforeNotes = null;
    const disconnected = await asOwner.request(`${FEISHU}/disconnect`, json("POST", firstPair));
    assert.equal(disconnected.status, 200, await disconnected.clone().text());
    second = (await (await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)))).json()).connection;
  };
  const racing = imBridgesOverviewResponseSchema.parse(await (await asOwner.get(OVERVIEW)).json()).providers.find((provider) => provider.id === "feishu")!;
  assert.ok(second, "the connection was replaced between the reads");
  const { registrationId, connectionEpoch } = second as { registrationId: string; connectionEpoch: number };
  assert.notDeepEqual([registrationId, connectionEpoch], [first.registrationId, first.connectionEpoch]);
  assert.equal(racing.error, null);
  assert.deepEqual({ ...racing.connection, accountName: null }, {
    state: "setting_up",
    accountName: null,
    health: { state: "unverified", reason: "callback_unverified" },
    linkCount: 0,
    groupMsgStatement: null,
    registrationId,
    connectionEpoch,
  });

  // Still changing on the second read: the entry is unavailable rather than a mix of two connections.
  state.beforeNotes = async () => {
    const current = (await (await asOwner.get(FEISHU)).json()).connection;
    const disconnected = await asOwner.request(`${FEISHU}/disconnect`, json("POST", { expectedRegistrationId: current.registrationId, expectedConnectionEpoch: current.connectionEpoch }));
    assert.equal(disconnected.status, 200, await disconnected.clone().text());
    const reconnected = await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)));
    assert.equal(reconnected.status, 200, await reconnected.clone().text());
  };
  const churning = imBridgesOverviewResponseSchema.parse(await (await asOwner.get(OVERVIEW)).json()).providers.find((provider) => provider.id === "feishu")!;
  assert.equal(churning.error, "unavailable");
  assert.equal(churning.connection, null);
});

test("a member's summary stays with one epoch when the same app is reconnected between the reads (peng)", async ({ seed, http }) => {
  const owner = await seed.human();
  const member = await seed.human();
  const server = await seed.server({ owner, members: [member] });
  const asOwner = http.as(owner, server);
  const asMember = http.as(member, server);
  const connect = async () => {
    const response = await asOwner.request(`${FEISHU}/credentials`, json("POST", fakeAppCredentials(state.fake!)));
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).connection as { registrationId: string; connectionEpoch: number };
  };
  const read = async () => imBridgesOverviewResponseSchema.parse(await (await asMember.get(OVERVIEW)).json()).providers.find((provider) => provider.id === "feishu")!;

  const first = await connect();
  // Members get the same pair their own Feishu read names.
  const provisioning = (await (await asMember.get(FEISHU)).json()).connection;
  const target = { expectedRegistrationId: first.registrationId, expectedConnectionEpoch: first.connectionEpoch };
  await getDb().update(externalAppIngressEndpoints).set({ urlVerifiedAt: new Date() })
    .where(eq(externalAppIngressEndpoints.registrationId, first.registrationId));
  const stated = await asOwner.request(`${FEISHU}/group-msg-statement`, json("POST", { ...target, groupMsgApprovalConfirmed: true }));
  assert.equal(stated.status, 200, await stated.clone().text());
  const before = (await read()).connection!;
  assert.equal(before.registrationId, provisioning.registrationId);
  assert.equal(before.connectionEpoch, provisioning.connectionEpoch);
  assert.ok(before.groupMsgStatement);
  assert.equal(before.health.reason, "binding_required");

  // Reconnected after the summary's first read: the same registration, a new epoch, its callback not yet verified.
  state.afterLoad = async () => {
    const disconnected = await asOwner.request(`${FEISHU}/disconnect`, json("POST", target));
    assert.equal(disconnected.status, 200, await disconnected.clone().text());
    await connect();
  };
  const during = (await read()).connection!;
  assert.equal(state.afterLoad, null, "the reconnect ran between the reads");
  assert.equal(during.registrationId, first.registrationId);
  assert.notEqual(during.connectionEpoch, first.connectionEpoch);
  assert.equal(during.groupMsgStatement, null);
  assert.equal(during.health.reason, "callback_unverified");
});
