// tenant_access_token in memory (feishuBridgeTenantToken.ts; design "飞书
// bridge MVP" v5, 3.1-3.3): reused while 25+ minutes remain, refreshed
// below, one refresh in flight, a token with 5+ minutes left still used when
// a refresh fails, and nothing used once the registration is not active.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";

import { externalAppRegistrations } from "../db/schema";
import { createFeishuTestRuntime, fakeAppCredentials, feishuTestCipher } from "../test/feishuBridgeFixture";
import { dbTest as test } from "../test/integration/dbTest";
import type { createSeed } from "../test/integration/seed";
import { createFakeFeishuServer, type FakeFeishuServer } from "./feishuBridgeFakeServer.testkit";
import { createFeishuTenantTokenCache } from "./feishuBridgeTenantToken";
import { createFeishuBridgeControlPlane, FeishuBridgeError } from "./feishuBridgeControlPlane";
import type { FeishuOpenApi } from "./feishuBridgeOpenApi";

let fake: FakeFeishuServer;
beforeEach(async () => {
  fake = await createFakeFeishuServer();
});
afterEach(async () => {
  await fake.close();
});

const MINUTE = 60_000;
const tokenRequests = () => fake.requests.filter((request) => request.route === "token").length;

async function connected(seed: ReturnType<typeof createSeed>, db: Parameters<typeof createFeishuTestRuntime>[0]) {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const runtime = createFeishuTestRuntime(db, fake);
  const { response } = await runtime.controlPlane.connect({ serverId: server.id, requestingUserId: owner.id, request: { ...fakeAppCredentials(fake) } });
  return { runtime, registrationId: response.connection!.registrationId };
}

test("reused while 25 minutes or more remain, refreshed below that, one request in flight", async ({ seed, db }) => {
  const { runtime, registrationId } = await connected(seed, db);
  const cache = createFeishuTenantTokenCache({ db, cipher: runtime.cipher, api: runtime.api, nowMs: () => fake.now() });
  const before = tokenRequests();
  const [a, b] = await Promise.all([cache.acquire(registrationId), cache.acquire(registrationId)]);
  assert.equal(tokenRequests() - before, 1, "one refresh in flight");
  assert.ok(a.kind === "token" && b.kind === "token" && a.token === b.token);
  fake.advance(90 * MINUTE);
  assert.equal((await cache.acquire(registrationId) as { token: string }).token, a.token, "30 minutes left: reused");
  assert.equal(tokenRequests() - before, 1);
  fake.advance(10 * MINUTE);
  const refreshed = await cache.acquire(registrationId);
  assert.equal(tokenRequests() - before, 2, "20 minutes left: refreshed");
  assert.ok(refreshed.kind === "token" && refreshed.token !== a.token, "Feishu issues a new token under 30 minutes");
});

test("a failed refresh still uses a token with 5+ minutes left, not one with less; an inactive registration or an unreadable secret gives no token", async ({ seed, db }) => {
  const { runtime, registrationId } = await connected(seed, db);
  const cache = createFeishuTenantTokenCache({ db, cipher: runtime.cipher, api: runtime.api, nowMs: () => fake.now() });
  const first = await cache.acquire(registrationId);
  assert.equal(first.kind, "token");
  fake.advance(100 * MINUTE);
  fake.injectFault("token", { kind: "server_error" });
  assert.deepEqual(await cache.acquire(registrationId), first, "20 minutes left and Feishu failing: keep using it");
  fake.advance(17 * MINUTE);
  fake.injectFault("token", { kind: "server_error" });
  assert.equal((await cache.acquire(registrationId)).kind, "unavailable", "3 minutes left: not used");

  const wrongKeyring = createFeishuTenantTokenCache({ db, cipher: feishuTestCipher(new Map([["k1", randomBytes(32)]])), api: runtime.api, nowMs: () => fake.now() });
  assert.equal((await wrongKeyring.acquire(registrationId)).kind, "secret_unreadable");

  await db.update(externalAppRegistrations).set({ state: "disabled" }).where(eq(externalAppRegistrations.id, registrationId));
  assert.equal((await cache.acquire(registrationId)).kind, "registration_inactive");
  assert.deepEqual(cache.cachedKeys(), []);
});

test("Feishu refusing the App Secret reports which secret row and revision it refused", async ({ seed, db }) => {
  const { runtime, registrationId } = await connected(seed, db);
  fake.app.appSecret = "rotated-at-feishu";
  const cache = createFeishuTenantTokenCache({ db, cipher: runtime.cipher, api: runtime.api, nowMs: () => fake.now() });
  const refused = await cache.acquire(registrationId);
  assert.equal(refused.kind, "credentials_invalid");
  assert.ok(refused.kind === "credentials_invalid" && refused.appSecretRevision === 1 && refused.appSecretRowId.length === 36);
  assert.ok(!JSON.stringify(refused).includes(fakeAppCredentials(fake).appSecret));
});

/** The Open API with token requests held until `release`: a slow Feishu answer. */
function heldTokens(api: FeishuOpenApi) {
  let release!: () => void;
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const held: FeishuOpenApi = {
    ...api,
    origin: api.origin,
    async requestTenantToken(input) {
      started();
      await gate;
      return api.requestTenantToken(input);
    },
  };
  return { held, release, started: startedPromise };
}

