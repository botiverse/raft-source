// The Feishu bridge's settings API over HTTP (routes/feishuBridge.ts): literal
// /api/im-bridges/feishu/provisioning routes, the feature flag, the refusals'
// status codes and bodies, and that no response carries a credential.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import { FEISHU_BRIDGE_OUTBOUND_NOTES_MEMBERS_SCOPE_QUERY, FEISHU_BRIDGE_OUTBOUND_NOTES_READ_SCOPE_QUERY } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { externalAppIngressEndpoints, messages, serverMembers } from "../db/schema";
import { createFeishuBridgeControlPlane } from "../services/feishuBridgeControlPlane";
import { admitFeishuCredentialEntry, resetFeishuCredentialRateLimitForTests } from "../services/feishuBridgeCredentialRateLimit";
import { createFakeFeishuServer, type FakeFeishuServer } from "../services/feishuBridgeFakeServer.testkit";
import { createFeishuTestRuntime, fakeAppCredentials } from "../test/feishuBridgeFixture";
import { enableFeishuLaunchFlag } from "../test/feishuBridgeInboundFixture";
import { createApiTest } from "../test/integration/apiTest";
import type { FeishuBridgeRouteDependencies } from "./feishuBridge";

const BASE = "/api/im-bridges/feishu/provisioning";
const state: {
  fake: FakeFeishuServer | null;
  launch: boolean;
  mode: "configured" | "no_keyring";
  /** What each outbound-notes read asked the control plane for. */
  notesReadScope: Array<boolean | undefined>;
  notesMembersScope: Array<boolean | undefined>;
} = { fake: null, launch: true, mode: "configured", notesReadScope: [], notesMembersScope: [] };

const test = createApiTest({
  // The app is built before a test's body runs: the control plane is chosen per request from `state`.
  feishuBridgeFactory: (): FeishuBridgeRouteDependencies => {
    const configured = createFeishuTestRuntime(getDb(), state.fake!, { admit: (input) => admitFeishuCredentialEntry(input) }).controlPlane;
    const noKeyring = createFeishuBridgeControlPlane({ db: getDb(), credentials: null });
    const controlPlane = new Proxy(configured, {
      get: (_target, key) => {
        const chosen = state.mode === "no_keyring" ? noKeyring : configured;
        if (key !== "outboundNotes") return Reflect.get(chosen, key);
        return (input: Parameters<typeof chosen.outboundNotes>[0]) => {
          state.notesReadScope.push(input.readScope);
          state.notesMembersScope.push(input.membersScope);
          return chosen.outboundNotes(input);
        };
      },
    });
    return { controlPlane, isLaunchEnabled: async () => state.launch };
  },
});
/** No Feishu configuration at all (createApp without `feishuBridge`). */
const unconfiguredTest = createApiTest();

beforeEach(async () => {
  state.fake = await createFakeFeishuServer();
  state.fake.addChat({ chatId: "oc_route01", name: "Route group", external: false, chatType: "public", chatMode: "group", members: [] });
  state.launch = true;
  state.mode = "configured";
  state.notesReadScope = [];
  state.notesMembersScope = [];
  resetFeishuCredentialRateLimitForTests();
});
afterEach(async () => {
  await state.fake?.close();
});

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("connect over HTTP: a strict response with no credential in it; a wrong secret is a fixed 400 without the secret; a member is refused", async ({ seed, http }) => {
  const owner = await seed.human();
  const member = await seed.human();
  const server = await seed.server({ owner, members: [member] });
  const asOwner = http.as(owner, server);
  const credentials = fakeAppCredentials(state.fake!);

  const wrong = `wrong-${randomUUID()}`;
  const refused = await asOwner.request(`${BASE}/credentials`, json("POST", { ...credentials, appSecret: wrong }));
  const refusedText = await refused.text();
  assert.equal(refused.status, 400);
  assert.equal(JSON.parse(refusedText).code, "feishu_credentials_invalid");
  assert.ok(!refusedText.includes(wrong));

  const malformed = await asOwner.request(`${BASE}/credentials`, json("POST", { ...credentials, region: "lark" }));
  assert.equal(malformed.status, 400, "strict: unknown fields refused");
  assert.equal((await malformed.json()).code, "feishu_bridge_request_invalid");

  const connected = await asOwner.request(`${BASE}/credentials`, json("POST", credentials));
  const text = await connected.text();
  assert.equal(connected.status, 200, text);
  assert.equal(connected.headers.get("cache-control"), "no-store");
  for (const value of [credentials.appSecret, credentials.encryptKey, credentials.verificationToken]) assert.ok(!text.includes(value));
  const body = JSON.parse(text);
  assert.equal(body.connection.appId, credentials.appId);

  const read = await http.as(member, server).get(BASE);
  assert.equal(read.status, 200);
  assert.equal((await read.json()).viewer, "member");
  const memberWrite = await http.as(member, server).request(`${BASE}/credentials`, json("PUT", { appSecret: "x" }));
  assert.equal(memberWrite.status, 403);
  assert.equal((await memberWrite.json()).code, "feishu_bridge_not_authorized");
  const chats = await http.as(member, server).get(`${BASE}/chats`);
  assert.equal(chats.status, 403, "the bot's groups are for owners and admins");
});

