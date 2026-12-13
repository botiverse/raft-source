// #431: requestDaemonScopeAttestation asks over the machine WebSocket first
// and goes to POST /internal/machine/scope-attestation whenever the socket
// does not answer: no capability, not ready, a timeout, a closed socket, the
// server's `use_http`, a 5xx. A signed answer or a 4xx refusal is final.
import assert from "node:assert/strict";
import type { MachineScopeAttestationRequestMessage, MachineScopeAttestationResultMessage } from "@botiverse/raft-shared";
import { HttpStatusError } from "./chatBridgeRequest";
import type { OutboundSendResult } from "./connection";
import {
  classifyDirectUploadFailure,
  releaseScopeAttestationSocket,
  requestDaemonScopeAttestation,
  setScopeAttestationSocket,
} from "./directUploadCapability";
import { ScopeAttestationSocket } from "./scopeAttestationSocket";

const SERVER_URL = "https://raft.test";

/** One result's own fields, per outcome. */
type ResultFields = MachineScopeAttestationResultMessage extends infer M
  ? M extends MachineScopeAttestationResultMessage ? Omit<M, "type" | "requestId"> : never
  : never;
const API_KEY = "sk_computer_test";

const grant = {
  attestation: "signed-over-socket",
  scope: "daemon-trace-bundle:create",
  audience: "trace-ingest-worker",
  resource: "servers/s/machines/m/trace-bundles",
  metadata: { uploadId: "u1" },
  expiresAt: "2026-12-08T00:02:00.000Z",
};

function harness(options: { capable?: boolean; ready?: boolean; sendResult?: OutboundSendResult; timeoutMs?: number } = {}) {
  const sent: MachineScopeAttestationRequestMessage[] = [];
  let ready = options.ready ?? true;
  let n = 0;
  const socket = new ScopeAttestationSocket({
    serverUrl: `${SERVER_URL}/`,
    apiKey: API_KEY,
    send: (msg) => {
      sent.push(msg);
      return options.sendResult ?? "sent";
    },
    readySent: () => ready,
    timeoutMs: options.timeoutMs ?? 50,
    newRequestId: () => `req-${++n}`,
  });
  socket.setServerCapable(options.capable ?? true);
  setScopeAttestationSocket(socket);
  const httpCalls: Array<{ url: string; body: unknown }> = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    httpCalls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify({ ...grant, attestation: "signed-over-http" }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const ask = (overrides: { apiKey?: string; signal?: AbortSignal; timeoutMs?: number } = {}) => requestDaemonScopeAttestation({
    serverUrl: SERVER_URL,
    apiKey: overrides.apiKey ?? API_KEY,
    scope: "daemon-trace-bundle:create",
    metadata: { bundleId: "b1", bundleSha256: "a".repeat(64), bundleSizeBytes: 10 },
    fetchImpl,
    ...(overrides.signal ? { signal: overrides.signal } : {}),
    ...(overrides.timeoutMs ? { timeoutMs: overrides.timeoutMs } : {}),
  });
  const answer = (result: ResultFields & { requestId?: string }) => {
    socket.acceptResult({ type: "machine:scope_attestation:result", requestId: result.requestId ?? sent.at(-1)!.requestId, ...result } as MachineScopeAttestationResultMessage);
  };
  return { socket, sent, httpCalls, ask, answer, setReady: (value: boolean) => { ready = value; } };
}

let current: ScopeAttestationSocket | null = null;
afterEach(() => {
  if (current) releaseScopeAttestationSocket(current);
  current = null;
});

function track<T extends { socket: ScopeAttestationSocket }>(h: T): T {
  current = h.socket;
  return h;
}

test("the socket's answer is used and no HTTP request is made", async () => {
  const h = track(harness());
  const pending = h.ask();
  await Promise.resolve();
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0], {
    type: "machine:scope_attestation:request",
    requestId: "req-1",
    request: { scope: "daemon-trace-bundle:create", metadata: { bundleId: "b1", bundleSha256: "a".repeat(64), bundleSizeBytes: 10 } },
  });
  h.answer({ outcome: "signed", grant });
  assert.deepEqual(await pending, grant);
  assert.equal(h.httpCalls.length, 0);
});

