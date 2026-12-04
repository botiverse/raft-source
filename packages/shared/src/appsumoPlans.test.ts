import assert from "node:assert/strict";
import { isAppSumoTier, getBillingCapacity, getBillingCapacityLimitState, getBillingUsage } from "./index";

test("AppSumo limits people by tier and admits agents even when all human seats are used", () => {
  for (const [tier, maxHumans] of [[1, 1], [2, 3], [3, 6], [4, 10]] as const) {
    const capacity = getBillingCapacity({ plan: "pro", appsumo: { tier, lifetime: true } });
    assert.deepEqual(capacity, { maxHumans, maxAgents: -1, maxUniversalSeats: -1 });
    const below = getBillingUsage(maxHumans - 1, 101, "seat_v1");
    const full = getBillingUsage(maxHumans, 101, "seat_v1");
    assert.equal(getBillingCapacityLimitState(capacity, below, "human", "seat_v1").reached, false);
    assert.equal(getBillingCapacityLimitState(capacity, full, "human", "seat_v1").reached, true);
    assert.equal(getBillingCapacityLimitState(capacity, full, "agent", "seat_v1").reached, false);
  }
  assert.equal(getBillingCapacity({ plan: "pro", proPackQuantity: 2 }).maxUniversalSeats, 2);
});

test("unknown AppSumo tiers are rejected at the provider boundary", () => {
  for (const value of [0, 5, -1, 1.5, "1", null, undefined]) assert.equal(isAppSumoTier(value), false);
  for (const value of [1, 2, 3, 4]) assert.equal(isAppSumoTier(value), true);
});
