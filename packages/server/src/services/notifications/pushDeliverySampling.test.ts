import assert from "node:assert/strict";
import { PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY } from "@botiverse/raft-shared";
import { eq } from "drizzle-orm";
import type { DatabaseExecutor } from "../../db/index";
import { featureFlagRules, featureFlags } from "../../db/schema";
import { dbTest as test } from "../../test/integration/dbTest";
import { FLAG_READ_CACHE_TTL_MS, forgetCachedFlags } from "../featureFlagReadCache";
import {
  __setPushDeliverySampleCacheTtlForTests,
  clearPushDeliverySampleCache,
  pushDeliverySampleTargetKey,
  resolvePushDeliverySampleRates,
} from "./pushDeliverySampling";

const USER_A = "00000000-0000-4000-8000-00000000a001";
const USER_B = "00000000-0000-4000-8000-00000000a002";
const SERVER_1 = "00000000-0000-4000-8000-00000000b001";

function countingExecutor(db: DatabaseExecutor): { executor: DatabaseExecutor; selects: () => number; reset: () => void } {
  let count = 0;
  const executor = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "select") {
        count += 1;
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    executor,
    selects: () => count,
    reset: () => { count = 0; },
  };
}

afterEach(() => {
  __setPushDeliverySampleCacheTtlForTests(0);
  clearPushDeliverySampleCache();
});

test("missing, disabled, kill-switched, and invalid-variant flags fail closed to 0 (even under FEATURE_FLAGS_DEFAULT_ON)", async ({ db }) => {
  const target = { userId: USER_A, serverId: SERVER_1 };
  const key = pushDeliverySampleTargetKey(USER_A, SERVER_1);

  const missing = await resolvePushDeliverySampleRates([target], {
    executor: db,
    env: { FEATURE_FLAGS_DEFAULT_ON: "1" },
  });
  assert.equal(missing.get(key), 0);

  await db.insert(featureFlags).values({
    key: PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY,
    enabled: false,
    killSwitch: false,
    randomizationUnit: "user",
    defaultEnabled: true,
    defaultVariant: "1",
    salt: "push-obs-test",
  });
  assert.equal((await resolvePushDeliverySampleRates([target], { executor: db })).get(key), 0);

  await db.update(featureFlags)
    .set({ enabled: true, killSwitch: true })
    .where(eq(featureFlags.key, PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY));
  assert.equal((await resolvePushDeliverySampleRates([target], { executor: db })).get(key), 0);

  await db.update(featureFlags)
    .set({ enabled: true, killSwitch: false, defaultEnabled: true, defaultVariant: "not-a-rate" })
    .where(eq(featureFlags.key, PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY));
  assert.equal((await resolvePushDeliverySampleRates([target], { executor: db })).get(key), 0);

  await db.update(featureFlags)
    .set({ defaultVariant: null })
    .where(eq(featureFlags.key, PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY));
  assert.equal((await resolvePushDeliverySampleRates([target], { executor: db })).get(key), 1);

  await db.update(featureFlags)
    .set({ defaultVariant: "0.1" })
    .where(eq(featureFlags.key, PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY));
  assert.equal((await resolvePushDeliverySampleRates([target], { executor: db })).get(key), 0.1);
});

test("global fast-path cache answers every user with 0 DB queries and invalidates immediately on forgetCachedFlags", async ({ db }) => {
  __setPushDeliverySampleCacheTtlForTests(FLAG_READ_CACHE_TTL_MS);
  const counted = countingExecutor(db);

  // Missing flag populates global 0 cache; second call hits cache with 0 DB queries for any user.
  const first = await resolvePushDeliverySampleRates([{ userId: USER_A, serverId: SERVER_1 }], { executor: counted.executor });
  assert.equal(first.get(pushDeliverySampleTargetKey(USER_A, SERVER_1)), 0);
  assert.ok(counted.selects() > 0);

  counted.reset();
  const second = await resolvePushDeliverySampleRates([{ userId: USER_B, serverId: SERVER_1 }], { executor: counted.executor });
  assert.equal(second.get(pushDeliverySampleTargetKey(USER_B, SERVER_1)), 0);
  assert.equal(counted.selects(), 0, "global cache must serve other users with zero DB queries");

  // Enable flag globally with variant 0.25 and notify cache invalidation.
  await db.insert(featureFlags).values({
    key: PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY,
    enabled: true,
    killSwitch: false,
    randomizationUnit: "user",
    defaultEnabled: true,
    defaultVariant: "0.25",
    salt: "push-obs-global",
  });
  forgetCachedFlags([PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY]);

  const third = await resolvePushDeliverySampleRates([{ userId: USER_A, serverId: SERVER_1 }], { executor: counted.executor });
  assert.equal(third.get(pushDeliverySampleTargetKey(USER_A, SERVER_1)), 0.25);

  counted.reset();
  const fourth = await resolvePushDeliverySampleRates([
    { userId: USER_A, serverId: SERVER_1 },
    { userId: USER_B, serverId: SERVER_1 },
  ], { executor: counted.executor });
  assert.equal(fourth.get(pushDeliverySampleTargetKey(USER_A, SERVER_1)), 0.25);
  assert.equal(fourth.get(pushDeliverySampleTargetKey(USER_B, SERVER_1)), 0.25);
  assert.equal(counted.selects(), 0, "warm global rate serves all users with zero DB queries");
});

