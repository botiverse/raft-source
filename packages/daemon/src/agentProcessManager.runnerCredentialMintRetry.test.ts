// R5 1d (#proj-deploy:#49): a runner credential mint refused with the Server's
// `503 primary_unavailable` is retried after the Server's wait (Retry-After
// plus jitter, at most 30 s), not the short fixed one, so the daemons it
// refused don't all come back together; other failures keep the fixed wait.
import assert from "node:assert/strict";

import { runnerCredentialMintHttpError, runnerCredentialRetryDelayMs } from "./agentProcessManager";

test("503 primary_unavailable: retryable, waiting the Server's Retry-After (plus up to half of it)", () => {
  const err = runnerCredentialMintHttpError(503, "primary_unavailable", "HTTP 503 primary_unavailable", "4");
  assert.equal(err.retryable, true);
  assert.equal(err.code, "primary_unavailable");
  const wait = runnerCredentialRetryDelayMs(err);
  assert.ok(wait >= 4000 && wait <= 6000, `wait ${wait}`);
});

test("a long Retry-After is capped at 30 s", () => {
  assert.ok(runnerCredentialRetryDelayMs(runnerCredentialMintHttpError(503, "primary_unavailable", "x", "600")) <= 30_000);
});

test("any other failure keeps the short fixed wait", () => {
  const other = runnerCredentialMintHttpError(503, "overloaded", "x", "4");
  assert.equal(other.retryable, true);
  assert.equal(other.retryAfterMs, undefined);
  assert.equal(runnerCredentialRetryDelayMs(other), runnerCredentialRetryDelayMs(new Error("fetch failed")));
  assert.equal(runnerCredentialMintHttpError(400, "bad_request", "x", null).retryable, false);
});
