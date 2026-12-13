// A send's first-touch freshness check (prepareAgentApiSideEffectForward ->
// loadRecentTargetMessages): the daemon looks at the target's latest messages
// before a send it has no boundary for. When the look cannot confirm what is
// new: a 429 (the agent's history reads are rate limited) refuses a send this
// daemon holds locally, retryable, with the wait; anything else (a 5xx,
// another error status, a network error or timeout) lets the send go as
// before, so a history outage never becomes a send outage, and the proxy span
// says the check was incomplete and why. A 404 stays an empty page.
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { BasicTracer, MemoryTraceSink, parseAgentApiRateLimitedBody } from "@botiverse/raft-shared";
import { setDaemonFetchImplForTests } from "./daemonFetch";
import { __resetAgentCredentialProxyForTest, registerAgentCredentialProxy } from "./agentCredentialProxy";

type UpstreamCall = { url: string; method: string };

/** Upstream mock: the history look answers `history`; every other call is a successful send. */
function mockUpstream(history: (() => Response) | Error): UpstreamCall[] {
  const calls: UpstreamCall[] = [];
  setDaemonFetchImplForTests((async (input: unknown, init?: { method?: string }) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET" });
    if (new URL(url).pathname === "/internal/agent-api/history") {
      if (history instanceof Error) throw history;
      return history();
    }
    return new Response(JSON.stringify({ state: "sent", messageId: "sent-1" }), { status: 200, headers: { "content-type": "application/json" } });
  }) as never);
  return calls;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): () => Response {
  return () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function fetchFailed(code: string): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
}

const SERVER_HISTORY_429 = {
  error: "This agent is reading message history too often: the limit is 5000 history reads an hour. Wait 40 minutes before reading history again.",
  code: "RATE_LIMITED",
  retryAfterSeconds: 2400,
  details: { operation: "historyRead", limit: 5000, windowSeconds: 3600, retryAfterSeconds: 2400 },
};

async function send(sink: MemoryTraceSink, path: "/internal/agent-api/send" | "/internal/agent-api/v2/send" = "/internal/agent-api/send") {
  const decisions: unknown[] = [];
  const handle = await registerAgentCredentialProxy({
    agentId: "agent-fresh",
    launchId: "launch-fresh",
    serverUrl: "https://api.raft.build",
    apiKey: "sk_agent_server_side",
    activeCapabilities: "send,read",
    tracer: new BasicTracer({ sink }),
    inboxCoordinator: {
      getBoundary: () => undefined,
      getPendingMessages: () => [],
      consumeVisibleMessages: () => undefined,
      recordFreshnessDecision: (input) => decisions.push(input),
    },
  });
  const res = await fetch(`${handle.proxyUrl}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.proxyToken}`, "content-type": "application/json" },
    body: JSON.stringify({ target: "#general", content: "hello" }),
  });
  return { res, decisions };
}

function proxySpan(sink: MemoryTraceSink) {
  const spans = sink.getAllSpans().filter((span) => span.name === "daemon.agent_proxy.request");
  assert.equal(spans.length, 1);
  return spans[0]!;
}

function incompleteEvent(sink: MemoryTraceSink) {
  return proxySpan(sink).events?.find((event) => event.name === "daemon.agent_proxy.freshness_check_incomplete");
}

const sentUpstream = (calls: UpstreamCall[]) => calls.filter((call) => call.method === "POST").length;

afterEach(async () => {
  setDaemonFetchImplForTests(undefined);
  await __resetAgentCredentialProxyForTest();
});

test("a 429 on the look refuses the send, retryable: the agent API's RATE_LIMITED body with the Server's wait and Retry-After", async () => {
  const calls = mockUpstream(json(429, SERVER_HISTORY_429, { "retry-after": "2400" }));
  const sink = new MemoryTraceSink();
  const { res, decisions } = await send(sink);

  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "2400");
  const body = await res.json();
  const limited = parseAgentApiRateLimitedBody(body);
  assert.ok(limited, "the RATE_LIMITED shape agent clients already read");
  assert.equal(limited.details.retryAfterSeconds, 2400);
  assert.equal(
    limited.error,
    "Couldn't check #general for new messages before sending, because this agent is reading message history too often; nothing was sent. Try again in 2400 seconds.",
  );
  assert.equal(sentUpstream(calls), 0, "the send never reached the Server");
  assert.deepEqual(decisions, [], "no freshness decision: nothing was confirmed");

  const span = proxySpan(sink);
  assert.equal(span.attrs?.outcome, "local_response");
  assert.equal(span.attrs?.local_response_kind, "freshness_check_rate_limited");
  assert.equal(span.attrs?.http_status, 429);
  assert.equal(span.attrs?.freshness_check_incomplete, true);
  assert.equal(span.attrs?.freshness_check_reason, "http_429");
  assert.equal(span.attrs?.freshness_check_blocked, true);
  assert.equal(incompleteEvent(sink)?.attrs?.reason, "http_429");
});

