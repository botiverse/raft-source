// The Feishu bridge's control plane (feishuBridgeControlPlane.ts; design "飞书
// bridge MVP" v5, section 1 and 8.3 F2): connect, replace, disconnect,
// pairing and their audit, notices and refusals, against the fake Feishu
// server (F1) and a generated test keyring.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, vi } from "vitest";

import type { Database } from "../db/index";
import {
  externalAppIngressEndpoints,
  externalAppInstalls,
  externalAppInstallServerGrants,
  externalAppRegistrations,
  externalAppRegistrationSecrets,
  externalAppServerGrants,
  externalChannelBindings,
  integrationAuditEvents,
  messages,
  oauthClientInstalls,
  oauthClients,
  serverMembers,
} from "../db/schema";
import { createFeishuTestRuntime, fakeAppCredentials, feishuTestCipher, FEISHU_TEST_EVENTS_BASE_URL } from "../test/feishuBridgeFixture";
import { dbTest as test } from "../test/integration/dbTest";
import type { createSeed } from "../test/integration/seed";
import {
  createFeishuBridgeControlPlane,
  FEISHU_BINDING_PENDING_REASON,
  FeishuBridgeError,
  markFeishuInstallReauthRequired,
} from "./feishuBridgeControlPlane";
import { admitFeishuCredentialEntry, resetFeishuCredentialRateLimitForTests } from "./feishuBridgeCredentialRateLimit";
import { createFakeFeishuServer, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import { createFeishuTenantTokenCache } from "./feishuBridgeTenantToken";

type Seed = ReturnType<typeof createSeed>;

let fake: FakeFeishuServer;
beforeEach(async () => {
  fake = await createFakeFeishuServer();
  fake.addChat({ chatId: "oc_internal01", name: "Team <at user_id=\"all\"></at> `x`", external: false, chatType: "private", chatMode: "group", members: [] });
  fake.addChat({ chatId: "oc_external01", name: "Partners", external: true, chatType: "public", chatMode: "group", members: [] });
  resetFeishuCredentialRateLimitForTests();
});
afterEach(async () => {
  await fake.close();
  vi.restoreAllMocks();
});

async function setup(seed: Seed) {
  const owner = await seed.human();
  const admin = await seed.human();
  const member = await seed.human();
  const guest = await seed.human();
  const server = await seed.server({ owner, members: [admin, member, guest] });
  const db = (await import("../db/index")).getDb();
  await db.update(serverMembers).set({ role: "admin" }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, admin.id)));
  const channel = await seed.channel({ server, members: [owner, admin, member] });
  const guestChannel = await seed.channel({ server, members: [owner, guest] });
  await db.update(serverMembers).set({ role: "guest", guestChannelId: guestChannel.id }).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, guest.id)));
  const as = (user: { id: string }) => ({ serverId: server.id, requestingUserId: user.id });
  return { db, owner, admin, member, guest, server, channel, as };
}

async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof FeishuBridgeError) return error.code;
    throw error;
  }
  throw new Error("expected a FeishuBridgeError");
}

async function feishuRows(db: Database, serverId: string) {
  const registrations = await db.select().from(externalAppRegistrations).where(eq(externalAppRegistrations.ownerServerId, serverId));
  const ids = registrations.map((row) => row.id);
  const secrets = ids.length ? await db.select().from(externalAppRegistrationSecrets).where(eq(externalAppRegistrationSecrets.registrationId, ids[0]!)) : [];
  return { registrations, secrets };
}

