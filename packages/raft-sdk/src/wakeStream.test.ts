import assert from "node:assert/strict";
import { createRaft, RaftWakeStreamError, type RaftWakeSignal } from "./index";
import { parseWakeHint, SseParser } from "./wakeStream";

const credential = "sk_agent_raft_test";
const serverUrl = "https://raft.example";

function hint(seq: number | null, extra: Record<string, unknown> = {}): string {
  const messageId = seq === null ? null : `m-${seq}`;
  const body = {
    event_id: `wake-hint:${messageId ?? "app-1"}`,
    seq,
    message_id: messageId,
    target: "#general",
    channel_id: "c-1",
    channel_name: "general",
    channel_type: "channel",
    wake_reason: "mention",
    ...extra,
  };
  return `event: wake-hint\nid: ${seq}\ndata: ${JSON.stringify(body)}\n\n`;
}

/** An SSE response whose body is the given chunks, then either ends or stays open until aborted. */
function sse(chunks: string[], opts: { stayOpen?: boolean; signal?: AbortSignal | null } = {}): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (!opts.stayOpen) controller.close();
      opts.signal?.addEventListener("abort", () => {
        try { controller.error(opts.signal?.reason ?? new Error("aborted")); } catch { /* closed */ }
      });
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

interface Call { url: URL; headers: Headers }

function fakeServer(responses: Array<(call: Call, signal: AbortSignal | null) => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const call = { url: new URL(String(input)), headers: new Headers(init?.headers) };
    calls.push(call);
    const next = responses.shift();
    if (!next) {
      // Nothing more scripted: hang until aborted.
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
      });
    }
    return next(call, init?.signal ?? null);
  };
  return { calls, fetch: fetchImpl };
}

async function take(iterable: AsyncIterable<RaftWakeSignal>, count: number): Promise<RaftWakeSignal[]> {
  const out: RaftWakeSignal[] = [];
  for await (const signal of iterable) {
    out.push(signal);
    if (out.length === count) break;
  }
  return out;
}

const fast = { reconnect: { minDelayMs: 1, maxDelayMs: 2 } };

test("SseParser joins chunks split anywhere, handles CRLF, comments, multi-line data and ids", () => {
  const parser = new SseParser();
  const text = ": connected\r\n\r\nevent: wake-hint\r\nid: 7\r\ndata: {\"a\":\r\ndata: 1}\r\n\r\n: ka\n\nevent: credential-revoked\ndata: {}\n\n";
  const events = [];
  for (const ch of text) events.push(...parser.push(ch));
  assert.deepEqual(events, [
    { event: "wake-hint", data: "{\"a\":\n1}", id: "7" },
    { event: "credential-revoked", data: "{}", id: null },
  ]);
});

test("parseWakeHint projects the Server's snake_case hint and skips malformed data", () => {
  assert.deepEqual(parseWakeHint(JSON.stringify({
    event_id: "wake-hint:m-1", seq: 12, message_id: "m-1", target: "#general:1a2b3c4d",
    channel_id: "c-1", channel_type: "thread", wake_reason: "thread", channel_name: "general",
  })), {
    target: "#general:1a2b3c4d", channelId: "c-1", channelType: "thread", messageId: "m-1", seq: 12, reason: "thread", eventId: "wake-hint:m-1",
  });
  assert.equal(parseWakeHint("not json"), null);
  assert.equal(parseWakeHint(JSON.stringify({ seq: 1 })), null, "no channel id");
  assert.equal(parseWakeHint(JSON.stringify({ channel_id: "c", seq: null, target: null }))?.seq, null);
});

test("wake.stream yields wake-ups with the agent's auth and SDK headers, and nothing is consumed", async () => {
  const server = fakeServer([(_, signal) => sse([": connected\n\n", hint(5), ": ka\n\n", hint(6)], { stayOpen: true, signal })]);
  const raft = createRaft({ serverUrl, credential, fetch: server.fetch });
  const got = await take(raft.wake.stream(), 2);
  assert.deepEqual(got.map(s => [s.seq, s.target, s.reason]), [[5, "#general", "mention"], [6, "#general", "mention"]]);
  assert.equal(server.calls.length, 1);
  const [call] = server.calls;
  assert.equal(call.url.pathname, "/internal/agent-api/wake-hints/stream");
  assert.equal(call.url.search, "", "no since: the Server replays what is pending");
  assert.equal(call.headers.get("authorization"), `Bearer ${credential}`);
  assert.equal(call.headers.get("accept"), "text/event-stream");
  assert.equal(call.headers.get("x-raft-client"), "sdk");
});