test("a refusal over the socket is the HTTP answer: same error, same classification, no HTTP retry", async () => {
  const h = track(harness());
  const pending = h.ask();
  await Promise.resolve();
  h.answer({ outcome: "error", status: 403, error: "That agentId isn't an agent bound to this machine.", code: "machine_evidence_agent_not_bound" });
  const err = await pending.catch((e: unknown) => e);
  assert.ok(err instanceof Error);
  assert.equal(err.message, "Failed to request daemon scope attestation (403): That agentId isn't an agent bound to this machine.");
  assert.ok(err.cause instanceof HttpStatusError);
  assert.equal((err.cause as HttpStatusError).serverCode, "machine_evidence_agent_not_bound");
  assert.deepEqual(classifyDirectUploadFailure(err), { stage: "attestation", httpStatus: 403, httpClass: "4xx" });
  assert.equal(h.httpCalls.length, 0);
});

test("no answer in time: the request goes over HTTP, and a late answer is ignored", async () => {
  const h = track(harness({ timeoutMs: 10 }));
  const result = await h.ask();
  assert.equal(result.attestation, "signed-over-http");
  assert.equal(h.sent.length, 1);
  assert.equal(h.httpCalls.length, 1);
  assert.equal(h.httpCalls[0]!.url, `${SERVER_URL}/internal/machine/scope-attestation`);
  h.answer({ outcome: "signed", grant, requestId: "req-1" });
});

test("the socket closes while waiting: the request goes over HTTP at once", async () => {
  const h = track(harness({ timeoutMs: 60_000 }));
  const pending = h.ask();
  await Promise.resolve();
  assert.equal(h.sent.length, 1);
  h.socket.connectionClosed();
  assert.equal((await pending).attestation, "signed-over-http");
  // Until the next context restates the capability, nothing goes on the socket.
  await h.ask();
  assert.equal(h.sent.length, 1);
  assert.equal(h.httpCalls.length, 2);
});

test("a server without the capability, a socket whose ready is not sent, or a frame not written: HTTP", async () => {
  const noCap = track(harness({ capable: false }));
  assert.equal((await noCap.ask()).attestation, "signed-over-http");
  assert.equal(noCap.sent.length, 0);

  const notReady = track(harness({ ready: false }));
  assert.equal((await notReady.ask()).attestation, "signed-over-http");
  assert.equal(notReady.sent.length, 0);

  const held = track(harness({ sendResult: "held", timeoutMs: 60_000 }));
  assert.equal((await held.ask()).attestation, "signed-over-http");
  assert.equal(held.httpCalls.length, 1);
});

test("the server says use_http (a legacy key): HTTP now and for the rest of the connection", async () => {
  const h = track(harness({ timeoutMs: 60_000 }));
  const first = h.ask();
  await Promise.resolve();
  h.answer({ outcome: "use_http", reason: "principal_unsupported" });
  assert.equal((await first).attestation, "signed-over-http");
  await h.ask();
  assert.equal(h.sent.length, 1, "not asked on the socket again");
  // A new connection whose context advertises it asks again.
  h.socket.connectionClosed();
  h.socket.setServerCapable(true);
  const third = h.ask();
  await Promise.resolve();
  assert.equal(h.sent.length, 2);
  h.answer({ outcome: "signed", grant });
  assert.equal((await third).attestation, "signed-over-socket");
});

test("a request with another key or server, or no socket at all, goes over HTTP", async () => {
  const h = track(harness());
  assert.equal((await h.ask({ apiKey: "sk_computer_other" })).attestation, "signed-over-http");
  assert.equal(h.sent.length, 0);
  releaseScopeAttestationSocket(h.socket);
  current = null;
  assert.equal((await h.ask()).attestation, "signed-over-http");
  assert.equal(h.sent.length, 0);
});