test("outbound notes over HTTP: only a page that asks (readScope=1) is told about the inbound read scope", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const asOwner = http.as(owner, server);
  assert.equal((await asOwner.request(`${BASE}/credentials`, json("POST", fakeAppCredentials(state.fake!)))).status, 200);
  // An older page's read (no query): the control plane is not asked for the read scope, and the answer is the one
  // its strict parser knows.
  const older = await asOwner.get(`${BASE}/outbound-notes`);
  assert.equal(older.status, 200);
  assert.deepEqual(await older.json(), { missingScopes: [], unsentFiles: [] });
  const newer = await asOwner.get(`${BASE}/outbound-notes?${FEISHU_BRIDGE_OUTBOUND_NOTES_READ_SCOPE_QUERY}`);
  assert.equal(newer.status, 200);
  assert.equal((await asOwner.get(`${BASE}/outbound-notes?readScope=yes`)).status, 200);
  assert.deepEqual(state.notesReadScope, [false, true, false]);
  // The group member list's scope the same way (#82).
  assert.equal((await asOwner.get(`${BASE}/outbound-notes?${FEISHU_BRIDGE_OUTBOUND_NOTES_READ_SCOPE_QUERY}&${FEISHU_BRIDGE_OUTBOUND_NOTES_MEMBERS_SCOPE_QUERY}`)).status, 200);
  assert.deepEqual(state.notesMembersScope, [false, false, false, true]);
});

test("pairing over HTTP posts the notice in the channel; disconnect works with the flag off; the flag off refuses the rest", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const channel = await seed.channel({ server, members: [owner] });
  const asOwner = http.as(owner, server);
  const connected = await (await asOwner.request(`${BASE}/credentials`, json("POST", fakeAppCredentials(state.fake!)))).json();

  const chats = await (await asOwner.get(`${BASE}/chats`)).json();
  assert.deepEqual(chats, { chats: [{ chatId: "oc_route01", name: "Route group", paired: false }] });
  const paired = await asOwner.request(`${BASE}/channel-pairs`, json("PUT", { raftChannelId: channel.id, feishuChatId: "oc_route01" }));
  assert.equal(paired.status, 200, await paired.clone().text());
  const notices = await getDb().select().from(messages).where(and(eq(messages.channelId, channel.id), eq(messages.systemSubtype, "im_bridge.feishu_pairing")));
  assert.equal(notices.length, 1);
  const again = await asOwner.request(`${BASE}/channel-pairs`, json("PUT", { raftChannelId: channel.id, feishuChatId: "oc_route01" }));
  assert.equal(again.status, 409);
  assert.equal((await again.json()).code, "channel_already_bridged");

  state.launch = false;
  for (const [method, path, body] of [
    ["GET", BASE, undefined],
    ["POST", `${BASE}/credentials`, fakeAppCredentials(state.fake!)],
    ["PUT", `${BASE}/channel-pairs`, { raftChannelId: channel.id, feishuChatId: "oc_route01" }],
    ["GET", `${BASE}/chats`, undefined],
  ] as const) {
    const response = body === undefined ? await asOwner.get(path) : await asOwner.request(path, json(method, body));
    assert.equal(response.status, 403, `${method} ${path}`);
    assert.equal((await response.json()).code, "feishu_bridge_disabled");
  }
  const disconnected = await asOwner.request(`${BASE}/disconnect`, json("POST", {
    expectedRegistrationId: connected.connection.registrationId, expectedConnectionEpoch: connected.connection.connectionEpoch,
  }));
  assert.equal(disconnected.status, 200, await disconnected.clone().text());
  assert.equal((await disconnected.json()).connection, null);
});

