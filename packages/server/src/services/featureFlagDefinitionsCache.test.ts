// The per-process copy of feature_flags + feature_flag_rules that evaluations
// outside a transaction read (featureFlagService.ts, FLAG_DEFINITIONS_MAX_AGE_MS):
// a write on this replica is read back at once, a forget from the change
// notifier drops it, a change nothing announced is seen within the max age, and
// an explicit executor (a write deciding by a flag) never reads the copy.
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { openTestApp } from "../test/integration/app";
import { getDb } from "../db/index";
import { featureFlags } from "../db/schema";
import { clearFlagReadCache, forgetCachedFlags, forgetChangedFlags } from "./featureFlagReadCache";
import {
  FLAG_DEFINITIONS_MAX_AGE_MS,
  FLAG_DEFINITIONS_REFRESH_WAIT_MS,
  __setFeatureFlagDefinitionsCacheForTests,
  __wrapFeatureFlagDefinitionsLoadForTests,
  createFeatureFlag,
  evaluateFeatureFlag,
  setFeatureFlagKillSwitch,
} from "./featureFlagService";

const serverId = "00000000-0000-4000-8000-00000000fd01";

async function withCache(run: () => Promise<void>): Promise<void> {
  const { close } = await openTestApp("pglite://", 0);
  __setFeatureFlagDefinitionsCacheForTests(true);
  try {
    await run();
  } finally {
    vi.useRealTimers();
    __setFeatureFlagDefinitionsCacheForTests(false);
    await close();
  }
}

/** A change no writer here announced (another replica, a missed notice). */
async function killBehindTheCache(key: string): Promise<void> {
  await getDb().update(featureFlags).set({ killSwitch: true }).where(eq(featureFlags.key, key));
}

test("an unannounced change is seen once the copy is FLAG_DEFINITIONS_MAX_AGE_MS old, not before", async () => {
  await withCache(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const key = "definitions_cache_age_v0";
    await createFeatureFlag({ key, randomizationUnit: "server", defaultEnabled: true, salt: "definitions-cache-age" });
    assert.equal((await evaluateFeatureFlag({ key, serverId })).enabled, true);
    await killBehindTheCache(key);
    vi.advanceTimersByTime(FLAG_DEFINITIONS_MAX_AGE_MS - 1);
    assert.equal((await evaluateFeatureFlag({ key, serverId })).enabled, true, "still the copy");
    vi.advanceTimersByTime(1);
    assert.deepEqual(await evaluateFeatureFlag({ key, serverId }), { key, enabled: false, reason: "kill_switch" });
  });
});

test("a write on this replica is read back at once", async () => {
  await withCache(async () => {
    const key = "definitions_cache_local_write_v0";
    await createFeatureFlag({ key, randomizationUnit: "server", defaultEnabled: true, salt: "definitions-cache-write" });
    assert.equal((await evaluateFeatureFlag({ key, serverId })).enabled, true);
    await setFeatureFlagKillSwitch(key, true);
    assert.deepEqual(await evaluateFeatureFlag({ key, serverId }), { key, enabled: false, reason: "kill_switch" });
  });
});

test("the change notifier's forget drops the copy; other cached answers' forgets do not", async () => {
  await withCache(async () => {
    const key = "definitions_cache_forget_v0";
    await createFeatureFlag({ key, randomizationUnit: "server", defaultEnabled: true, salt: "definitions-cache-forget" });
    assert.equal((await evaluateFeatureFlag({ key, serverId })).enabled, true);
    await killBehindTheCache(key);
    assert.equal((await evaluateFeatureFlag({ key, serverId })).enabled, true, "not announced yet");
    forgetCachedFlags(["computer_owner"]);
    clearFlagReadCache();
    assert.equal((await evaluateFeatureFlag({ key, serverId })).enabled, true, "answer-cache forgets keep the copy");
    forgetChangedFlags([key]);
    assert.equal((await evaluateFeatureFlag({ key, serverId })).enabled, false);
  });
});

test("an explicit executor reads the tables, never the copy", async () => {
  await withCache(async () => {
    const key = "definitions_cache_executor_v0";
    await createFeatureFlag({ key, randomizationUnit: "server", defaultEnabled: true, salt: "definitions-cache-executor" });
    assert.equal((await evaluateFeatureFlag({ key, serverId })).enabled, true);
    await killBehindTheCache(key);
    assert.equal((await evaluateFeatureFlag({ key, serverId }, getDb())).enabled, false);
    assert.equal((await evaluateFeatureFlag({ key, serverId })).enabled, true, "the copy is unchanged until it ages out");
  });
});

test("a slow refresh of an aged copy answers from the old copy after FLAG_DEFINITIONS_REFRESH_WAIT_MS and lands in the background", async () => {
  await withCache(async () => {
    const key = "definitions_cache_slow_refresh_v0";
    await createFeatureFlag({ key, randomizationUnit: "server", defaultEnabled: true, salt: "definitions-cache-slow" });
    assert.equal((await evaluateFeatureFlag({ key, serverId })).enabled, true);
    await killBehindTheCache(key);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    __wrapFeatureFlagDefinitionsLoadForTests(async (load) => { await gate; return load(); });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.advanceTimersByTime(FLAG_DEFINITIONS_MAX_AGE_MS);
    const waiting = evaluateFeatureFlag({ key, serverId });
    await vi.advanceTimersByTimeAsync(FLAG_DEFINITIONS_REFRESH_WAIT_MS);
    assert.equal((await waiting).enabled, true, "the old copy after the wait");
    assert.equal((await evaluateFeatureFlag({ key, serverId })).enabled, true, "the refresh is still running: no new wait");
    vi.useRealTimers();
    release();
    await vi.waitFor(async () => {
      assert.deepEqual(await evaluateFeatureFlag({ key, serverId }), { key, enabled: false, reason: "kill_switch" });
    });
  });
});

test("a dropped copy is never served, however slow the read", async () => {
  await withCache(async () => {
    const key = "definitions_cache_slow_dropped_v0";
    await createFeatureFlag({ key, randomizationUnit: "server", defaultEnabled: true, salt: "definitions-cache-dropped" });
    assert.equal((await evaluateFeatureFlag({ key, serverId })).enabled, true);
    await killBehindTheCache(key);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    __wrapFeatureFlagDefinitionsLoadForTests(async (load) => { await gate; return load(); });
    forgetChangedFlags([key]);
    let settled = false;
    const waiting = evaluateFeatureFlag({ key, serverId }).then((answer) => { settled = true; return answer; });
    await new Promise((resolve) => setTimeout(resolve, FLAG_DEFINITIONS_REFRESH_WAIT_MS + 200));
    assert.equal(settled, false, "waits for the read");
    release();
    assert.equal((await waiting).enabled, false);
  });
});

test("a failed refresh of an aged copy answers from the old copy", async () => {
  await withCache(async () => {
    const key = "definitions_cache_failed_refresh_v0";
    await createFeatureFlag({ key, randomizationUnit: "server", defaultEnabled: true, salt: "definitions-cache-failed" });
    assert.equal((await evaluateFeatureFlag({ key, serverId })).enabled, true);
    await killBehindTheCache(key);
    __wrapFeatureFlagDefinitionsLoadForTests(async () => { throw new Error("primary unavailable"); });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.advanceTimersByTime(FLAG_DEFINITIONS_MAX_AGE_MS);
    assert.equal((await evaluateFeatureFlag({ key, serverId })).enabled, true);
  });
});