test("identity-scoped rules batch missing targets once and serve cached users with 0 DB queries", async ({ db }) => {
  __setPushDeliverySampleCacheTtlForTests(FLAG_READ_CACHE_TTL_MS);
  await db.insert(featureFlags).values({
    key: PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY,
    enabled: true,
    killSwitch: false,
    randomizationUnit: "user",
    defaultEnabled: false,
    defaultVariant: null,
    salt: "push-obs-scoped",
  });
  await db.insert(featureFlagRules).values({
    flagKey: PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY,
    stage: "user",
    priority: 1,
    decision: "allow",
    values: [USER_A],
    variant: "0.5",
  });

  const counted = countingExecutor(db);
  const first = await resolvePushDeliverySampleRates([
    { userId: USER_A, serverId: SERVER_1 },
    { userId: USER_B, serverId: SERVER_1 },
  ], { executor: counted.executor });
  assert.equal(first.get(pushDeliverySampleTargetKey(USER_A, SERVER_1)), 0.5);
  assert.equal(first.get(pushDeliverySampleTargetKey(USER_B, SERVER_1)), 0);
  assert.ok(counted.selects() > 0);

  counted.reset();
  const second = await resolvePushDeliverySampleRates([
    { userId: USER_A, serverId: SERVER_1 },
    { userId: USER_B, serverId: SERVER_1 },
  ], { executor: counted.executor });
  assert.equal(second.get(pushDeliverySampleTargetKey(USER_A, SERVER_1)), 0.5);
  assert.equal(second.get(pushDeliverySampleTargetKey(USER_B, SERVER_1)), 0);
  assert.equal(counted.selects(), 0, "warm per-target cache executes zero DB queries");

  // Updating the rule + invalidating picks up the new rate immediately.
  await db.update(featureFlagRules)
    .set({ variant: "1" })
    .where(eq(featureFlagRules.flagKey, PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY));
  forgetCachedFlags([PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY]);

  const third = await resolvePushDeliverySampleRates([{ userId: USER_A, serverId: SERVER_1 }], { executor: counted.executor });
  assert.equal(third.get(pushDeliverySampleTargetKey(USER_A, SERVER_1)), 1);
});

test("DB read errors fail closed to 0 without poisoning the cache", async ({ db }) => {
  __setPushDeliverySampleCacheTtlForTests(FLAG_READ_CACHE_TTL_MS);
  await db.insert(featureFlags).values({
    key: PUSH_DELIVERY_TRACE_SAMPLE_FLAG_KEY,
    enabled: true,
    killSwitch: false,
    randomizationUnit: "user",
    defaultEnabled: true,
    defaultVariant: "1",
    salt: "push-obs-err",
  });

  const failingExecutor = {
    select() {
      throw new Error("db unavailable");
    },
  } as unknown as DatabaseExecutor;

  const failed = await resolvePushDeliverySampleRates([{ userId: USER_A, serverId: SERVER_1 }], { executor: failingExecutor });
  assert.equal(failed.get(pushDeliverySampleTargetKey(USER_A, SERVER_1)), 0);

  const recovered = await resolvePushDeliverySampleRates([{ userId: USER_A, serverId: SERVER_1 }], { executor: db });
  assert.equal(recovered.get(pushDeliverySampleTargetKey(USER_A, SERVER_1)), 1, "failed read must not have been cached");
});
