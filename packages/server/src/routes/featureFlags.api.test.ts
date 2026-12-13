import { tokenForHuman } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";

import argon2 from "argon2";
import { openTestApp } from "../test/integration/app";
import { getDb } from "../db/index";
import { resolveTraceSampleRate, traceSampleKeys } from "@botiverse/raft-shared";
import { featureFlags, featureFlagRules, labDefinitions, serverLabAccess, serverLabEnrollments, servers, users } from "../db/schema";
import { createServer } from "../services/serverService";
import {
  FeatureFlagRuleValidationError,
  createFeatureFlag,
  createFeatureFlagRule,
  deleteFeatureFlagRule,
  setFeatureFlagKillSwitch,
  updateFeatureFlag,
} from "../services/featureFlagService";
import { eq } from "drizzle-orm";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

// A default-on, server-randomized flag owned by this test.
const DEFAULT_ON_FLAG_KEY = "api_default_on_v0";

// Flag fixtures are built through the service layer on purpose. Flag administration
// lives in the standalone Feature Flag Admin Worker, so the main server exposes no
// admin CRUD to drive setup with; see featureFlagsAdmin.removed.api.test.ts for the
// tooth that keeps it that way. What this file covers is the product-side contract:
// /evaluate is member-scoped and honours server rules, platform rules, and the kill
// switch.



function authHeaders(token: string) {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  };
}

test("feature flags API: product eval is member-scoped and honours rules", async () => {
  const { baseUrl, close } = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    const db = getDb();
    const passwordHash = await argon2.hash("password123");
    const [owner] = await db.insert(users).values({
      email: "feature-api-owner@slock.test",
      name: "feature-api-owner",
      passwordHash,
      emailVerified: true,
      profileSetupCompletedAt: new Date(),
    }).returning();
    const [outsider] = await db.insert(users).values({
      email: "feature-api-outsider@slock.test",
      name: "feature-api-outsider",
      passwordHash,
      emailVerified: true,
      profileSetupCompletedAt: new Date(),
    }).returning();
    const server = await createServer("Feature API", "feature-api", owner.id);
    const ownerToken = await tokenForHuman(owner.email);
    const outsiderToken = await tokenForHuman(outsider.email);

    await createFeatureFlag({
      key: DEFAULT_ON_FLAG_KEY,
      randomizationUnit: "server",
      defaultEnabled: true,
      salt: DEFAULT_ON_FLAG_KEY,
    });

    const productEval = await fetch(`${baseUrl}/api/feature-flags/evaluate`, {
      method: "POST",
      headers: authHeaders(ownerToken),
      body: JSON.stringify({ serverId: server.id, keys: [DEFAULT_ON_FLAG_KEY] }),
    });
    assert.equal(productEval.status, 200, await productEval.clone().text());
    assert.deepEqual((await productEval.json()) as unknown, {
      evaluations: [{
        key: DEFAULT_ON_FLAG_KEY,
        enabled: true,
        reason: "default",
      }],
    });

    const outsiderEval = await fetch(`${baseUrl}/api/feature-flags/evaluate`, {
      method: "POST",
      headers: authHeaders(outsiderToken),
      body: JSON.stringify({ serverId: server.id, keys: [DEFAULT_ON_FLAG_KEY] }),
    });
    assert.equal(outsiderEval.status, 403);

    await createFeatureFlag({
      key: "api_test_v0",
      randomizationUnit: "server",
      defaultEnabled: false,
      salt: "api-test-salt",
    });
    await createFeatureFlagRule({
      flagKey: "api_test_v0",
      stage: "server",
      decision: "allow",
      values: [server.id],
    });
    await createFeatureFlagRule({
      flagKey: "api_test_v0",
      stage: "platform",
      decision: "deny",
      values: ["mobile"],
    });

    const serverRuleEval = await fetch(`${baseUrl}/api/feature-flags/evaluate`, {
      method: "POST",
      headers: authHeaders(ownerToken),
      body: JSON.stringify({ serverId: server.id, keys: ["api_test_v0"] }),
    });
    assert.equal(serverRuleEval.status, 200, await serverRuleEval.clone().text());
    assert.deepEqual((await serverRuleEval.json()) as unknown, {
      evaluations: [{
        key: "api_test_v0",
        enabled: true,
        reason: "server_rule",
      }],
    });

    const webEval = await fetch(`${baseUrl}/api/feature-flags/evaluate`, {
      method: "POST",
      headers: authHeaders(ownerToken),
      body: JSON.stringify({ serverId: server.id, platform: "web", keys: ["api_test_v0"] }),
    });
    assert.equal(webEval.status, 200);
    assert.deepEqual((await webEval.json()) as unknown, {
      evaluations: [{
        key: "api_test_v0",
        enabled: true,
        reason: "server_rule",
      }],
    });

    const mobileEval = await fetch(`${baseUrl}/api/feature-flags/evaluate`, {
      method: "POST",
      headers: authHeaders(ownerToken),
      body: JSON.stringify({ serverId: server.id, platform: "mobile", keys: ["api_test_v0"] }),
    });
    assert.equal(mobileEval.status, 200);
    assert.deepEqual((await mobileEval.json()) as unknown, {
      evaluations: [{
        key: "api_test_v0",
        enabled: false,
        reason: "platform_rule",
      }],
    });

    const invalidPlatformEval = await fetch(`${baseUrl}/api/feature-flags/evaluate`, {
      method: "POST",
      headers: authHeaders(ownerToken),
      body: JSON.stringify({ serverId: server.id, platform: "desktop", keys: ["api_test_v0"] }),
    });
    assert.equal(invalidPlatformEval.status, 400);

    await setFeatureFlagKillSwitch(DEFAULT_ON_FLAG_KEY, true);

    const productEvalAfterKill = await fetch(`${baseUrl}/api/feature-flags/evaluate`, {
      method: "POST",
      headers: authHeaders(ownerToken),
      body: JSON.stringify({ serverId: server.id, keys: [DEFAULT_ON_FLAG_KEY] }),
    });
    assert.equal(productEvalAfterKill.status, 200);
    assert.deepEqual((await productEvalAfterKill.json()) as unknown, {
      evaluations: [{
        key: DEFAULT_ON_FLAG_KEY,
        enabled: false,
        reason: "kill_switch",
      }],
    });
  } finally {
    await close();
  }
});