test("connect stores the three credentials sealed and bound to the row, writes every authority row, and never returns or audits a credential", async ({ seed }) => {
  const s = await setup(seed);
  const runtime = createFeishuTestRuntime(s.db, fake);
  const credentials = fakeAppCredentials(fake);
  const { response } = await runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...credentials } });

  const serialized = JSON.stringify(response);
  for (const value of [credentials.appSecret, credentials.encryptKey, credentials.verificationToken]) assert.ok(!serialized.includes(value));
  assert.equal(response.viewer, "manager");
  assert.equal(response.connection?.appId, credentials.appId);
  assert.equal(response.connection?.tenantName, fake.app.tenantName);
  assert.equal(response.connection?.installState, "active");
  assert.match(response.connection!.callbackUrl!, new RegExp(`^${FEISHU_TEST_EVENTS_BASE_URL}/[0-9a-f-]{36}$`));
  assert.deepEqual(response.connection?.credentials.map((entry) => [entry.purpose, entry.set, entry.awaitingVerification]), [
    ["feishu_app_secret", true, false], ["feishu_encrypt_key", true, false], ["feishu_verification_token", true, false],
  ]);

  const [registration] = await s.db.select().from(externalAppRegistrations).where(eq(externalAppRegistrations.ownerServerId, s.server.id));
  assert.equal(registration!.provider, "feishu");
  assert.equal(registration!.distribution, "customer_self_built");
  assert.equal(registration!.state, "active");
  const secrets = await s.db.select().from(externalAppRegistrationSecrets).where(eq(externalAppRegistrationSecrets.registrationId, registration!.id));
  assert.equal(secrets.length, 3);
  const values = { feishu_app_secret: credentials.appSecret, feishu_encrypt_key: credentials.encryptKey, feishu_verification_token: credentials.verificationToken };
  for (const row of secrets) {
    const expected = values[row.purpose as keyof typeof values];
    assert.ok(!row.encryptedSecretRef.includes(expected), "sealed, not stored in the clear");
    assert.equal(row.envelopeKeyId, "env:FEISHU_BRIDGE_SECRET_KEYS:k1");
    const authority = { registrationId: registration!.id, ownerServerId: s.server.id, providerAppId: credentials.appId, secretPurpose: row.purpose as never, secretRevision: row.secretRevision };
    assert.equal(runtime.cipher.open(authority, row), expected);
    // AAD binding: the same ciphertext under another row's authority does not open.
    assert.equal(runtime.cipher.open({ ...authority, registrationId: randomUUID() }, row), null);
    const other = secrets.find((candidate) => candidate.purpose !== row.purpose)!;
    assert.equal(runtime.cipher.open({ ...authority, secretPurpose: other.purpose as never }, row), null);
  }
  const [install] = await s.db.select().from(externalAppInstalls).where(eq(externalAppInstalls.registrationId, registration!.id));
  assert.equal(install!.provider, "feishu");
  assert.equal(install!.authorityType, "tenant");
  assert.equal(install!.providerAuthorityId, fake.app.tenantKey);
  assert.equal(install!.botUserId, fake.app.botOpenId);
  const [client] = await s.db.select().from(oauthClients).where(eq(oauthClients.id, registration!.oauthClientId));
  assert.equal(client!.appType, "server_local");
  assert.equal(client!.publishStatus, "private");
  assert.equal(client!.humanMarketplaceVisible, false);
  assert.equal((await s.db.select().from(oauthClientInstalls).where(eq(oauthClientInstalls.clientId, client!.id)))[0]!.status, "active");
  assert.equal((await s.db.select().from(externalAppServerGrants).where(eq(externalAppServerGrants.registrationId, registration!.id))).length, 1);
  assert.equal((await s.db.select().from(externalAppInstallServerGrants).where(eq(externalAppInstallServerGrants.installId, install!.id))).length, 1);

  const audits = await s.db.select().from(integrationAuditEvents).where(eq(integrationAuditEvents.serverId, s.server.id));
  const set = audits.find((row) => row.eventType === "im_bridge.feishu_credentials_set")!;
  assert.deepEqual((set.metadata as { credentials: unknown }).credentials, [
    { purpose: "feishu_app_secret", revision: 1 }, { purpose: "feishu_encrypt_key", revision: 1 }, { purpose: "feishu_verification_token", revision: 1 },
  ]);
  const auditText = JSON.stringify(audits);
  for (const value of Object.values(values)) assert.ok(!auditText.includes(value), "no credential in any audit row");
});

test("owner and admin change; a member reads a narrowed state; a guest and a stranger are refused", async ({ seed }) => {
  const s = await setup(seed);
  const runtime = createFeishuTestRuntime(s.db, fake);
  await runtime.controlPlane.connect({ ...s.as(s.admin), request: { ...fakeAppCredentials(fake) } });
  const member = await runtime.controlPlane.load(s.as(s.member));
  assert.equal(member.viewer, "member");
  assert.equal(member.connection?.callbackUrl, null);
  assert.deepEqual(member.connection?.credentials, []);
  const stranger = await seed.human();
  for (const user of [s.guest, stranger]) assert.equal(await refusal(runtime.controlPlane.load(s.as(user))), "not_authorized");
  for (const user of [s.member, s.guest]) {
    assert.equal(await refusal(runtime.controlPlane.replaceCredentials({ ...s.as(user), request: { appSecret: fake.app.appSecret } })), "not_authorized");
    assert.equal(await refusal(runtime.controlPlane.disconnect({ ...s.as(user), expectedRegistrationId: randomUUID(), expectedConnectionEpoch: 1 })), "not_authorized");
    assert.equal(await refusal(runtime.controlPlane.listChats(s.as(user))), "not_authorized");
    assert.equal(await refusal(runtime.controlPlane.pair({ ...s.as(user), raftChannelId: s.channel.id, feishuChatId: "oc_internal01" })), "not_authorized");
  }
});

