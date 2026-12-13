// R5 1d (#proj-deploy:#49): the Server's `503 primary_unavailable`. A read is
// sent again after the Server's wait (plus jitter), a few times within a
// budget, then said as one retryable sentence. A keyed write that carries its
// key is sent again too; any other write never is, and its result is said to
// be unknown, never "failed".
import assert from "node:assert/strict";
import http from "node:http";

import type { AgentContext } from "./auth/env";
import { ApiClient, resetSentRequestsForTests } from "./client";
import { CliError } from "./core/errors";
import {
  PRIMARY_UNAVAILABLE_CONSUMING_READ_NEXT,
  PRIMARY_UNAVAILABLE_CONSUMING_READ_SENTENCE,
  PRIMARY_UNAVAILABLE_WRITE_UNKNOWN_NEXT,
  PRIMARY_UNAVAILABLE_WRITE_UNKNOWN_SENTENCE,
  setPrimaryUnavailableWaitForTests,
} from "./core/primaryUnavailable";

const UNAVAILABLE = { code: "primary_unavailable", error: "The database is temporarily unavailable. Try again shortly." };

type Answer = { status: number; body: Record<string, unknown>; headers?: Record<string, string> };
const unavailable = (retryAfter = "2"): Answer => ({ status: 503, body: UNAVAILABLE, headers: { "retry-after": retryAfter } });
const okAnswer: Answer = { status: 200, body: { ok: true } };