test("preflight and first enable over HTTP (F6b): the group_msg statement is required, the callback must be verified, results per pair, a member is refused", async ({ seed, http }) => {
  const owner = await seed.human();
  const member = await seed.human();
  const server = await seed.server({ owner, members: [member] });
  const channel = await seed.channel({ server, members: [owner, member] });
  const asOwner = http.as(owner, server);
  await enableFeishuLaunchFlag(getDb());
  const connected = await (await asOwner.request(`${BASE}/credentials`, json("POST", fakeAppCredentials(state.fake!)))).json();
  const paired = await (await asOwner.request(`${BASE}/channel-pairs`, json("PUT", { raftChannelId: channel.id, feishuChatId: "oc_route01" }))).json();
  const pair = paired.pairs[0];
  assert.equal(pair.state, "paused");
  const body = {
    expectedRegistrationId: connected.connection.registrationId,
    expectedConnectionEpoch: connected.connection.connectionEpoch,
    pairs: [{ bindingId: pair.bindingId, expectedBindingEpoch: pair.bindingEpoch }],
  };

  const unconfirmed = await asOwner.request(`${BASE}/channel-pairs/enable`, json("POST", body));
  assert.equal(unconfirmed.status, 400);
  const unverified = await asOwner.request(`${BASE}/channel-pairs/enable`, json("POST", { ...body, groupMsgApprovalConfirmed: true }));
  assert.equal(unverified.status, 409);
  assert.equal((await unverified.json()).code, "feishu_callback_unverified");

  await getDb().update(externalAppIngressEndpoints).set({ urlVerifiedAt: new Date() })
    .where(eq(externalAppIngressEndpoints.registrationId, connected.connection.registrationId));
  const refusedMember = await http.as(member, server).request(`${BASE}/channel-pairs/preflight`, json("POST", body));
  assert.equal(refusedMember.status, 403);

  const checked = await asOwner.request(`${BASE}/channel-pairs/preflight`, json("POST", body));
  assert.equal(checked.status, 200, await checked.clone().text());
  const checkedBody = await checked.json();
  assert.deepEqual(checkedBody.results, [{ bindingId: pair.bindingId, result: "passed" }]);
  assert.equal(checkedBody.provisioning.pairs[0].state, "paused");

  const enabled = await asOwner.request(`${BASE}/channel-pairs/enable`, json("POST", { ...body, groupMsgApprovalConfirmed: true }));
  assert.equal(enabled.status, 200, await enabled.clone().text());
  const enabledBody = await enabled.json();
  assert.deepEqual(enabledBody.results, [{ bindingId: pair.bindingId, result: "enabled" }]);
  assert.equal(enabledBody.provisioning.pairs[0].state, "active");
  const notices = await getDb().select().from(messages).where(and(eq(messages.channelId, channel.id), eq(messages.systemSubtype, "im_bridge.feishu_pairing")));
  assert.equal(notices.length, 2, "paired, then enabled");
});

test("credential entry over HTTP: a malformed body from an owner counts against both budgets and reaches no vendor; a member's is refused uncounted; a valid one counts once", async ({ seed, http }) => {
  const owner = await seed.human();
  const member = await seed.human();
  const server = await seed.server({ owner, members: [member] });
  const tokenCalls = () => state.fake!.requests.filter((request) => request.route === "token").length;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const refused = await http.as(member, server).request(`${BASE}/credentials`, json("POST", { appId: "bad" }));
    assert.equal(refused.status, 403, "a member is refused before the budget");
  }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const malformed = await http.as(owner, server).request(`${BASE}/credentials`, json(attempt % 2 ? "PUT" : "POST", { appId: "not-an-app-id", extra: true }));
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).code, "feishu_bridge_request_invalid");
  }
  assert.equal(tokenCalls(), 0, "nothing malformed reaches Feishu");
  const valid = await http.as(owner, server).request(`${BASE}/credentials`, json("POST", fakeAppCredentials(state.fake!)));
  assert.equal(valid.status, 200, "the fifth attempt in the person's window");
  assert.equal(tokenCalls(), 1);
  const sixth = await http.as(owner, server).request(`${BASE}/credentials`, json("POST", fakeAppCredentials(state.fake!)));
  assert.equal(sixth.status, 429, "four malformed and one valid spent the person's five");
});

test("credential entry over HTTP: the sixth attempt in ten minutes is 429 with Retry-After", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const asOwner = http.as(owner, server);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await asOwner.request(`${BASE}/credentials`, json("POST", { ...fakeAppCredentials(state.fake!), appSecret: "wrong" }));
    assert.equal(response.status, 400);
  }
  const limited = await asOwner.request(`${BASE}/credentials`, json("POST", fakeAppCredentials(state.fake!)));
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).code, "feishu_credentials_rate_limited");
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
});

test("without a keyring: connect is 503, reading still works, a guest is still refused", async ({ seed, http, db }) => {
  const owner = await seed.human();
  const guest = await seed.human();
  const server = await seed.server({ owner, members: [guest] });
  const guestChannel = await seed.channel({ server, members: [owner, guest] });
  await db.update(serverMembers).set({ role: "guest", guestChannelId: guestChannel.id }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, guest.id)));
  state.mode = "no_keyring";
  const connect = await http.as(owner, server).request(`${BASE}/credentials`, json("POST", fakeAppCredentials(state.fake!)));
  assert.equal(connect.status, 503);
  assert.equal((await connect.json()).code, "feishu_bridge_unavailable");
  assert.equal((await http.as(owner, server).get(BASE)).status, 200, "reading needs no keyring");
  assert.equal((await http.as(guest, server).get(BASE)).status, 403);
});

unconfiguredTest("not configured at all: the literal routes answer 503; Slack-only paths under feishu stay 404", async ({ seed, http }) => {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const asOwner = http.as(owner, server);
  assert.equal((await asOwner.get(BASE)).status, 503);
  assert.equal((await asOwner.request(`${BASE}/disconnect`, json("POST", { expectedRegistrationId: randomUUID(), expectedConnectionEpoch: 1 }))).status, 503);
  assert.equal((await asOwner.request(`${BASE}/connect`, json("POST", {}))).status, 404);
  assert.equal((await asOwner.request("/api/im-bridges/feishu/oauth/start", json("POST", {}))).status, 404);
});