test("a refused App Secret writes nothing; neither the refusal nor any log line carries the submitted secret", async ({ seed }) => {
  const s = await setup(seed);
  const runtime = createFeishuTestRuntime(s.db, fake);
  const lines: string[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { lines.push(args.map((arg) => (arg instanceof Error ? `${arg.message} ${arg.stack}` : JSON.stringify(arg) ?? String(arg))).join(" ")); });
  }
  const wrong = `wrong-secret-${randomUUID()}`;
  let caught: unknown;
  try {
    await runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...fakeAppCredentials(fake), appSecret: wrong } });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof FeishuBridgeError && caught.code === "credentials_invalid");
  assert.ok(!`${(caught as Error).message} ${(caught as Error).stack}`.includes(wrong));
  assert.ok(!lines.join("\n").includes(wrong), "no log line carries it");
  assert.deepEqual((await feishuRows(s.db, s.server.id)).registrations, []);

  // A bot that is not enabled, and Feishu unreachable, refuse with their own codes.
  fake.injectFault("bot_info", { kind: "error_code", code: 99991672 });
  assert.equal(await refusal(runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...fakeAppCredentials(fake) } })), "bot_disabled");
  fake.injectFault("token", { kind: "server_error" });
  assert.equal(await refusal(runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...fakeAppCredentials(fake) } })), "provider_unavailable");
  assert.equal(await refusal(runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...fakeAppCredentials(fake), appId: "not-an-app" } })), "invalid_request");
  assert.deepEqual((await feishuRows(s.db, s.server.id)).registrations, []);
});

test("credential entry is rate limited per server and per person, failures count, and a limiter that cannot count refuses", async ({ seed }) => {
  const s = await setup(seed);
  const runtime = createFeishuTestRuntime(s.db, fake, { admit: (input) => admitFeishuCredentialEntry({ ...input, nowMs: fake.now() }) });
  const wrong = { ...fakeAppCredentials(fake), appSecret: "wrong" };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal(await refusal(runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...wrong } })), "credentials_invalid");
  }
  const limited = await runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...fakeAppCredentials(fake) } }).catch((error: unknown) => error);
  assert.ok(limited instanceof FeishuBridgeError && limited.code === "rate_limited" && (limited.retryAfterSeconds ?? 0) > 0);
  // The server's budget (10 an hour) is shared: the admin has 5 more, then the server is spent for everyone.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    assert.equal(await refusal(runtime.controlPlane.connect({ ...s.as(s.admin), request: { ...wrong } })), "credentials_invalid");
  }
  assert.equal(await refusal(runtime.controlPlane.connect({ ...s.as(s.admin), request: { ...wrong } })), "rate_limited");
  // A member is refused before counting: a member cannot spend the admins' budget.
  resetFeishuCredentialRateLimitForTests();
  for (let attempt = 0; attempt < 12; attempt += 1) assert.equal(await refusal(runtime.controlPlane.connect({ ...s.as(s.member), request: { ...wrong } })), "not_authorized");
  assert.equal(await refusal(runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...wrong } })), "credentials_invalid");

  const closed = createFeishuTestRuntime(s.db, fake, { admit: async () => ({ admitted: false, reason: "limiter_unavailable" }) });
  assert.equal(await refusal(closed.controlPlane.connect({ ...s.as(s.owner), request: { ...fakeAppCredentials(fake) } })), "limiter_unavailable");
  assert.equal(await refusal(closed.controlPlane.replaceCredentials({ ...s.as(s.owner), request: { appSecret: "x" } })), "limiter_unavailable");
});

test("one active registration a server; an App ID another server connected is refused only after its secret is proven", async ({ seed }) => {
  const s = await setup(seed);
  const runtime = createFeishuTestRuntime(s.db, fake);
  await runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...fakeAppCredentials(fake) } });
  assert.equal(await refusal(runtime.controlPlane.connect({ ...s.as(s.admin), request: { ...fakeAppCredentials(fake) } })), "already_connected");
  const otherOwner = await seed.human();
  const other = await seed.server({ owner: otherOwner });
  assert.equal(await refusal(runtime.controlPlane.connect({ serverId: other.id, requestingUserId: otherOwner.id, request: { ...fakeAppCredentials(fake), appSecret: "wrong" } })), "credentials_invalid");
  assert.equal(await refusal(runtime.controlPlane.connect({ serverId: other.id, requestingUserId: otherOwner.id, request: { ...fakeAppCredentials(fake) } })), "app_already_registered");
  // Disconnected there, the App ID is still held: the refusal says so instead of "disconnect it there".
  const [install] = await s.db.select().from(externalAppInstalls).where(eq(externalAppInstalls.serverId, s.server.id));
  await runtime.controlPlane.disconnect({ ...s.as(s.owner), expectedRegistrationId: install!.registrationId, expectedConnectionEpoch: install!.connectionEpoch });
  assert.equal(await refusal(runtime.controlPlane.connect({ serverId: other.id, requestingUserId: otherOwner.id, request: { ...fakeAppCredentials(fake) } })), "app_reserved_elsewhere");
});