async function withServer(
  answers: Answer[],
  run: (context: AgentContext, requests: string[], waits: number[]) => Promise<void>,
): Promise<void> {
  const requests: string[] = [];
  const waits: number[] = [];
  const restore = setPrimaryUnavailableWaitForTests({ sleep: async (ms) => { waits.push(ms); }, random: () => 0 });
  let next = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push(`${req.method} ${req.url}${body ? ` ${body}` : ""}`);
      const answer = answers[Math.min(next++, answers.length - 1)]!;
      res.writeHead(answer.status, { "content-type": "application/json", ...answer.headers }).end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  resetSentRequestsForTests();
  try {
    await run({
      agentId: "agent-1",
      serverId: "server-1",
      serverUrl: `http://127.0.0.1:${address.port}`,
      token: "sk_agent_x",
      clientMode: "self-hosted-runner",
      secretSource: "profile-credential-file",
      activeCapabilities: null,
    }, requests, waits);
  } finally {
    restore();
    resetSentRequestsForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const HISTORY = "/internal/agent-api/history?channel=%23ops";

test("a read refused with 503 primary_unavailable is sent again after Retry-After and succeeds", async () => {
  await withServer([unavailable("3"), unavailable("3"), okAnswer], async (context, requests, waits) => {
    const res = await new ApiClient(context).request<{ ok: boolean }>("GET", HISTORY);
    assert.equal(res.ok, true);
    assert.deepEqual(res.data, { ok: true });
    assert.equal(requests.length, 3);
    assert.deepEqual(waits, [3000, 3000], "the Server's wait (no jitter at random 0)");
  });
});

test("a read still refused after 3 retries is one retryable sentence; nothing changed", async () => {
  await withServer([unavailable("2")], async (context, requests, waits) => {
    const error = await new ApiClient(context).request("GET", HISTORY).then(() => assert.fail("refused"), (err: unknown) => err);
    assert.ok(error instanceof CliError, String(error));
    assert.equal(error.retryable, true);
    assert.equal(error.message, "Raft's database is temporarily unavailable (tried 4 times over 6 seconds).");
    assert.equal(error.suggestedNextAction, "Wait a minute, then run the same command again; nothing was changed.");
    assert.equal(requests.length, 4, "the first send and 3 retries");
    assert.deepEqual(waits, [2000, 2000, 2000]);
  });
});

test("the waits stay within the budget: a long Retry-After is capped at 30 s and stops after 60 s in all", async () => {
  await withServer([unavailable("120")], async (context, requests, waits) => {
    await new ApiClient(context).request("GET", HISTORY).then(() => assert.fail("refused"), (err: unknown) => err);
    assert.deepEqual(waits, [30_000, 30_000]);
    assert.equal(requests.length, 3);
  });
});

test("the jitter adds up to half the Server's wait", async () => {
  const waits: number[] = [];
  const restore = setPrimaryUnavailableWaitForTests({ sleep: async (ms) => { waits.push(ms); }, random: () => 0.999 });
  try {
    const { PrimaryUnavailableRetry } = await import("./core/primaryUnavailable");
    const retry = new PrimaryUnavailableRetry();
    assert.equal(await retry.waitBeforeNext("4"), true);
    assert.equal(await retry.waitBeforeNext(null), true);
    assert.deepEqual(waits, [5998, 2999], "4 s + up to 2 s; no Retry-After: 2 s + up to 1 s");
  } finally {
    restore();
  }
});

test("a consuming read (unread=true) is not sent again and says the read position may have moved", async () => {
  await withServer([unavailable("2"), okAnswer], async (context, requests, waits) => {
    const res = await new ApiClient(context).request("GET", `${HISTORY}&unread=true`);
    assert.equal(res.status, 503);
    assert.equal(res.error, PRIMARY_UNAVAILABLE_CONSUMING_READ_SENTENCE);
    assert.equal(res.suggestedNextAction, PRIMARY_UNAVAILABLE_CONSUMING_READ_NEXT);
    assert.doesNotMatch(`${res.error} ${res.suggestedNextAction}`, /twice/);
    assert.equal(requests.length, 1);
    assert.deepEqual(waits, []);
  });
});

test("inbox read (a POST that consumes a page) is not sent again and says the read position may have moved", async () => {
  await withServer([unavailable("2"), okAnswer], async (context, requests, waits) => {
    const res = await new ApiClient(context).request("POST", "/internal/agent-api/inbox/read", { target: "#ops" });
    assert.equal(res.status, 503);
    assert.equal(res.error, PRIMARY_UNAVAILABLE_CONSUMING_READ_SENTENCE);
    assert.equal(res.suggestedNextAction, PRIMARY_UNAVAILABLE_CONSUMING_READ_NEXT);
    assert.equal(requests.length, 1);
    assert.deepEqual(waits, []);
  });
});

test("a write with no idempotency key is sent once and its result is unknown, never 'failed'", async () => {
  await withServer([unavailable("2"), okAnswer], async (context, requests, waits) => {
    const res = await new ApiClient(context).request("POST", "/internal/agent-api/reactions", { messageId: "m1", emoji: "👍" });
    assert.equal(res.ok, false);
    assert.equal(res.status, 503);
    assert.equal(res.errorCode, "primary_unavailable");
    assert.equal(res.error, PRIMARY_UNAVAILABLE_WRITE_UNKNOWN_SENTENCE);
    assert.equal(res.suggestedNextAction, PRIMARY_UNAVAILABLE_WRITE_UNKNOWN_NEXT);
    assert.doesNotMatch(res.error ?? "", /fail/i);
    assert.equal(requests.length, 1, "never sent again");
    assert.deepEqual(waits, []);
  });
});

test("a keyed send that carries its key is sent again with the same key and succeeds", async () => {
  await withServer([unavailable("1"), okAnswer], async (context, requests, waits) => {
    const body = { target: "#ops", content: "hi", idempotencyKey: "key-1" };
    const res = await new ApiClient(context).request("POST", "/internal/agent-api/v2/send", body);
    assert.equal(res.ok, true);
    assert.equal(requests.length, 2);
    assert.equal(requests[0], requests[1], "the same request, the same key");
    assert.deepEqual(waits, [1000]);
  });
});

test("a keyed send still refused after its retries is not thrown: its result is unknown and the command reconciles", async () => {
  await withServer([unavailable("1")], async (context, requests) => {
    const res = await new ApiClient(context).request("POST", "/internal/agent-api/v2/send", { target: "#ops", content: "hi", idempotencyKey: "key-1" });
    assert.equal(res.status, 503);
    assert.equal(res.error, PRIMARY_UNAVAILABLE_WRITE_UNKNOWN_SENTENCE);
    assert.equal(requests.length, 4);
  });
});

test("a 503 with another code is left as it is", async () => {
  await withServer([{ status: 503, body: { code: "overloaded", error: "Busy." }, headers: { "retry-after": "1" } }, okAnswer], async (context, requests, waits) => {
    const res = await new ApiClient(context).request("GET", HISTORY);
    assert.equal(res.status, 503);
    assert.equal(res.error, "Busy.");
    assert.equal(requests.length, 1);
    assert.deepEqual(waits, []);
  });
});