test("the caller's abort ends the wait, and the HTTP request sees the same abort", async () => {
  const h = track(harness({ timeoutMs: 60_000 }));
  const controller = new AbortController();
  const pending = h.ask({ signal: controller.signal });
  await Promise.resolve();
  assert.equal(h.sent.length, 1);
  controller.abort(new Error("caller gave up"));
  await assert.rejects(pending);
  assert.equal(h.httpCalls.length, 0, "no HTTP request goes out for an aborted caller");
});

test("a 5xx over the socket is not final: the request goes over HTTP (signing is stateless), and the socket stays in use", async () => {
  const h = track(harness({ timeoutMs: 60_000 }));
  const pending = h.ask();
  await Promise.resolve();
  h.answer({ outcome: "error", status: 503, error: "Scope attestation is not configured" });
  assert.equal((await pending).attestation, "signed-over-http");
  assert.equal(h.httpCalls.length, 1);
  const next = h.ask();
  await Promise.resolve();
  assert.equal(h.sent.length, 2, "the next request is asked on the socket again");
  h.answer({ outcome: "signed", grant });
  assert.equal((await next).attestation, "signed-over-socket");
});

test("a 5xx from HTTP after a socket 5xx is the caller's 5xx", async () => {
  const h = track(harness({ timeoutMs: 60_000 }));
  const pending = requestDaemonScopeAttestation({
    serverUrl: SERVER_URL,
    apiKey: API_KEY,
    scope: "daemon-trace-bundle:create",
    fetchImpl: async () => new Response(JSON.stringify({ error: "Scope attestation is not configured" }), { status: 503, headers: { "Content-Type": "application/json" } }),
  });
  await Promise.resolve();
  h.answer({ outcome: "error", status: 503, error: "Scope attestation is not configured" });
  const err = await pending.catch((e: unknown) => e);
  assert.deepEqual(classifyDirectUploadFailure(err), { stage: "attestation", httpStatus: 503, httpClass: "5xx" });
});

test("the server's flood guard says use_http (rate_limited): this request over HTTP at once, the next on the socket again", async () => {
  const h = track(harness({ timeoutMs: 60_000 }));
  const first = h.ask();
  await Promise.resolve();
  h.answer({ outcome: "use_http", reason: "rate_limited" });
  assert.equal((await first).attestation, "signed-over-http");
  const next = h.ask();
  await Promise.resolve();
  assert.equal(h.sent.length, 2);
  h.answer({ outcome: "signed", grant });
  assert.equal((await next).attestation, "signed-over-socket");
});

test("a malformed answer is no answer: the request goes over HTTP", async () => {
  const h = track(harness({ timeoutMs: 60_000 }));
  const signedWithoutGrant = h.ask();
  await Promise.resolve();
  h.socket.acceptResult({ type: "machine:scope_attestation:result", requestId: h.sent.at(-1)!.requestId, outcome: "signed" } as unknown as MachineScopeAttestationResultMessage);
  assert.equal((await signedWithoutGrant).attestation, "signed-over-http");
  const errorWithoutText = h.ask();
  await Promise.resolve();
  h.socket.acceptResult({ type: "machine:scope_attestation:result", requestId: h.sent.at(-1)!.requestId, outcome: "error", status: 400, error: 7 } as unknown as MachineScopeAttestationResultMessage);
  assert.equal((await errorWithoutText).attestation, "signed-over-http");
  assert.equal(h.httpCalls.length, 2);
});

test("a short caller timeout bounds the socket wait to half of it", async () => {
  const h = track(harness({ timeoutMs: 60_000 }));
  const startedAt = Date.now();
  assert.equal((await h.ask({ timeoutMs: 40 })).attestation, "signed-over-http");
  assert.ok(Date.now() - startedAt < 1_000, "the socket did not wait its own 60 s");
  assert.equal(h.sent.length, 1);
});