test("feature flags API: client facts from the mobile body drive client rules and never fail the request", async () => {
  const { baseUrl, close } = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    const [owner] = await getDb().insert(users).values({
      email: "feature-api-client@slock.test",
      name: "feature-api-client",
      passwordHash: await argon2.hash("password123"),
      emailVerified: true,
      profileSetupCompletedAt: new Date(),
    }).returning();
    const server = await createServer("Feature API Client", "feature-api-client", owner.id);
    const token = await tokenForHuman(owner.email);
    await createFeatureFlag({ key: "api_client_v0", randomizationUnit: "server", defaultEnabled: false, salt: "api-client" });
    await createFeatureFlagRule({
      flagKey: "api_client_v0",
      stage: "client",
      decision: "allow",
      values: [server.id],
      clientOs: ["android"],
      minClientBuild: 1120131,
    });
    const evaluate = async (extra: Record<string, unknown>) => {
      const response = await fetch(`${baseUrl}/api/feature-flags/evaluate`, {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify({ serverId: server.id, platform: "mobile", keys: ["api_client_v0"], ...extra }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return ((await response.json()) as { evaluations: Array<{ enabled: boolean; reason: string }> }).evaluations[0];
    };

    // Exactly what the mobile client sends (buildNumber is a string on the wire).
    assert.deepEqual(
      await evaluate({ os: "android", appVersion: "1.12.0", buildNumber: "1120131", buildType: "alpha" }),
      { key: "api_client_v0", enabled: true, reason: "client_rule" },
    );
    assert.equal((await evaluate({ os: "android", buildNumber: "1120130" })).enabled, false);
    await createFeatureFlag({ key: "api_client_alpha_v0", randomizationUnit: "server", defaultEnabled: false, salt: "api-client-alpha" });
    await createFeatureFlagRule({
      flagKey: "api_client_alpha_v0",
      stage: "client",
      decision: "allow",
      values: [server.id],
      clientBuildTypes: ["alpha"],
    });
    const alpha = async (buildType: unknown) => {
      const response = await fetch(`${baseUrl}/api/feature-flags/evaluate`, {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify({ serverId: server.id, platform: "mobile", keys: ["api_client_alpha_v0"], os: "android", buildNumber: "1000031", buildType }),
      });
      assert.equal(response.status, 200);
      return ((await response.json()) as { evaluations: Array<{ enabled: boolean }> }).evaluations[0].enabled;
    };
    assert.equal(await alpha("alpha"), true);
    assert.equal(await alpha("release"), false);
    assert.equal(await alpha("ALPHA"), false); // not normalised by the server: the client sends lowercase
    assert.equal(await alpha("connectedTest"), false); // CI-only Android build type is outside the allowed set
    assert.equal(await alpha(null), false);
    // Old clients, unknown OS, and malformed builds are "not reported": no match, still 200.
    for (const extra of [
      {},
      { os: "desktop", buildNumber: "1120200" },
      { os: "android", buildNumber: "1.12.0" },
      { os: "android", buildNumber: null },
      { os: "android", buildNumber: -5 },
      { os: 7, buildNumber: 1120200 },
    ]) {
      assert.deepEqual(await evaluate(extra), { key: "api_client_v0", enabled: false, reason: "default" }, JSON.stringify(extra));
    }
  } finally {
    await close();
  }
});

// Raft's app hosts were here (#11375) and moved to the per-deploy client config
// (GET /api/public/client-config, publicClientConfig.api.test.ts): this answer is
// the flags only, whatever the deployment's hosts are.
test("feature flags API: the answer is the flags only; Raft's app hosts are not in it", async () => {
  const { baseUrl, close } = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  const before = { APP_URL: process.env.APP_URL, APP_PERMALINK_HOSTS: process.env.APP_PERMALINK_HOSTS };
  try {
    const [owner] = await getDb().insert(users).values({
      email: "feature-api-hosts@slock.test",
      name: "feature-api-hosts",
      passwordHash: await argon2.hash("password123"),
      emailVerified: true,
      profileSetupCompletedAt: new Date(),
    }).returning();
    const server = await createServer("Feature API Hosts", "feature-api-hosts", owner.id);
    const token = await tokenForHuman(owner.email);
    process.env.APP_URL = "https://chat.example.test";
    process.env.APP_PERMALINK_HOSTS = "https://raft-staging.pages.dev, Staging.Example.Dev";
    for (const body of [{ serverId: server.id, platform: "web", keys: ["api_hosts_v0"] }, { keys: ["api_hosts_v0"] }]) {
      const response = await fetch(`${baseUrl}/api/feature-flags/evaluate`, { method: "POST", headers: authHeaders(token), body: JSON.stringify(body) });
      assert.equal(response.status, 200, await response.clone().text());
      const answer = (await response.json()) as Record<string, unknown>;
      assert.deepEqual(Object.keys(answer), ["evaluations"], JSON.stringify(body));
    }
  } finally {
    if (before.APP_URL === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = before.APP_URL;
    if (before.APP_PERMALINK_HOSTS === undefined) delete process.env.APP_PERMALINK_HOSTS;
    else process.env.APP_PERMALINK_HOSTS = before.APP_PERMALINK_HOSTS;
    await close();
  }
});

test("feature flags API: trace_sample.* flags carry the rate as a variant per platform (docs/observability/trace-sampling.md)", async () => {
  const { baseUrl, close } = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    const db = getDb();
    const [owner] = await db.insert(users).values({
      email: "trace-sample-owner@slock.test",
      name: "trace-sample-owner",
      passwordHash: await argon2.hash("password123"),
      emailVerified: true,
      profileSetupCompletedAt: new Date(),
    }).returning();
    const server = await createServer("Trace Sample", "trace-sample", owner.id);
    const token = await tokenForHuman(owner.email);
    const key = "trace_sample.mobile.thread_open";
    await createFeatureFlag({ key, randomizationUnit: "user", defaultEnabled: true, defaultVariant: "1", salt: key });
    await createFeatureFlagRule({ flagKey: key, stage: "platform", decision: "allow", values: ["mobile"], variant: "0.1" });

    const rateFor = async (platform: "web" | "mobile") => {
      const res = await fetch(`${baseUrl}/api/feature-flags/evaluate`, {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify({ serverId: server.id, platform, keys: traceSampleKeys("mobile.thread_open") }),
      });
      assert.equal(res.status, 200, await res.clone().text());
      const { evaluations } = await res.json() as { evaluations: Array<{ key: string; enabled: boolean; reason: string; variant?: string }> };
      assert.deepEqual(evaluations.find((evaluation) => evaluation.key === key), platform === "mobile"
        ? { key, enabled: true, reason: "platform_rule", variant: "0.1" }
        : { key, enabled: true, reason: "default", variant: "1" });
      return resolveTraceSampleRate("mobile.thread_open", evaluations, 0.5);
    };
    assert.equal(await rateFor("mobile"), 0.1);
    assert.equal(await rateFor("web"), 1);
  } finally {
    await close();
  }
});

test("feature flags API: a client gate keeps old builds and other OSes off while default on reaches every server", async () => {
  const { baseUrl, close } = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    const owner = async (name: string) => (await getDb().insert(users).values({
      email: `${name}@slock.test`,
      name,
      passwordHash: await argon2.hash("password123"),
      emailVerified: true,
      profileSetupCompletedAt: new Date(),
    }).returning())[0];
    const ownerA = await owner("feature-api-gate-a");
    const ownerB = await owner("feature-api-gate-b");
    const serverA = await createServer("Feature API Gate A", "feature-api-gate-a", ownerA.id);
    const serverB = await createServer("Feature API Gate B", "feature-api-gate-b", ownerB.id);
    const key = "api_client_gate_v0";
    // Today's shape: a client rule for a listed server, default off.
    await createFeatureFlag({ key, randomizationUnit: "server", defaultEnabled: false, salt: "api-client-gate" });
    const legacy = await createFeatureFlagRule({
      flagKey: key, stage: "client", decision: "allow", values: [serverA.id], clientOs: ["android"], minClientBuild: 13100000,
    });
    // With the client rule in place default-on is still refused (it would bypass the rule's floor).
    await assert.rejects(updateFeatureFlag(key, { defaultEnabled: true }), FeatureFlagRuleValidationError);

    const evaluate = async (ownerEmail: string, serverId: string, extra: Record<string, unknown>) => {
      const response = await fetch(`${baseUrl}/api/feature-flags/evaluate`, {
        method: "POST",
        headers: authHeaders(await tokenForHuman(ownerEmail)),
        body: JSON.stringify({ serverId, platform: "mobile", keys: [key], ...extra }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return ((await response.json()) as { evaluations: Array<{ enabled: boolean; reason: string }> }).evaluations[0];
    };
    const ANDROID_NEW = { os: "android", appVersion: "1.31.0", buildNumber: "13100000", buildType: "release" };

    // The move: gate {android >= 13100000}, drop the client rule, default on.
    await updateFeatureFlag(key, { clientGate: { android: 13100000 } });
    await deleteFeatureFlagRule(key, legacy.id);
    await updateFeatureFlag(key, { defaultEnabled: true });

    for (const [email, serverId] of [[ownerA.email, serverA.id], [ownerB.email, serverB.id]] as const) {
      assert.deepEqual(await evaluate(email, serverId, ANDROID_NEW), { key, enabled: true, reason: "default" });
      for (const extra of [
        { os: "android", appVersion: "1.30.0", buildNumber: "13000123", buildType: "release" },
        { os: "ios", buildNumber: "13100000", buildType: "release" },
        { os: "ohos", buildNumber: "13100000" },
        { os: "android" },
        { buildNumber: "13100000" },
        {},
      ]) {
        assert.deepEqual(await evaluate(email, serverId, extra), { key, enabled: false, reason: "client_gate" }, JSON.stringify(extra));
      }
    }
    // Web reads (no client facts) are off as well.
    assert.deepEqual(await evaluate(ownerA.email, serverA.id, { platform: "web" }), { key, enabled: false, reason: "client_gate" });

    // Removing the gate restores today's ungated behaviour.
    await updateFeatureFlag(key, { clientGate: null });
    assert.deepEqual(await evaluate(ownerB.email, serverB.id, {}), { key, enabled: true, reason: "default" });
  } finally {
    await close();
  }
});

test("feature flags: client gate shape is validated by the writer and by the database CHECK", async () => {
  const { close } = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    const key = "client_gate_shape_v0";
    await createFeatureFlag({ key, randomizationUnit: "server", salt: "client-gate-shape" });
    await createFeatureFlag({ key: "client_gate_created_v0", randomizationUnit: "server", clientGate: { ios: 7 } });
    const [created] = await getDb().select().from(featureFlags).where(eq(featureFlags.key, "client_gate_created_v0"));
    assert.deepEqual(created.clientGate, { ios: 7 });
    for (const bad of [{}, { web: 1 }, { android: -1 }, { android: 1.5 }, { android: "13100000" }]) {
      await assert.rejects(updateFeatureFlag(key, { clientGate: bad as never }), FeatureFlagRuleValidationError, JSON.stringify(bad));
      // The CHECK refuses the same values from any writer that skips the app-level check.
      await assert.rejects(
        getDb().update(featureFlags).set({ clientGate: bad as never }).where(eq(featureFlags.key, key)),
        (error: unknown) => /feature_flags_client_gate_valid/.test(String((error as { cause?: unknown }).cause ?? error) + JSON.stringify(error)),
        JSON.stringify(bad),
      );
    }
    for (const bad of ["android", [13100000]]) {
      await assert.rejects(
        getDb().update(featureFlags).set({ clientGate: bad as never }).where(eq(featureFlags.key, key)),
        JSON.stringify(bad),
      );
    }
    for (const good of [{ android: 13100000 }, { android: 0, ios: 1, ohos: 9007199254740991 }]) {
      await getDb().update(featureFlags).set({ clientGate: good }).where(eq(featureFlags.key, key));
      const [row] = await getDb().select().from(featureFlags).where(eq(featureFlags.key, key));
      assert.deepEqual(row.clientGate, good);
    }
  } finally {
    await close();
  }
});

test("client-config evaluates before revalidation and returns only registered effective values", async () => {
  const { baseUrl, close } = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    const db = getDb();
    const passwordHash = await argon2.hash("password123");
    const [owner, other] = await db.insert(users).values(["a", "b"].map(name => ({
      email: `client-config-${name}@slock.test`, name, passwordHash, emailVerified: true, profileSetupCompletedAt: new Date(),
    }))).returning();
    const server = await createServer("Client config", "client-config", owner.id);
    const token = await tokenForHuman(owner.email);
    const otherToken = await tokenForHuman(other.email);
    const url = `${baseUrl}/api/client-config?platform=mobile`;
    const get = (identity: string, etag = "", suffix = "") => fetch(url + suffix, {
      headers: { ...authHeaders(identity), "If-None-Match": etag, "Accept-Encoding": "gzip" },
    });

    await db.insert(featureFlags).values([
      { key: "cc_lab", defaultEnabled: false },
      { key: "cc_plan", defaultEnabled: false },
      { key: "cc_private", defaultEnabled: false },
      { key: "cc_default", defaultEnabled: true, clientDefaultOn: true },
      { key: "cc_hidden", defaultEnabled: true, clientPlatforms: [] },
      { key: "cc_web", defaultEnabled: true, clientPlatforms: ["web" as const] },
      { key: "cc_build", defaultEnabled: true, clientGate: { android: 100 } },
      { key: "cc_payload", defaultEnabled: true, defaultVariant: "x".repeat(1500) },
      { key: "trace_sample.mobile", defaultEnabled: true, defaultVariant: ".25" },
      { key: "trace_sample.mobile.http_error", defaultEnabled: false },
      { key: "cc_server", defaultEnabled: true, randomizationUnit: "server" as const },
    ].map(row => ({ salt: row.key, randomizationUnit: "user" as const, clientPlatforms: ["mobile" as const], ...row })));
    await createFeatureFlagRule({ flagKey: "cc_private", stage: "user", decision: "allow", values: [owner.id] });
    await db.insert(labDefinitions).values({ key: "cc_lab", name: "CC", description: "Test", state: "open" });
    await db.insert(featureFlagRules).values([
      { flagKey: "cc_lab", stage: "lab", decision: "allow", values: ["cc_lab"] },
      { flagKey: "cc_plan", stage: "plan", decision: "allow", values: ["pro"] },
    ]);
    await db.update(servers).set({ plan: "free" }).where(eq(servers.id, server.id));
    const first = await get(token);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("content-encoding"), "gzip");
    const tag = first.headers.get("etag")!;
    assert.match(tag, /^W\/"cc1:[a-f0-9]{16}"$/);
    const body = await first.json();
    assert.equal(body.flags.cc_private, true);
    for (const key of ["cc_default", "cc_hidden", "cc_web", "cc_server", "cc_build"]) assert.equal(body.flags[key], undefined);
    assert.equal(body.variants.cc_payload.length, 1500);
    assert.equal(body.traceSample["mobile.thread_open"], 0.25);
    assert.equal(body.traceSample["mobile.http_error"], 0);
    assert.equal(body.evaluations, undefined);
    await createFeatureFlag({ key: "cc_unrelated", randomizationUnit: "user", salt: "test" });
    const unchanged = await get(token, tag);
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.headers.get("etag"), tag);
    assert.equal(await unchanged.text(), "");
    for (const response of [first, unchanged]) {
      assert.equal(response.headers.get("cache-control"), "private, no-cache, no-store, must-revalidate");
      assert.equal(response.headers.get("cdn-cache-control"), "no-store");
      assert.equal(response.headers.get("cloudflare-cdn-cache-control"), "no-store");
      assert.match(response.headers.get("vary")!, /Authorization/i);
      assert.match(response.headers.get("vary")!, /Accept-Encoding/i);
    }
    const second = await get(otherToken, tag);
    assert.equal(second.status, 200);
    assert.notEqual(second.headers.get("etag"), tag);
    assert.equal((await second.json()).flags.cc_private, undefined);
    const built = await get(token, tag, "&clientOs=android&clientBuild=100");
    assert.equal(built.status, 200);
    assert.equal((await built.json()).flags.cc_build, true);
    await setFeatureFlagKillSwitch("cc_default", true);
    const killed = await get(token, tag);
    assert.equal(killed.status, 200);
    assert.equal((await killed.json()).flags.cc_default, false);
    const scoped = await get(token, "", `&serverId=${server.id}`);
    assert.equal((await scoped.json()).flags.cc_server, true);
    assert.equal((await get(otherToken, scoped.headers.get("etag")!, `&serverId=${server.id}`)).status, 403);
    await db.insert(serverLabAccess).values({ serverId: server.id, enabled: true });
    await db.insert(serverLabEnrollments).values({ serverId: server.id, labKey: "cc_lab", enabled: true });
    const enrolled = await get(token, scoped.headers.get("etag")!, `&serverId=${server.id}`);
    assert.equal(enrolled.status, 200);
    assert.equal((await enrolled.json()).flags.cc_lab, true);
    await db.update(servers).set({ plan: "pro" }).where(eq(servers.id, server.id));
    const upgraded = await get(token, enrolled.headers.get("etag")!, `&serverId=${server.id}`);
    assert.equal(upgraded.status, 200);
    assert.equal((await upgraded.json()).flags.cc_plan, true);
    assert.equal((await fetch(url, { headers: { "If-None-Match": tag } })).status, 401);
  } finally {
    await close();
  }
});