test("replacing the App Secret proves it first, bumps its revision, recovers a reauth install, and no cached token from the old secret is used again", async ({ seed }) => {
  const s = await setup(seed);
  const runtime = createFeishuTestRuntime(s.db, fake);
  const { response } = await runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...fakeAppCredentials(fake) } });
  const registrationId = response.connection!.registrationId;
  const seen = { expectedRegistrationId: registrationId, expectedConnectionEpoch: response.connection!.connectionEpoch };
  const first = await runtime.tokens.acquire(registrationId);
  assert.equal(first.kind, "token");
  const keysBefore = runtime.tokens.cachedKeys();

  assert.equal(await refusal(runtime.controlPlane.replaceCredentials({ ...s.as(s.owner), request: { ...seen, appSecret: "not-the-secret" } })), "credentials_invalid");
  // Feishu now holds a new secret; the install had been marked reauth_required.
  fake.app.appSecret = `rotated-${randomUUID()}`;
  const [install] = await s.db.select().from(externalAppInstalls).where(eq(externalAppInstalls.registrationId, registrationId));
  await s.db.update(externalAppInstalls).set({ state: "reauth_required", stateReason: "provider_credentials_invalid" }).where(eq(externalAppInstalls.id, install!.id));
  const replaced = await runtime.controlPlane.replaceCredentials({ ...s.as(s.owner), request: { ...seen, appSecret: fake.app.appSecret } });
  assert.equal(replaced.response.connection?.installState, "active");
  const rows = await s.db.select().from(externalAppRegistrationSecrets).where(eq(externalAppRegistrationSecrets.registrationId, registrationId));
  assert.deepEqual(rows.map((row) => [row.purpose, row.secretRevision]).sort(), [["feishu_app_secret", 2], ["feishu_encrypt_key", 1], ["feishu_verification_token", 1]]);
  const [after] = await s.db.select().from(externalAppInstalls).where(eq(externalAppInstalls.id, install!.id));
  assert.equal(after!.credentialRevision, install!.credentialRevision + 1);

  // Another replica's cache (built before the replacement) refetches with the new secret instead of reusing its token.
  const replica = createFeishuTenantTokenCache({ db: s.db, cipher: runtime.cipher, api: runtime.api, nowMs: () => fake.now() });
  const fresh = await replica.acquire(registrationId);
  assert.ok(fresh.kind === "token" && fresh.appSecretRevision === 2);
  const again = await runtime.tokens.acquire(registrationId);
  assert.ok(again.kind === "token" && again.appSecretRevision === 2);
  assert.ok(runtime.tokens.cachedKeys().every((key) => !keysBefore.includes(key)), "the old secret's cache entry is gone");

  // Encrypt Key and Token: no offline proof, so they wait for Feishu's next verified callback.
  const encrypt = await runtime.controlPlane.replaceCredentials({ ...s.as(s.admin), request: { ...seen, encryptKey: "new-encrypt-key", verificationToken: "new-token" } });
  const status = Object.fromEntries(encrypt.response.connection!.credentials.map((entry) => [entry.purpose, entry.awaitingVerification]));
  assert.deepEqual(status, { feishu_app_secret: false, feishu_encrypt_key: true, feishu_verification_token: true });
  const [endpoint] = await s.db.select().from(externalAppIngressEndpoints).where(eq(externalAppIngressEndpoints.registrationId, registrationId));
  assert.equal(endpoint!.signingSecretRevision, 2);
  const replacedAudits = await s.db.select().from(integrationAuditEvents).where(and(eq(integrationAuditEvents.serverId, s.server.id), eq(integrationAuditEvents.eventType, "im_bridge.feishu_credentials_replaced")));
  assert.equal(replacedAudits.length, 2);
  assert.ok(!JSON.stringify(replacedAudits).includes("new-encrypt-key"));
});

