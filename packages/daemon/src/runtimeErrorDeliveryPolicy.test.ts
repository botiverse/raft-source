import assert from "node:assert/strict";

import {
  providerLimitBackoffDelayMs,
  providerLimitExponentialBackoffMaxMs,
  QUOTA_RESET_BACKOFF_MAX_MS,
  RUNTIME_ERROR_DELIVERY_BACKOFF_BASE_MS,
  RUNTIME_ERROR_DELIVERY_BACKOFF_MAX_MS,
  runtimeErrorDeliveryBackoffDelayMs,
} from "./runtimeErrorDeliveryPolicy";

test("providerLimitExponentialBackoffMaxMs raises no-reset quota_exhausted ceiling to QUOTA_RESET_BACKOFF_MAX_MS (60m) while keeping transient_rate_limit and explicit test overrides intact", () => {
  assert.equal(
    providerLimitExponentialBackoffMaxMs({ kind: "quota_exhausted" }, RUNTIME_ERROR_DELIVERY_BACKOFF_MAX_MS, false),
    QUOTA_RESET_BACKOFF_MAX_MS,
  );
  assert.equal(
    providerLimitExponentialBackoffMaxMs({ kind: "transient_rate_limit" }, RUNTIME_ERROR_DELIVERY_BACKOFF_MAX_MS, false),
    RUNTIME_ERROR_DELIVERY_BACKOFF_MAX_MS,
  );
  assert.equal(
    providerLimitExponentialBackoffMaxMs(undefined, RUNTIME_ERROR_DELIVERY_BACKOFF_MAX_MS, false),
    RUNTIME_ERROR_DELIVERY_BACKOFF_MAX_MS,
  );
  // Explicit maxMs (e.g. shortened test policy) is always respected.
  assert.equal(
    providerLimitExponentialBackoffMaxMs({ kind: "quota_exhausted" }, 250, true),
    250,
  );
});

test("quota_exhausted without resetsAt grows exponentially past 5m up to 60m (QUOTA_RESET_BACKOFF_MAX_MS)", () => {
  const nowMs = Date.parse("2026-12-12T22:00:00.000Z");
  const quotaLimit = { kind: "quota_exhausted" as const };
  const delayAt = (attempts: number) => {
    const exponentialDelayMs = runtimeErrorDeliveryBackoffDelayMs(attempts, {
      baseMs: RUNTIME_ERROR_DELIVERY_BACKOFF_BASE_MS,
      maxMs: providerLimitExponentialBackoffMaxMs(quotaLimit, RUNTIME_ERROR_DELIVERY_BACKOFF_MAX_MS, false),
      jitterRatio: 0,
      jitterUnit: 0,
    });
    return providerLimitBackoffDelayMs({ providerLimit: quotaLimit, exponentialDelayMs, nowMs });
  };
  assert.deepEqual(
    [1, 5, 6, 7, 8, 9, 10, 11].map(delayAt),
    [10_000, 160_000, 320_000, 640_000, 1_280_000, 2_560_000, QUOTA_RESET_BACKOFF_MAX_MS, QUOTA_RESET_BACKOFF_MAX_MS],
  );
});
