import assert from "node:assert/strict";
import { test } from "vitest";

import { FEEDBACK_DIAGNOSTICS_BUNDLE_INFLIGHT_TTL_MS, FeedbackDiagnosticsBundleLimiter } from "./feedbackDiagnosticsBundleLimiter";

test("diagnostics bundle limiter: one at a time per machine, at most 3 per rolling hour", () => {
  let now = 0;
  const limiter = new FeedbackDiagnosticsBundleLimiter(() => now);
  const first = limiter.admit("m1");
  assert.equal(first.ok, true);
  assert.deepEqual(limiter.admit("m1").ok, false, "busy while packing");
  assert.equal((limiter.admit("m1") as { reason: string }).reason, "busy");
  assert.equal(limiter.admit("m2").ok, true, "other machines are independent");
  if (first.ok) first.release();
  for (let i = 0; i < 2; i++) {
    now += 1000;
    const next = limiter.admit("m1");
    assert.equal(next.ok, true);
    if (next.ok) next.release();
  }
  now += 1000;
  const fourth = limiter.admit("m1");
  assert.equal(fourth.ok, false);
  assert.equal((fourth as { reason: string }).reason, "rate_limited");
  now = 60 * 60 * 1000 + 1;
  assert.equal(limiter.admit("m1").ok, true, "the oldest request left the hour");
});

test("diagnostics bundle limiter: an unanswered request stops blocking after the TTL; release is idempotent", () => {
  let now = 0;
  const limiter = new FeedbackDiagnosticsBundleLimiter(() => now, 10);
  const first = limiter.admit("m1");
  now += FEEDBACK_DIAGNOSTICS_BUNDLE_INFLIGHT_TTL_MS;
  const second = limiter.admit("m1");
  assert.equal(second.ok, true);
  if (first.ok) first.release();
  assert.equal(limiter.admit("m1").ok, false, "the stale release does not free the newer request");
  if (second.ok) { second.release(); second.release(); }
  assert.equal(limiter.admit("m1").ok, true);
});
