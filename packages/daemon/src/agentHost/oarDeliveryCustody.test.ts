// The delivery trial breaker (#136): one sign-in's waits between trials.
import assert from "node:assert/strict";
import { DEFAULT_DELIVERY_CUSTODY_TIMINGS, DeliveryTrialBreaker } from "./oarDeliveryCustody";

const MIN = 60_000;

function breaker(nowMs: { value: number }, bound = {}) {
  return new DeliveryTrialBreaker(DEFAULT_DELIVERY_CUSTODY_TIMINGS, () => nowMs.value, () => {}, bound);
}

test("the waits start at 5 minutes, double, and stop at 30; a failed trial is tried after the next one", () => {
  const now = { value: 1_000_000 };
  const b = breaker(now);
  try {
    assert.equal(b.nextTrialAtMs, now.value + 5 * MIN);
    const waits: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      now.value = b.nextTrialAtMs;
      assert.equal(b.due(), true);
      b.begin("agent-1");
      assert.equal(b.due(), false, "one trial at a time");
      b.fail();
      waits.push((b.nextTrialAtMs - now.value) / MIN);
    }
    assert.deepEqual(waits, [10, 20, 30, 30, 30]);
  } finally {
    b.dispose();
  }
});

test("a rate limit is tried at its reported reset, and never before the ledger's own wait ends", () => {
  const now = { value: 1_000_000 };
  const reset = breaker(now, { untilMs: now.value + 2 * MIN, reportedReset: true });
  const longWait = breaker(now, { untilMs: now.value + 50 * MIN });
  const shortWait = breaker(now, { untilMs: now.value + MIN });
  try {
    assert.equal(reset.nextTrialAtMs, now.value + 2 * MIN, "the reset, not the 5-minute wait");
    assert.equal(longWait.nextTrialAtMs, now.value + 50 * MIN, "not before the wait ends");
    assert.equal(shortWait.nextTrialAtMs, now.value + 5 * MIN, "a short wait still waits the breaker's 5 minutes");
    now.value += 2 * MIN;
    reset.begin("agent-1");
    reset.fail({ untilMs: now.value + 7 * MIN, reportedReset: true });
    assert.equal(reset.nextTrialAtMs, now.value + 7 * MIN, "a failed trial with a reported reset: that reset");
  } finally {
    reset.dispose();
    longWait.dispose();
    shortWait.dispose();
  }
});

// #proj-runtime:#107: a used-up quota (a wait up to 8 days to a reported reset) is tried during its wait.
test("a used-up quota is tried 30 min after the hit, then at 1 h, 2 h, 4 h, 4 h; never later than the wait's end", () => {
  const now = { value: 1_000_000 };
  const days = { untilMs: now.value + 8 * 24 * 60 * MIN, reportedReset: true, quota: true };
  const b = breaker(now, days);
  try {
    assert.equal(b.nextTrialAtMs, now.value + 30 * MIN, "not the reset 8 days out");
    const waits: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      now.value = b.nextTrialAtMs;
      assert.equal(b.due(), true);
      b.begin("agent-1");
      assert.equal(b.nextTrialAtMs - now.value, b.delayMs(), "a running trial's deadline: the sign-in trial's wait");
      b.fail(days);
      waits.push((b.nextTrialAtMs - now.value) / MIN);
    }
    assert.deepEqual(waits, [60, 120, 240, 240, 240]);
    // The reset comes sooner than the next wait: tried at the reset.
    now.value += MIN;
    b.begin("agent-1");
    b.fail({ untilMs: now.value + 10 * MIN, reportedReset: true, quota: true });
    assert.equal(b.nextTrialAtMs, now.value + 10 * MIN);
  } finally {
    b.dispose();
  }
});

test("a quota without a reported reset is tried at its wait's end when that comes first (never sooner than the sign-in trial's wait); a reset read later never pushes a mid-wait trial out", () => {
  const now = { value: 1_000_000 };
  const shortWait = breaker(now, { untilMs: now.value + 20 * MIN, quota: true });
  const tinyWait = breaker(now, { untilMs: now.value + 10_000, quota: true });
  const longWait = breaker(now, { untilMs: now.value + 3 * 24 * 60 * MIN, quota: true });
  try {
    assert.equal(shortWait.nextTrialAtMs, now.value + 20 * MIN);
    assert.equal(tinyWait.nextTrialAtMs, now.value + 5 * MIN, "a 10 s backoff: not tried more often than today");
    assert.equal(longWait.nextTrialAtMs, now.value + 30 * MIN);
    assert.equal(longWait.reportedReset(now.value + 2 * 24 * 60 * MIN), false, "the mid-wait trial stays");
    assert.equal(longWait.nextTrialAtMs, now.value + 30 * MIN);
    assert.equal(longWait.reportedReset(now.value + 10 * MIN), true, "a sooner reset: tried then");
    assert.equal(longWait.nextTrialAtMs, now.value + 10 * MIN);
  } finally {
    shortWait.dispose();
    tinyWait.dispose();
    longWait.dispose();
  }
});