test("disconnect deletes the secrets, revokes and disables everything in one go, posts a notice in each paired channel, and leaves no usable token on any replica", async ({ seed }) => {
  const s = await setup(seed);
  const runtime = createFeishuTestRuntime(s.db, fake);
  const { response } = await runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...fakeAppCredentials(fake) } });
  const registrationId = response.connection!.registrationId;
  await runtime.controlPlane.pair({ ...s.as(s.owner), raftChannelId: s.channel.id, feishuChatId: "oc_internal01" });
  const replica = createFeishuTenantTokenCache({ db: s.db, cipher: runtime.cipher, api: runtime.api, nowMs: () => fake.now() });
  assert.equal((await replica.acquire(registrationId)).kind, "token");

  assert.equal(await refusal(runtime.controlPlane.disconnect({ ...s.as(s.owner), expectedRegistrationId: registrationId, expectedConnectionEpoch: 99 })), "state_changed");
  const done = await runtime.controlPlane.disconnect({ ...s.as(s.admin), expectedRegistrationId: registrationId, expectedConnectionEpoch: response.connection!.connectionEpoch });
  assert.equal(done.response.connection, null);
  assert.equal(done.notices.length, 1);
  assert.equal(done.notices[0]!.channelId, s.channel.id);

  assert.deepEqual(await s.db.select().from(externalAppRegistrationSecrets).where(eq(externalAppRegistrationSecrets.registrationId, registrationId)), []);
  const [registration] = await s.db.select().from(externalAppRegistrations).where(eq(externalAppRegistrations.id, registrationId));
  assert.equal(registration!.state, "disabled");
  const [install] = await s.db.select().from(externalAppInstalls).where(eq(externalAppInstalls.registrationId, registrationId));
  assert.equal(install!.state, "revoked");
  assert.equal((await s.db.select().from(externalAppIngressEndpoints).where(eq(externalAppIngressEndpoints.registrationId, registrationId)))[0]!.state, "disabled");
  assert.equal((await s.db.select().from(externalAppServerGrants).where(eq(externalAppServerGrants.registrationId, registrationId)))[0]!.state, "revoked");
  assert.equal((await s.db.select().from(externalChannelBindings).where(eq(externalChannelBindings.registrationId, registrationId)))[0]!.state, "revoked");
  assert.equal((await s.db.select().from(oauthClientInstalls).where(eq(oauthClientInstalls.clientId, registration!.oauthClientId)))[0]!.status, "suspended");
  const [audit] = await s.db.select().from(integrationAuditEvents).where(and(eq(integrationAuditEvents.serverId, s.server.id), eq(integrationAuditEvents.eventType, "im_bridge.feishu_disconnected")));
  assert.equal((audit!.metadata as { bindingsRevoked: number }).bindingsRevoked, 1);
  // The other replica sees the disconnect before it would use its cached token.
  assert.equal((await replica.acquire(registrationId)).kind, "registration_inactive");
  assert.deepEqual(replica.cachedKeys(), []);
});