test("a 429 that is not the agent API's body still refuses, with the wait from Retry-After", async () => {
  const calls = mockUpstream(json(429, { error: "Too many requests" }, { "retry-after": "17" }));
  const sink = new MemoryTraceSink();
  const { res } = await send(sink);

  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "17");
  const body = await res.json() as Record<string, unknown>;
  assert.equal(body.code, "freshness_check_rate_limited");
  assert.equal(body.retryAfterSeconds, 17);
  assert.match(String(body.error), /^Couldn't check #general for new messages before sending.*Try again in 17 seconds\.$/);
  assert.equal(sentUpstream(calls), 0);

  // No wait known: still refused, "shortly", no Retry-After.
  setDaemonFetchImplForTests(undefined);
  await __resetAgentCredentialProxyForTest();
  mockUpstream(json(429, {}));
  const bare = await send(new MemoryTraceSink());
  assert.equal(bare.res.status, 429);
  assert.equal(bare.res.headers.get("retry-after"), null);
  const bareBody = await bare.res.json() as Record<string, unknown>;
  assert.equal(bareBody.retryAfterSeconds, undefined);
  assert.match(String(bareBody.error), /Try again shortly\.$/);
});

test("a v2 send (never held by this daemon) goes on a 429, traced as incomplete and not blocked", async () => {
  const calls = mockUpstream(json(429, SERVER_HISTORY_429, { "retry-after": "2400" }));
  const sink = new MemoryTraceSink();
  const { res } = await send(sink, "/internal/agent-api/v2/send");

  assert.equal(res.status, 200);
  assert.equal(sentUpstream(calls), 1);
  const span = proxySpan(sink);
  assert.equal(span.attrs?.freshness_check_reason, "http_429");
  assert.equal(span.attrs?.freshness_check_blocked, false);
});

for (const [name, history, reason, httpStatus] of [
  ["a 5xx", json(503, { error: "unavailable" }), "http_5xx", 503],
  ["another error status", json(403, { error: "forbidden", code: "scope_denied" }), "http_403", 403],
  ["a network error", fetchFailed("ECONNREFUSED"), "network_error", undefined],
  ["a timeout", fetchFailed("UND_ERR_HEADERS_TIMEOUT"), "timeout", undefined],
  ["a 200 that is not a page", () => new Response("<html>", { status: 200, headers: { "content-type": "application/json" } }), "invalid_response", 200],
] as const) {
  test(`${name} on the look lets the send go, as before, traced as incomplete (${reason})`, async () => {
    const calls = mockUpstream(history);
    const sink = new MemoryTraceSink();
    const { res, decisions } = await send(sink);

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { state: "sent", messageId: "sent-1" });
    assert.equal(sentUpstream(calls), 1, "the send reached the Server");
    assert.equal((decisions[0] as { reason?: string } | undefined)?.reason, "no_exact_target_pending_or_recent_context");

    const span = proxySpan(sink);
    assert.equal(span.attrs?.outcome, "upstream_response");
    assert.equal(span.attrs?.freshness_check_incomplete, true);
    assert.equal(span.attrs?.freshness_check_reason, reason);
    assert.equal(span.attrs?.freshness_check_blocked, false);
    const event = incompleteEvent(sink);
    assert.equal(event?.attrs?.reason, reason);
    assert.equal(event?.attrs?.http_status, httpStatus);
    if (history instanceof Error) assert.ok(event?.attrs?.cause_code, "a scrubbed cause code");
  });
}

for (const [name, history] of [
  ["a 404 (a thread with no replies yet)", json(404, { code: "NOT_FOUND", error: "Message abc in #general has no replies yet" })],
  ["an empty page", json(200, { messages: [] })],
] as const) {
  test(`${name} is a confirmed empty look: the send goes and nothing is traced as incomplete`, async () => {
    const calls = mockUpstream(history);
    const sink = new MemoryTraceSink();
    const { res } = await send(sink);

    assert.equal(res.status, 200);
    assert.equal(sentUpstream(calls), 1);
    assert.equal(proxySpan(sink).attrs?.freshness_check_incomplete, undefined);
    assert.equal(incompleteEvent(sink), undefined);
  });
}