test("wake.stream reconnects after a dropped stream, resuming after the last seq it yielded", async () => {
  const reconnects: unknown[] = [];
  const server = fakeServer([
    () => sse([hint(5), hint(6)]),
    (call, signal) => {
      // The Server would filter by since; replay one old seq to prove the client dedupes too.
      assert.equal(call.url.searchParams.get("since"), "6");
      assert.equal(call.headers.get("last-event-id"), "6");
      return sse([hint(6), hint(7)], { stayOpen: true, signal });
    },
  ]);
  const raft = createRaft({ serverUrl, credential, fetch: server.fetch });
  const got = await take(raft.wake.stream({ ...fast, onReconnect: info => reconnects.push(info) }), 3);
  assert.deepEqual(got.map(s => s.seq), [5, 6, 7]);
  assert.equal(server.calls.length, 2);
  assert.deepEqual(reconnects, [{ attempt: 1, delayMs: 1, status: null, reason: "the Server closed the stream" }]);
});

test("wake.stream honours since, retries a draining Server and a 5xx, and yields each seq-less app event once", async () => {
  const statuses: Array<number | null> = [];
  const server = fakeServer([
    () => Response.json({ error: "This server is restarting; reconnect", code: "server_draining" }, { status: 503, headers: { "retry-after": "0" } }),
    () => Response.json({ error: "boom" }, { status: 502 }),
    (call, signal) => {
      assert.equal(call.url.searchParams.get("since"), "40");
      return sse([hint(null), hint(null), ": ka\n\n", hint(null), hint(41)], { stayOpen: true, signal });
    },
  ]);
  const raft = createRaft({ serverUrl, credential, fetch: server.fetch });
  const got = await take(raft.wake.stream({ ...fast, since: 40, onReconnect: info => statuses.push(info.status) }), 2);
  assert.deepEqual(got.map(s => [s.seq, s.eventId]), [[null, "wake-hint:app-1"], [41, "wake-hint:m-41"]]);
  assert.deepEqual(statuses, [503, 502]);
});

test("wake.stream reconnects when the socket goes silent past idleTimeoutMs", async () => {
  const reasons: string[] = [];
  const server = fakeServer([
    (_, signal) => sse([": connected\n\n"], { stayOpen: true, signal }),
    (_, signal) => sse([hint(9)], { stayOpen: true, signal }),
  ]);
  const raft = createRaft({ serverUrl, credential, fetch: server.fetch });
  const got = await take(raft.wake.stream({ ...fast, idleTimeoutMs: 20, onReconnect: info => reasons.push(info.reason) }), 1);
  assert.deepEqual(got.map(s => s.seq), [9]);
  assert.deepEqual(reasons, ["no data for 20 ms"]);
});

test("wake.stream ends with RaftWakeStreamError when the credential no longer holds", async () => {
  const revokedMid = fakeServer([() => sse([hint(1), "event: credential-revoked\ndata: {\"code\":\"credential_revoked\"}\n\n"])]);
  const seen: number[] = [];
  await assert.rejects(async () => {
    for await (const s of createRaft({ serverUrl, credential, fetch: revokedMid.fetch }).wake.stream(fast)) seen.push(s.seq!);
  }, (error: unknown) => error instanceof RaftWakeStreamError && error.code === "credential_revoked");
  assert.deepEqual(seen, [1]);

  const expiredMid = fakeServer([() => sse(["event: credential-expired\ndata: {\"code\":\"agent_credential_expired\"}\n\n"])]);
  await assert.rejects(take(createRaft({ serverUrl, credential, fetch: expiredMid.fetch }).wake.stream(fast), 1),
    (error: unknown) => error instanceof RaftWakeStreamError && error.code === "credential_expired");

  const expiredOnConnect = fakeServer([() => Response.json({ error: "This key expired.", code: "agent_credential_expired" }, { status: 401 })]);
  await assert.rejects(take(createRaft({ serverUrl, credential, fetch: expiredOnConnect.fetch }).wake.stream(fast), 1),
    (error: unknown) => error instanceof RaftWakeStreamError && error.code === "credential_expired" && error.status === 401 && error.message === "This key expired.");

  const missing = fakeServer([() => Response.json({ error: "Not found" }, { status: 404 })]);
  await assert.rejects(take(createRaft({ serverUrl, credential, fetch: missing.fetch }).wake.stream(fast), 1),
    (error: unknown) => error instanceof RaftWakeStreamError && error.code === "stream_unavailable");
});

