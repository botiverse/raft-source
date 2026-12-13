import assert from "node:assert/strict";

import {
  isAgentApiRequestSafeToRepeat,
  isPrimaryUnavailableAnswer,
  primaryUnavailableRetryDelayMs,
} from "./primaryUnavailable";

const url = (path: string) => new URL(path, "https://api.raft.build");

test("only 503 with code primary_unavailable is the answer", () => {
  assert.equal(isPrimaryUnavailableAnswer(503, "primary_unavailable"), true);
  assert.equal(isPrimaryUnavailableAnswer(500, "primary_unavailable"), false);
  assert.equal(isPrimaryUnavailableAnswer(503, "overloaded"), false);
  assert.equal(isPrimaryUnavailableAnswer(503, null), false);
});

test("the wait: Retry-After seconds plus up to half of it, at most 30 s; 2 s when missing or unreadable", () => {
  assert.equal(primaryUnavailableRetryDelayMs("5", () => 0), 5000);
  assert.equal(primaryUnavailableRetryDelayMs("5", () => 0.999), 7497);
  assert.equal(primaryUnavailableRetryDelayMs("0", () => 0), 1000, "at least 1 s");
  assert.equal(primaryUnavailableRetryDelayMs("90", () => 0), 30_000);
  assert.equal(primaryUnavailableRetryDelayMs(null, () => 0), 2000);
  assert.equal(primaryUnavailableRetryDelayMs("Wed, 21 Oct 2026 07:28:00 GMT", () => 0), 2000, "an HTTP date is not read");
  assert.equal(primaryUnavailableRetryDelayMs("-3", () => 0), 2000);
});

test("safe to repeat: reads that consume nothing, and keyed writes with their key", () => {
  assert.equal(isAgentApiRequestSafeToRepeat("GET", url("/internal/agent-api/history?channel=%23ops"), null), true);
  assert.equal(isAgentApiRequestSafeToRepeat("get", url("/internal/agent-api/history"), null), true);
  assert.equal(isAgentApiRequestSafeToRepeat("GET", url("/internal/agent-api/history?unread=true"), null), false);
  assert.equal(isAgentApiRequestSafeToRepeat("GET", url("/internal/agent-api/events"), null), false);
  const keyed = JSON.stringify({ target: "#ops", content: "hi", idempotencyKey: "k1" });
  assert.equal(isAgentApiRequestSafeToRepeat("POST", url("/internal/agent-api/v2/send"), keyed), true);
  assert.equal(isAgentApiRequestSafeToRepeat("POST", url("/internal/agent-api/v2/send"), JSON.stringify({ target: "#ops" })), false, "no key");
  assert.equal(isAgentApiRequestSafeToRepeat("POST", url("/internal/agent-api/v2/send"), JSON.stringify({ idempotencyKey: "  " })), false, "blank key");
  assert.equal(isAgentApiRequestSafeToRepeat("POST", url("/internal/agent-api/reactions"), keyed), false, "a route that does not honour a key");
  assert.equal(isAgentApiRequestSafeToRepeat("PUT", url("/internal/agent-api/messages/m1/card"), keyed), true);
  assert.equal(isAgentApiRequestSafeToRepeat("POST", url("/internal/agent-api/v2/send"), "not json"), false);
});