test("a trial now is due at once unless one runs; a hand-back with the gate open moves the next time out", () => {
  const now = { value: 1_000_000 };
  const b = breaker(now);
  try {
    assert.equal(b.trialNow(), true);
    assert.equal(b.due(), true);
    b.begin("agent-1");
    assert.equal(b.trialNow(), false, "not while a trial runs");
    assert.equal(b.postpone(), false, "the trial's start already closed the gate");
    now.value = b.nextTrialAtMs + 1;
    assert.equal(b.postpone(), true, "a trial past its time: the gate it reopened closes again");
    assert.equal(b.nextTrialAtMs, now.value + 5 * MIN);
    assert.equal(b.abandonTrial(), true);
    assert.equal(b.due(), true, "its agent left: the next one is due now");
  } finally {
    b.dispose();
  }
});

test("a trial window that passes with no delivery starts the next wait, counting no failure", async () => {
  let closed = 0;
  const b = new DeliveryTrialBreaker({ trialFirstDelayMs: 20, trialMaxDelayMs: 80, quotaTrialFirstDelayMs: 20, quotaTrialMaxDelayMs: 80, trialWindowMs: 20 }, () => Date.now(), () => { closed += 1; });
  try {
    const first = b.nextTrialAtMs;
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(closed >= 1, true);
    assert.equal(b.failures, 0);
    assert.ok(b.nextTrialAtMs > first, "a later time is stated");
  } finally {
    b.dispose();
  }
});

test("a due timer that fires before the clock reads the trial time is armed again, never lost", async () => {
  const now = { value: 1_000_000 };
  let due = 0;
  const b = new DeliveryTrialBreaker({ trialFirstDelayMs: 20, trialMaxDelayMs: 20, quotaTrialFirstDelayMs: 20, quotaTrialMaxDelayMs: 20, trialWindowMs: 60_000 }, () => now.value, () => {}, {}, () => { due += 1; });
  try {
    // The timer fires (real time passes) while the clock still reads before the trial time.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(due, 0);
    now.value = b.nextTrialAtMs;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(due, 1, "the re-armed timer ran onDue once the time came");
  } finally {
    b.dispose();
  }
});

// #107 review: a lapse or a postpone keeps to the quota waits; a hold that changes kind moves the breaker.
test("a used-up quota's gate that closes with no delivery, or a postpone, waits the quota wait (capped at the wait's end), not the sign-in trial's 5 minutes", async () => {
  const quotaBound = { untilMs: Date.now() + 24 * 60 * 60_000, reportedReset: true, quota: true };
  let closed = 0;
  const b = new DeliveryTrialBreaker({ trialFirstDelayMs: 10, trialMaxDelayMs: 10, quotaTrialFirstDelayMs: 40, quotaTrialMaxDelayMs: 40, trialWindowMs: 10 }, () => Date.now(), () => { closed += 1; }, quotaBound);
  try {
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.ok(closed >= 1, "the gate closed once with no delivery");
    assert.ok(b.nextTrialAtMs - Date.now() > 15, "the next one is a quota wait away, not the 10 ms sign-in wait");
  } finally {
    b.dispose();
  }
  const now = { value: 1_000_000 };
  const p = breaker(now, { untilMs: now.value + 24 * 60 * MIN, reportedReset: true, quota: true });
  try {
    now.value = p.nextTrialAtMs;
    assert.equal(p.postpone(), true);
    assert.equal(p.nextTrialAtMs, now.value + 30 * MIN, "the quota wait, not 5 min");
  } finally {
    p.dispose();
  }
});

test("rebound: a sign-in whose hold becomes a used-up quota's (or stops being one) follows the new waits, unless a trial runs", () => {
  const now = { value: 1_000_000 };
  const b = breaker(now);
  try {
    assert.equal(b.nextTrialAtMs, now.value + 5 * MIN);
    assert.equal(b.rebound({}), false, "same kind: nothing moves");
    assert.equal(b.rebound({ untilMs: now.value + 3 * 24 * 60 * MIN, reportedReset: true, quota: true }), true);
    assert.equal(b.nextTrialAtMs, now.value + 30 * MIN, "tried mid-wait, not at the reset");
    assert.equal(b.rebound({}), true, "a credential hold again: the 5 min wait");
    assert.equal(b.nextTrialAtMs, now.value + 5 * MIN);
    now.value = b.nextTrialAtMs;
    b.begin("agent-1");
    const during = b.nextTrialAtMs;
    assert.equal(b.rebound({ untilMs: now.value + MIN, quota: true }), false, "a running trial keeps its deadline");
    assert.equal(b.nextTrialAtMs, during);
  } finally {
    b.dispose();
  }
});
