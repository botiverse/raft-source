// evaluateGlobalFeatureFlag: a global flag (no server, no user) is answered by
// its row's kill switch, enabled and default_enabled, not stopped by the
// randomization unit. Regression: agent_auth_cache had a real enabled row in
// production and still read off (`missing_server_unit` through
// evaluateFeatureFlag), so the auth cache never ran.
import { dbTest as test } from "../test/integration/dbTest";
import assert from "node:assert/strict";
import { afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { featureFlagRules, featureFlags } from "../db/schema";
import {
  AGENT_AUTH_CACHE_FEATURE_FLAG_KEY,
  RISINGWAVE_SHADOW_READ_FEATURE_FLAG_KEY,
  evaluateFeatureFlag,
  evaluateGlobalFeatureFlag,
} from "./featureFlagService";
import {
  __setRisingWaveShadowReadEnabledForTests,
  isRisingWaveShadowReadFlagEnabled,
} from "../db/risingwaveShadow";
import {
  __setAgentCredentialAuthCacheEnabledForTests,
  isAgentCredentialAuthCacheEnabled,
} from "./agentCredentialAuthCache";
// Loaded here, under NODE_ENV=test, so its read cache stays off (ttl 0) in the case that changes NODE_ENV.
import { __setFlagReadCacheTtlForTests } from "./featureFlagReadCache";

const PRODUCTION: NodeJS.ProcessEnv = { DEPLOYMENT_ENV: "production" };
const STAGING_DEFAULT_ON: NodeJS.ProcessEnv = { DEPLOYMENT_ENV: "staging", FEATURE_FLAGS_DEFAULT_ON: "true" };

afterEach(() => {
  __setAgentCredentialAuthCacheEnabledForTests(null);
  __setRisingWaveShadowReadEnabledForTests(null);
});

test("a real enabled row with a server unit answers on globally", async ({ db }) => {
  const key = "global_read_on_v0";
  await db.insert(featureFlags).values({
    key, randomizationUnit: "server", enabled: true, defaultEnabled: true, defaultVariant: "v1", salt: "global-read",
  });
  // The shared evaluator, with no server id, stops at the unit: the production bug.
  assert.deepEqual(await evaluateFeatureFlag({ key }, db, PRODUCTION), { key, enabled: false, reason: "missing_server_unit" });
  assert.deepEqual(await evaluateGlobalFeatureFlag(key, db, PRODUCTION), { key, enabled: true, reason: "default", variant: "v1" });
});

test("rules and the unit are ignored; kill switch, enabled and default_enabled decide", async ({ db }) => {
  await db.insert(featureFlags).values([
    { key: "global_read_killed_v0", randomizationUnit: "server", enabled: true, defaultEnabled: true, killSwitch: true, salt: "g" },
    { key: "global_read_disabled_v0", randomizationUnit: "server", enabled: false, defaultEnabled: true, salt: "g" },
    { key: "global_read_default_off_v0", randomizationUnit: "user", enabled: true, defaultEnabled: false, salt: "g" },
    { key: "global_read_gated_v0", randomizationUnit: "server", enabled: true, defaultEnabled: true, clientGate: { android: 1 }, salt: "g" },
  ]);
  // A deny rule on an on row and an allow rule on an off row change nothing globally.
  await db.insert(featureFlags).values({ key: "global_read_denied_v0", randomizationUnit: "server", enabled: true, defaultEnabled: true, salt: "g" });
  await db.insert(featureFlagRules).values([
    { flagKey: "global_read_denied_v0", stage: "percentage", decision: "deny", values: [], percentageBasisPoints: 10_000 },
    { flagKey: "global_read_default_off_v0", stage: "percentage", decision: "allow", values: [], percentageBasisPoints: 10_000 },
  ]);
  const read = (key: string) => evaluateGlobalFeatureFlag(key, db, PRODUCTION);
  assert.deepEqual(await read("global_read_killed_v0"), { key: "global_read_killed_v0", enabled: false, reason: "kill_switch" });
  assert.deepEqual(await read("global_read_disabled_v0"), { key: "global_read_disabled_v0", enabled: false, reason: "flag_disabled" });
  assert.deepEqual(await read("global_read_default_off_v0"), { key: "global_read_default_off_v0", enabled: false, reason: "default" });
  assert.deepEqual(await read("global_read_gated_v0"), { key: "global_read_gated_v0", enabled: false, reason: "client_gate" });
  assert.deepEqual(await read("global_read_denied_v0"), { key: "global_read_denied_v0", enabled: true, reason: "default" });
  // Staging default-on flips a stored default_enabled=false, but never the kill switch.
  assert.equal((await evaluateGlobalFeatureFlag("global_read_default_off_v0", db, STAGING_DEFAULT_ON)).enabled, true);
  assert.equal((await evaluateGlobalFeatureFlag("global_read_killed_v0", db, STAGING_DEFAULT_ON)).enabled, false);
});

test("a missing row keeps evaluateFeatureFlag's missing-flag fallback", async ({ db }) => {
  const key = "global_read_missing_v0";
  for (const env of [PRODUCTION, STAGING_DEFAULT_ON]) {
    const expected = await evaluateFeatureFlag({ key }, db, env);
    assert.deepEqual(await evaluateGlobalFeatureFlag(key, db, env), { key, enabled: expected.enabled, reason: "missing_flag" });
  }
  assert.equal((await evaluateGlobalFeatureFlag(key, db, PRODUCTION)).enabled, false);
  assert.equal((await evaluateGlobalFeatureFlag(key, db, STAGING_DEFAULT_ON)).enabled, true);
});

test("isAgentCredentialAuthCacheEnabled reads a real agent_auth_cache row, with no override", async ({ db }) => {
  __setFlagReadCacheTtlForTests(0);
  // NODE_ENV=test pins the default override to false; clear it for this read only.
  const nodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  try {
    __setAgentCredentialAuthCacheEnabledForTests(null);
    await db.insert(featureFlags).values({
      key: AGENT_AUTH_CACHE_FEATURE_FLAG_KEY, randomizationUnit: "server", enabled: true, defaultEnabled: true, salt: "agent-auth-cache",
    });
    assert.equal(await isAgentCredentialAuthCacheEnabled(), true);
    await db.update(featureFlags).set({ killSwitch: true }).where(eq(featureFlags.key, AGENT_AUTH_CACHE_FEATURE_FLAG_KEY));
    assert.equal(await isAgentCredentialAuthCacheEnabled(), false);
  } finally {
    process.env.NODE_ENV = nodeEnv;
    __setAgentCredentialAuthCacheEnabledForTests(null);
  }
});

test("isRisingWaveShadowReadFlagEnabled defaults ON when missing and stops on kill_switch or enabled=false", async ({ db }) => {
  __setFlagReadCacheTtlForTests(0);
  const nodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  try {
    __setRisingWaveShadowReadEnabledForTests(null);
    // Missing row defaults ON so existing shadow reads continue without seeding a row.
    assert.equal(await isRisingWaveShadowReadFlagEnabled(), true);
    await db.insert(featureFlags).values({
      key: RISINGWAVE_SHADOW_READ_FEATURE_FLAG_KEY,
      randomizationUnit: "server",
      enabled: true,
      defaultEnabled: true,
      salt: "rw-shadow-read",
    });
    assert.equal(await isRisingWaveShadowReadFlagEnabled(), true);
    await db.update(featureFlags).set({ killSwitch: true }).where(eq(featureFlags.key, RISINGWAVE_SHADOW_READ_FEATURE_FLAG_KEY));
    assert.equal(await isRisingWaveShadowReadFlagEnabled(), false);
    await db.update(featureFlags).set({ killSwitch: false, enabled: false }).where(eq(featureFlags.key, RISINGWAVE_SHADOW_READ_FEATURE_FLAG_KEY));
    assert.equal(await isRisingWaveShadowReadFlagEnabled(), false);
  } finally {
    process.env.NODE_ENV = nodeEnv;
    __setRisingWaveShadowReadEnabledForTests(null);
  }
});