for (const after of ["disconnect", "reconnect"] as const) {
  test(`a token Feishu returns after a ${after} elsewhere is not used: the caller makes no chat request with it`, async ({ seed, db }) => {
    const owner = await seed.human();
    const server = await seed.server({ owner });
    const elsewhere = createFeishuTestRuntime(db, fake);
    const as = { serverId: server.id, requestingUserId: owner.id };
    const first = (await elsewhere.controlPlane.connect({ ...as, request: fakeAppCredentials(fake) })).response.connection!;
    // This replica: its token request is slow.
    const { held, release, started } = heldTokens(elsewhere.api);
    const tokens = createFeishuTenantTokenCache({ db, cipher: elsewhere.cipher, api: held, nowMs: () => fake.now() });
    const here = createFeishuBridgeControlPlane({
      db, admitCredentialEntry: async () => ({ admitted: true }),
      credentials: { environment: "test", eventsBaseUrl: "https://api.raft.test/api/im-bridges/feishu/events", cipher: elsewhere.cipher, api: held, tokens },
    });
    const listing = here.listChats(as).then(() => "listed", (error: unknown) => (error instanceof FeishuBridgeError ? error.code : String(error)));
    await started;
    await elsewhere.controlPlane.disconnect({ ...as, expectedRegistrationId: first.registrationId, expectedConnectionEpoch: first.connectionEpoch });
    if (after === "reconnect") await elsewhere.controlPlane.connect({ ...as, request: fakeAppCredentials(fake) });
    const chatsBefore = fake.requests.filter((request) => request.route === "chats").length;
    release();
    assert.equal(await listing, after === "disconnect" ? "not_connected" : "state_changed");
    assert.equal(fake.requests.filter((request) => request.route === "chats").length, chatsBefore, "no chat request with the stale token");
    assert.deepEqual(tokens.cachedKeys(), [], "nor is it cached");
  });
}

/** The Open API whose next token request can be held on demand (the earlier ones pass straight through). */
function holdableTokens(api: FeishuOpenApi) {
  let gate: { started: () => void; wait: Promise<void> } | null = null;
  const held: FeishuOpenApi = {
    ...api,
    origin: api.origin,
    async requestTenantToken(input) {
      const current = gate;
      gate = null;
      if (current) {
        current.started();
        await current.wait;
      }
      return api.requestTenantToken(input);
    },
  };
  const holdNext = () => {
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    gate = { started, wait: new Promise<void>((resolve) => { release = resolve; }) };
    return { started: startedPromise, release };
  };
  return { held, holdNext };
}

for (const change of ["none", "disconnect", "replace"] as const) {
  const title = change === "none"
    ? "unchanged authority keeps the 5-minute fallback"
    : `a ${change} on another replica meanwhile gives no token and no chat request`;
  test(`a cached token in the refresh window and a failing refresh: ${title}`, async ({ seed, db }) => {
    const owner = await seed.human();
    const server = await seed.server({ owner });
    const elsewhere = createFeishuTestRuntime(db, fake);
    const as = { serverId: server.id, requestingUserId: owner.id };
    const first = (await elsewhere.controlPlane.connect({ ...as, request: fakeAppCredentials(fake) })).response.connection!;
    const { held, holdNext } = holdableTokens(elsewhere.api);
    const tokens = createFeishuTenantTokenCache({ db, cipher: elsewhere.cipher, api: held, nowMs: () => fake.now() });
    const here = createFeishuBridgeControlPlane({
      db, admitCredentialEntry: async () => ({ admitted: true }),
      credentials: { environment: "test", eventsBaseUrl: "https://api.raft.test/api/im-bridges/feishu/events", cipher: elsewhere.cipher, api: held, tokens },
    });
    // This replica's cache holds a token; 20 minutes later it is in the refresh window.
    assert.equal((await tokens.acquire(first.registrationId)).kind, "token");
    fake.advance(100 * MINUTE);
    const hold = holdNext();
    const listing = here.listChats(as).then(() => "listed", (error: unknown) => (error instanceof FeishuBridgeError ? error.code : String(error)));
    await hold.started;
    if (change === "disconnect") {
      await elsewhere.controlPlane.disconnect({ ...as, expectedRegistrationId: first.registrationId, expectedConnectionEpoch: first.connectionEpoch });
    }
    if (change === "replace") {
      fake.app.appSecret = "rotated-elsewhere";
      await elsewhere.controlPlane.replaceCredentials({ ...as, request: {
        expectedRegistrationId: first.registrationId, expectedConnectionEpoch: first.connectionEpoch, appSecret: "rotated-elsewhere",
      } });
    }
    // The held refresh now fails for a passing reason: the cached-token fallback is the path under test.
    fake.injectFault("token", { kind: "server_error" });
    const chatsBefore = fake.requests.filter((request) => request.route === "chats").length;
    hold.release();
    const outcome = await listing;
    const chatRequests = fake.requests.filter((request) => request.route === "chats").length - chatsBefore;
    if (change === "none") {
      assert.equal(outcome, "listed", "authority unchanged: the cached token still serves");
      assert.equal(chatRequests, 1);
    } else {
      assert.equal(outcome, change === "disconnect" ? "not_connected" : "state_changed");
      assert.equal(chatRequests, 0, "no chat request with the old token");
    }
  });
}