test("aborting the signal ends the iterator quietly, also while it waits to reconnect", async () => {
  const live = new AbortController();
  const server = fakeServer([(_, signal) => sse([hint(1)], { stayOpen: true, signal })]);
  const got: RaftWakeSignal[] = [];
  const done = (async () => {
    for await (const s of createRaft({ serverUrl, credential, fetch: server.fetch }).wake.stream({ signal: live.signal })) {
      got.push(s);
      setTimeout(() => live.abort(), 5);
    }
  })();
  await done;
  assert.deepEqual(got.map(s => s.seq), [1]);

  const waiting = new AbortController();
  const failing = fakeServer([() => Response.json({ error: "boom" }, { status: 500 })]);
  const started = Date.now();
  setTimeout(() => waiting.abort(), 10);
  for await (const _ of createRaft({ serverUrl, credential, fetch: failing.fetch }).wake.stream({ signal: waiting.signal, reconnect: { minDelayMs: 60_000 } })) {
    assert.fail("no wake-up expected");
  }
  assert.ok(Date.now() - started < 5_000, "abort cuts the backoff sleep short");
});

test("wake.stream rejects a bad since before connecting", async () => {
  const server = fakeServer([]);
  const raft = createRaft({ serverUrl, credential, fetch: server.fetch });
  await assert.rejects(take(raft.wake.stream({ since: -1 }), 1), TypeError);
  await assert.rejects(take(raft.wake.stream({ since: 1.5 }), 1), TypeError);
  await assert.rejects(take(raft.wake.stream({ since: "latest" as unknown as number }), 1), TypeError);
  assert.equal(server.calls.length, 0);
});

test("a lower seq after a higher one in the same flush is still yielded; a replay of either is not", async () => {
  const server = fakeServer([
    () => sse([hint(50), hint(40)]),
    (call, signal) => {
      assert.equal(call.url.searchParams.get("since"), "50", "resume from the highest seq");
      return sse([hint(40), hint(50), hint(51)], { stayOpen: true, signal });
    },
  ]);
  const got = await take(createRaft({ serverUrl, credential, fetch: server.fetch }).wake.stream(fast), 3);
  assert.deepEqual(got.map(s => s.seq), [50, 40, 51]);
});

test("a Server URL with a path prefix keeps it", async () => {
  const server = fakeServer([(_, signal) => sse([hint(1)], { stayOpen: true, signal })]);
  await take(createRaft({ serverUrl: "https://host.example/raft/", credential, fetch: server.fetch }).wake.stream(), 1);
  assert.equal(server.calls[0].url.toString(), "https://host.example/raft/internal/agent-api/wake-hints/stream");
});

test("a caller slower than idleTimeoutMs over one wake-up does not cause a reconnect", async () => {
  const reconnects: unknown[] = [];
  const server = fakeServer([(_, signal) => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(hint(1)));
        // The second wake-up comes after the caller's slow turn, well inside the idle window from the yield's end.
        setTimeout(() => { try { controller.enqueue(encoder.encode(hint(2))); } catch { /* closed */ } }, 70);
        signal?.addEventListener("abort", () => { try { controller.error(new Error("aborted")); } catch { /* closed */ } });
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }]);
  const got: number[] = [];
  for await (const s of createRaft({ serverUrl, credential, fetch: server.fetch }).wake.stream({ ...fast, idleTimeoutMs: 50, onReconnect: info => reconnects.push(info) })) {
    got.push(s.seq!);
    if (got.length === 1) await new Promise(r => setTimeout(r, 60));
    if (got.length === 2) break;
  }
  assert.deepEqual(got, [1, 2]);
  assert.deepEqual(reconnects, []);
  assert.equal(server.calls.length, 1);
});

test("permanent refusals end the stream instead of retrying", async () => {
  for (const [status, code] of [[410, "invalid_request"], [422, "invalid_request"], [302, "stream_unavailable"]] as const) {
    const server = fakeServer([() => new Response(null, { status, headers: status === 302 ? { location: "https://elsewhere.example/" } : {} })]);
    await assert.rejects(take(createRaft({ serverUrl, credential, fetch: server.fetch }).wake.stream(fast), 1),
      (error: unknown) => error instanceof RaftWakeStreamError && error.code === code && error.status === status);
    assert.equal(server.calls.length, 1);
  }
});

test("SseParser dispatches nothing for a block with no data line", () => {
  const parser = new SseParser();
  assert.deepEqual(parser.push("event: credential-revoked\n\nevent: wake-hint\ndata: x\n\n"), [{ event: "wake-hint", data: "x", id: null }]);
});
