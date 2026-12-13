import assert from "node:assert/strict";
import { test } from "vitest";
import { BADGE_READ_RATE_LIMIT_PER_MINUTE, isBadgeReadRequest } from "./app";

// The GET /api/me/badge limit (app.ts createBadgeReadLimiter) sits on the
// whole /api/me mount; it counts only the badge read (me.badge.api.test.ts
// pins the 429 end to end).

test("only GET/HEAD /badge under /api/me is counted", () => {
  assert.equal(isBadgeReadRequest({ method: "GET", path: "/badge" }), true);
  assert.equal(isBadgeReadRequest({ method: "HEAD", path: "/badge" }), true);
  assert.equal(isBadgeReadRequest({ method: "GET", path: "/badge/" }), true);
  assert.equal(isBadgeReadRequest({ method: "POST", path: "/badge" }), false);
  assert.equal(isBadgeReadRequest({ method: "GET", path: "/notification-settings" }), false);
  assert.equal(isBadgeReadRequest({ method: "GET", path: "/badges" }), false);
  assert.equal(BADGE_READ_RATE_LIMIT_PER_MINUTE, 30);
});