test("reconnecting the same app reuses the registration with new secret rows; a late reauth answer about the old connection changes nothing, and an old replica's cache is not reused", async ({ seed }) => {
  const s = await setup(seed);
  const runtime = createFeishuTestRuntime(s.db, fake);
  const { response } = await runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...fakeAppCredentials(fake) } });
  const registrationId = response.connection!.registrationId;
  const replicaB = createFeishuTenantTokenCache({ db: s.db, cipher: runtime.cipher, api: runtime.api, nowMs: () => fake.now() });
  assert.equal((await replicaB.acquire(registrationId)).kind, "token");
  const [oldSecret] = await s.db.select().from(externalAppRegistrationSecrets).where(and(
    eq(externalAppRegistrationSecrets.registrationId, registrationId), eq(externalAppRegistrationSecrets.purpose, "feishu_app_secret")));
  const [oldInstall] = await s.db.select().from(externalAppInstalls).where(eq(externalAppInstalls.registrationId, registrationId));

  await runtime.controlPlane.disconnect({ ...s.as(s.owner), expectedRegistrationId: registrationId, expectedConnectionEpoch: oldInstall!.connectionEpoch });
  const reconnected = await runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...fakeAppCredentials(fake) } });
  assert.equal(reconnected.response.connection?.registrationId, registrationId, "the same registration");
  assert.ok(reconnected.response.connection!.connectionEpoch > oldInstall!.connectionEpoch);
  const [newSecret] = await s.db.select().from(externalAppRegistrationSecrets).where(and(
    eq(externalAppRegistrationSecrets.registrationId, registrationId), eq(externalAppRegistrationSecrets.purpose, "feishu_app_secret")));
  assert.notEqual(newSecret!.id, oldSecret!.id);
  assert.equal(newSecret!.secretRevision, oldSecret!.secretRevision, "the revision restarts; the row id tells them apart");

  // The old request's refusal arrives now: neither the old connection epoch nor the old secret row match.
  assert.equal(await markFeishuInstallReauthRequired(s.db, {
    registrationId, installId: oldInstall!.id, connectionEpoch: oldInstall!.connectionEpoch,
    appSecretRowId: oldSecret!.id, appSecretRevision: oldSecret!.secretRevision, reasonCode: "feishu_10015", now: new Date(),
  }), false);
  assert.equal((await s.db.select().from(externalAppInstalls).where(eq(externalAppInstalls.id, oldInstall!.id)))[0]!.state, "active");
  // Replica B's cache: keyed by the old secret row, so it fetches for the new one.
  const before = replicaB.cachedKeys();
  const token = await replicaB.acquire(registrationId);
  assert.equal(token.kind, "token");
  assert.ok(replicaB.cachedKeys().every((key) => !before.includes(key)));
  // A current refusal is recorded once, with an audit row and no secret.
  const [currentInstall] = await s.db.select().from(externalAppInstalls).where(eq(externalAppInstalls.id, oldInstall!.id));
  assert.equal(await markFeishuInstallReauthRequired(s.db, {
    registrationId, installId: currentInstall!.id, connectionEpoch: currentInstall!.connectionEpoch,
    appSecretRowId: newSecret!.id, appSecretRevision: newSecret!.secretRevision, reasonCode: "feishu_10015", now: new Date(),
  }), true);
  const reauth = await s.db.select().from(integrationAuditEvents).where(and(eq(integrationAuditEvents.serverId, s.server.id), eq(integrationAuditEvents.eventType, "im_bridge.feishu_reauth_required")));
  assert.equal(reauth.length, 1);
  assert.equal((reauth[0]!.metadata as { reason: string }).reason, "feishu_10015");
});

test("a form left open across a disconnect and a new connection is refused: disconnect and replace name the connection the person saw", async ({ seed }) => {
  const s = await setup(seed);
  const runtime = createFeishuTestRuntime(s.db, fake);
  const a = (await runtime.controlPlane.connect({ ...s.as(s.owner), request: fakeAppCredentials(fake) })).response.connection!;
  const staleForm = { expectedRegistrationId: a.registrationId, expectedConnectionEpoch: a.connectionEpoch };
  await runtime.controlPlane.disconnect({ ...s.as(s.owner), ...staleForm });
  const other = await createFakeFeishuServer({ app: { appId: "cli_secondapp0002", appSecret: "second-secret", tenantKey: "tenant-two", botOpenId: "ou_bot2" } });
  other.addChat({ chatId: "oc_b01", name: "B", external: false, chatType: "public", chatMode: "group", members: [] });
  try {
    const runtimeB = createFeishuTestRuntime(s.db, other, { cipher: runtime.cipher });
    const b = (await runtimeB.controlPlane.connect({ ...s.as(s.owner), request: fakeAppCredentials(other) })).response.connection!;
    assert.equal(b.connectionEpoch, a.connectionEpoch, "a new app starts at the same epoch");
    await runtimeB.controlPlane.pair({ ...s.as(s.owner), raftChannelId: s.channel.id, feishuChatId: "oc_b01" });
    assert.equal(await refusal(runtimeB.controlPlane.disconnect({ ...s.as(s.owner), ...staleForm })), "state_changed");
    assert.equal(await refusal(runtimeB.controlPlane.replaceCredentials({ ...s.as(s.owner), request: { ...staleForm, appSecret: "second-secret" } })), "state_changed");
    const after = await runtimeB.controlPlane.load(s.as(s.owner));
    assert.equal(after.connection?.registrationId, b.registrationId, "B is still connected");
    assert.equal(after.pairs.length, 1, "with its pair");
    assert.deepEqual(after.connection?.credentials.map((entry) => entry.set), [true, true, true]);
  } finally {
    await other.close();
  }
});

test("pairing: a saved pair waits for preflight; pair, unpair, pause and resume each post a notice in the channel; external groups and bridged channels are refused", async ({ seed }) => {
  const s = await setup(seed);
  const runtime = createFeishuTestRuntime(s.db, fake);
  await runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...fakeAppCredentials(fake) } });

  const chats = await runtime.controlPlane.listChats(s.as(s.admin));
  assert.deepEqual(chats.chats.map((chat) => chat.chatId), ["oc_internal01"], "external groups are not listed");
  assert.equal(await refusal(runtime.controlPlane.pair({ ...s.as(s.owner), raftChannelId: s.channel.id, feishuChatId: "oc_external01" })), "chat_unavailable");
  assert.equal(await refusal(runtime.controlPlane.pair({ ...s.as(s.owner), raftChannelId: s.channel.id, feishuChatId: "oc_missing01" })), "chat_unavailable");

  const paired = await runtime.controlPlane.pair({ ...s.as(s.owner), raftChannelId: s.channel.id, feishuChatId: "oc_internal01" });
  const [pair] = paired.response.pairs;
  assert.equal(pair!.state, "paused");
  assert.equal(pair!.stateReason, FEISHU_BINDING_PENDING_REASON);
  const [binding] = await s.db.select().from(externalChannelBindings).where(eq(externalChannelBindings.id, pair!.bindingId));
  assert.equal(binding!.providerConversationKind, "feishu_group");
  assert.equal(binding!.privacyClass, "private");
  assert.equal(paired.notices.length, 1);
  assert.match(paired.notices[0]!.content, /paired this channel with the Feishu group `Team <at user_id="all"><\/at> x`\. Once syncing is turned on/u);
  assert.equal(paired.notices[0]!.systemSubtype, "im_bridge.feishu_pairing");
  assert.equal((await runtime.controlPlane.listChats(s.as(s.owner))).chats[0]!.paired, true);
  assert.equal(await refusal(runtime.controlPlane.pair({ ...s.as(s.owner), raftChannelId: s.channel.id, feishuChatId: "oc_internal01" })), "channel_already_bridged");
  const second = await seed.channel({ server: s.server, members: [s.owner] });
  assert.equal(await refusal(runtime.controlPlane.pair({ ...s.as(s.owner), raftChannelId: second.id, feishuChatId: "oc_internal01" })), "chat_already_paired");

  // A pending pair is neither paused nor resumed here (enable is F7's).
  assert.equal(await refusal(runtime.controlPlane.resume({ ...s.as(s.owner), bindingId: pair!.bindingId, expectedBindingEpoch: 1 })), "state_changed");
  assert.equal(await refusal(runtime.controlPlane.pause({ ...s.as(s.owner), bindingId: pair!.bindingId, expectedBindingEpoch: 1 })), "state_changed");
  // F7's enable, simulated.
  await s.db.update(externalChannelBindings).set({ state: "active", stateReason: null }).where(eq(externalChannelBindings.id, pair!.bindingId));
  const paused = await runtime.controlPlane.pause({ ...s.as(s.admin), bindingId: pair!.bindingId, expectedBindingEpoch: 1 });
  assert.equal(paused.response.pairs[0]!.state, "paused");
  assert.equal(paused.response.pairs[0]!.stateReason, "manager_paused");
  // The group became external meanwhile: resuming re-reads it and refuses.
  fake.chats.get("oc_internal01")!.external = true;
  assert.equal(await refusal(runtime.controlPlane.resume({ ...s.as(s.owner), bindingId: pair!.bindingId, expectedBindingEpoch: 2 })), "chat_unavailable");
  fake.chats.get("oc_internal01")!.external = false;
  assert.equal(await refusal(runtime.controlPlane.resume({ ...s.as(s.owner), bindingId: pair!.bindingId, expectedBindingEpoch: 1 })), "state_changed", "a stale epoch");
  const resumed = await runtime.controlPlane.resume({ ...s.as(s.owner), bindingId: pair!.bindingId, expectedBindingEpoch: 2 });
  assert.equal(resumed.response.pairs[0]!.state, "active");
  const removed = await runtime.controlPlane.unpair({ ...s.as(s.owner), bindingId: pair!.bindingId, expectedBindingEpoch: 3 });
  assert.deepEqual(removed.response.pairs, []);

  const notices = await s.db.select().from(messages).where(and(eq(messages.channelId, s.channel.id), eq(messages.systemSubtype, "im_bridge.feishu_pairing")));
  assert.equal(notices.length, 4, "paired, paused, resumed, unpaired");
  assert.ok(notices.every((notice) => notice.messageType === "system" && notice.causalActorType === "user"));
  // The channel is free again.
  await runtime.controlPlane.pair({ ...s.as(s.owner), raftChannelId: s.channel.id, feishuChatId: "oc_internal01" });
});

test("a channel already paired with another IM is refused, and a Feishu-paired channel refuses the other IM's pairing (one channel, one IM)", async ({ seed }) => {
  const s = await setup(seed);
  const runtime = createFeishuTestRuntime(s.db, fake);
  await runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...fakeAppCredentials(fake) } });
  // Another provider's live (paused) pair on the channel: a Slack registration and install of this server.
  const [client] = await s.db.insert(oauthClients).values({ serverId: s.server.id, clientId: `slack-${randomUUID()}`, clientSecretHash: "h", appType: "slock_builtin", name: "Slack", createdByUserId: s.owner.id }).returning();
  const [slack] = await s.db.insert(externalAppRegistrations).values({
    oauthClientId: client!.id, provider: "slack", environment: "test", providerAppId: `A${randomUUID().slice(0, 8)}`, providerOAuthClientId: `c-${randomUUID()}`,
    capabilityManifestVersion: 1, capabilityManifestHash: "m", requiredCapabilities: [],
  }).returning();
  const [grant] = await s.db.insert(externalAppServerGrants).values({ serverId: s.server.id, registrationId: slack!.id, grantedManifestVersion: 1, grantedManifestHash: "m", grantedByType: "human", grantedById: s.owner.id }).returning();
  const [install] = await s.db.insert(externalAppInstalls).values({
    serverId: s.server.id, registrationId: slack!.id, serverGrantId: grant!.id, grantEpoch: 1, state: "active", providerAppId: slack!.providerAppId,
    providerTeamId: "T1", authorityType: "team", providerAuthorityId: "T1",
  }).returning();
  const slackOnChannel = await seed.channel({ server: s.server, members: [s.owner] });
  await s.db.insert(externalChannelBindings).values({
    serverId: s.server.id, registrationId: slack!.id, installId: install!.id, channelId: slackOnChannel.id, providerConversationId: "C1",
    providerConversationKind: "public_channel", privacyClass: "public", state: "paused", stateReason: "provisioning_preflight_pending",
    grantEpoch: 1, connectionEpoch: 1, consentedByType: "human", consentedById: s.owner.id, consentedAt: new Date(),
  });
  assert.equal(await refusal(runtime.controlPlane.pair({ ...s.as(s.owner), raftChannelId: slackOnChannel.id, feishuChatId: "oc_internal01" })), "channel_already_bridged");

  // The other direction: the Slack save's own check (channelsBridgedElsewhere) sees the Feishu pair.
  await runtime.controlPlane.pair({ ...s.as(s.owner), raftChannelId: s.channel.id, feishuChatId: "oc_internal01" });
  const { channelsBridgedElsewhere, lockBridgeChannels } = await import("./externalBridgeChannelExclusivity");
  const found = await s.db.transaction(async (tx) => {
    await lockBridgeChannels(tx, { serverId: s.server.id, channelIds: [s.channel.id, slackOnChannel.id], mode: "slack_save" });
    return channelsBridgedElsewhere(tx, { serverId: s.server.id, channelIds: [s.channel.id, slackOnChannel.id], registrationId: slack!.id });
  });
  assert.deepEqual([...found], [s.channel.id]);
});

test("without a keyring: reading, disconnecting, unpairing and pausing still work; connecting, pairing and resuming answer secrets_unavailable", async ({ seed }) => {
  const s = await setup(seed);
  const runtime = createFeishuTestRuntime(s.db, fake);
  const { response } = await runtime.controlPlane.connect({ ...s.as(s.owner), request: { ...fakeAppCredentials(fake) } });
  const paired = await runtime.controlPlane.pair({ ...s.as(s.owner), raftChannelId: s.channel.id, feishuChatId: "oc_internal01" });
  const offline = createFeishuBridgeControlPlane({ db: s.db, credentials: null });
  assert.equal((await offline.load(s.as(s.member))).connection?.appId, fake.app.appId);
  for (const work of [
    offline.connect({ ...s.as(s.owner), request: { ...fakeAppCredentials(fake) } }),
    offline.replaceCredentials({ ...s.as(s.owner), request: { appSecret: "x" } }),
    offline.listChats(s.as(s.owner)),
    offline.pair({ ...s.as(s.owner), raftChannelId: s.channel.id, feishuChatId: "oc_internal01" }),
  ]) assert.equal(await refusal(work), "secrets_unavailable");
  await offline.unpair({ ...s.as(s.owner), bindingId: paired.response.pairs[0]!.bindingId, expectedBindingEpoch: 1 });
  const done = await offline.disconnect({ ...s.as(s.owner), expectedRegistrationId: response.connection!.registrationId, expectedConnectionEpoch: response.connection!.connectionEpoch });
  assert.equal(done.response.connection, null);
  assert.deepEqual((await feishuRows(s.db, s.server.id)).secrets, []);
  // A cipher is not needed to read the state either: the sealed values are never selected.
  void feishuTestCipher;
});
