import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { MACHINE_WS_MAX_PAYLOAD_BYTES, type MachineToServerMessage } from "@botiverse/raft-shared";
import { DaemonConnection, oversizedOutboundFrameFallback } from "./connection";

class FakeWebSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  sent: string[] = [];

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = WebSocket.CLOSED;
  }

  terminate() {
    this.readyState = WebSocket.CLOSED;
  }
}

function makeReadyConnection(maxPayloadBytes = 2048) {
  let ws!: FakeWebSocket;
  const traces: Array<{ name: string; attrs?: Record<string, unknown> }> = [];
  const conn = new DaemonConnection({
    serverUrl: "http://127.0.0.1:3001",
    apiKey: "sk_computer_test",
    maxPayloadBytes,
    onMessage: () => {},
    onConnect: () => {},
    onDisconnect: () => {},
    onTraceEvent: (name, attrs) => traces.push({ name, attrs }),
    wsFactory: () => {
      ws = new FakeWebSocket();
      return ws;
    },
  });
  conn.connect();
  ws.emit("open");
  assert.equal(conn.send({ type: "ready", version: "1.68.0", runtimes: [] } as unknown as MachineToServerMessage), "sent");
  ws.sent.length = 0;
  traces.length = 0;
  return { conn, ws, traces };
}

test("MACHINE_WS_MAX_PAYLOAD_BYTES is shared at 32 MiB", () => {
  assert.equal(MACHINE_WS_MAX_PAYLOAD_BYTES, 32 * 1024 * 1024);
});

test("sends normal frames within maxPayloadBytes untouched", () => {
  const { conn, ws, traces } = makeReadyConnection(2048);
  const frame: MachineToServerMessage = {
    type: "agent:diagnostic:session_transcript_result",
    agentId: "agent-1",
    requestId: "req-ok",
    runtime: "claude",
    sessionId: "sess-1",
    reachable: true,
    path: "/tmp/sess.jsonl",
    transcript: "{\"ok\":true}\n",
    sizeBytes: 12,
    truncated: false,
    redacted: true,
    tier: "native",
  };
  assert.equal(conn.send(frame), "sent");
  assert.equal(ws.sent.length, 1);
  assert.deepEqual(JSON.parse(ws.sent[0]!), frame);
  assert.equal(traces.filter((t) => t.name === "daemon.connection.outbound_dropped").length, 0);
});

test("replaces oversized session_transcript_result with a bounded error result instead of sending oversized frame", () => {
  const { conn, ws, traces } = makeReadyConnection(2048);
  const oversized: MachineToServerMessage = {
    type: "agent:diagnostic:session_transcript_result",
    agentId: "agent-1",
    requestId: "req-big-transcript",
    runtime: "claude",
    sessionId: "sess-big",
    reachable: true,
    path: "/tmp/big.jsonl",
    transcript: `"${"\\\"".repeat(1200)}"`,
    sizeBytes: 2402,
    truncated: false,
    redacted: true,
    tier: "native",
  };
  assert.equal(conn.send(oversized), "sent");
  assert.equal(ws.sent.length, 1);
  assert.ok(Buffer.byteLength(ws.sent[0]!, "utf8") <= 2048);
  const sent = JSON.parse(ws.sent[0]!) as Record<string, unknown>;
  assert.equal(sent.type, "agent:diagnostic:session_transcript_result");
  assert.equal(sent.agentId, "agent-1");
  assert.equal(sent.requestId, "req-big-transcript");
  assert.equal(sent.reachable, false);
  assert.equal(sent.transcript, null);
  assert.equal(sent.path, null);
  assert.match(String(sent.error), /exceeds WebSocket max payload \(2048 bytes\)/);
  const dropTrace = traces.find((t) => t.name === "daemon.connection.outbound_dropped");
  assert.equal(dropTrace?.attrs?.reason, "payload_too_large");
  assert.equal(dropTrace?.attrs?.fallback_sent, true);
});

test("returns typed error results for oversized feedback_transcript_result, file_content, runtime_models:result, and skills:list_result", () => {
  const { conn, ws } = makeReadyConnection(2048);

  const cases: MachineToServerMessage[] = [
    {
      type: "agent:diagnostic:feedback_transcript_result",
      agentId: "agent-1",
      feedbackReportId: "fb-1",
      requestId: "req-fb",
      traceBundleId: "tb-1",
      reachable: true,
      transcriptWindow: { entries: [{ text: "x".repeat(3000) }] } as never,
    },
    {
      type: "agent:workspace:file_content",
      agentId: "agent-1",
      requestId: "req-file",
      content: "a".repeat(3000),
      binary: true,
      size: 3000,
      mimeType: "image/png",
      encoding: "base64",
    },
    {
      type: "machine:runtime_models:result",
      requestId: "req-models",
      models: [{ id: "m1", label: "x".repeat(3000) }] as never,
    },
    {
      type: "agent:skills:list_result",
      agentId: "agent-1",
      requestId: "req-skills",
      global: [{ name: "s", description: "x".repeat(3000) }] as never,
      workspace: [],
    },
  ];

  for (const frame of cases) {
    assert.equal(conn.send(frame), "sent", `expected error fallback sent for ${frame.type}`);
  }
  assert.equal(ws.sent.length, cases.length);
  for (const raw of ws.sent) {
    assert.ok(Buffer.byteLength(raw, "utf8") <= 2048);
  }

  const parsed = ws.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  assert.equal(parsed[0]!.reachable, false);
  assert.equal(parsed[0]!.traceBundleId, "tb-1");
  assert.match(String(parsed[0]!.error), /exceeds WebSocket max payload/);

  assert.equal(parsed[1]!.content, null);
  assert.equal(parsed[1]!.binary, false);
  assert.equal(parsed[1]!.size, 0);

  assert.deepEqual(parsed[2]!.outcome, { kind: "error", retryable: false });
  assert.match(String(parsed[2]!.error), /exceeds WebSocket max payload/);

  assert.deepEqual(parsed[3]!.global, []);
  assert.deepEqual(parsed[3]!.workspace, []);
  assert.deepEqual(parsed[3]!.unavailable, { reason: "payload_too_large" });
});

test("drops oversized non-request/response frames cleanly instead of sending them", () => {
  const { conn, ws, traces } = makeReadyConnection(2048);
  const bigCatalog: MachineToServerMessage = {
    type: "machine:runtime_models:catalog",
    runtime: "builtin",
    models: Array.from({ length: 100 }, (_, i) => ({ id: `model-${i}`, label: `Label ${"x".repeat(30)} ${i}` })),
  };
  assert.equal(conn.send(bigCatalog), "dropped");
  assert.equal(ws.sent.length, 0);
  const dropTrace = traces.find((t) => t.name === "daemon.connection.outbound_dropped");
  assert.equal(dropTrace?.attrs?.reason, "payload_too_large");
  assert.equal(dropTrace?.attrs?.fallback_sent, false);
});

test("enforces maxPayloadBytes before pre-ready hold and drops even an oversized fallback", () => {
  let ws!: FakeWebSocket;
  const conn = new DaemonConnection({
    serverUrl: "http://127.0.0.1:3001",
    apiKey: "sk_computer_test",
    maxPayloadBytes: 1024,
    onMessage: () => {},
    onConnect: () => {},
    onDisconnect: () => {},
    wsFactory: () => {
      ws = new FakeWebSocket();
      return ws;
    },
  });
  conn.connect();
  ws.emit("open");

  // Pre-ready oversized transcript result gets replaced by its bounded error result in the hold.
  const heldResult = conn.send({
    type: "agent:diagnostic:session_transcript_result",
    agentId: "agent-1",
    requestId: "req-pre-ready",
    runtime: "claude",
    sessionId: "sess-1",
    reachable: true,
    path: "/tmp/p.jsonl",
    transcript: "x".repeat(2000),
    sizeBytes: 2000,
    truncated: false,
    redacted: true,
    tier: "native",
  });
  assert.equal(heldResult, "held");
  assert.equal(conn.heldFrameCount, 1);

  // Even a request/response frame whose fallback itself exceeds maxPayloadBytes is dropped.
  const hugeSessionFallback = conn.send({
    type: "agent:diagnostic:session_transcript_result",
    agentId: "agent-1",
    requestId: "req-huge-id",
    runtime: "claude",
    sessionId: "s".repeat(1200),
    reachable: true,
    path: "/tmp/p.jsonl",
    transcript: "x".repeat(2000),
    sizeBytes: 2000,
    truncated: false,
    redacted: true,
    tier: "native",
  });
  assert.equal(hugeSessionFallback, "dropped");
  assert.equal(conn.heldFrameCount, 1);

  // Once ready is sent, only the bounded fallback is flushed.
  assert.equal(conn.send({ type: "ready", version: "1.68.0", runtimes: [] } as unknown as MachineToServerMessage), "sent");
  assert.equal(ws.sent.length, 2);
  const flushed = JSON.parse(ws.sent[1]!) as Record<string, unknown>;
  assert.equal(flushed.requestId, "req-pre-ready");
  assert.equal(flushed.reachable, false);
  assert.equal(flushed.transcript, null);
  assert.ok(Buffer.byteLength(ws.sent[1]!, "utf8") <= 1024);

  // Direct helper check for unknown/non-fallback type.
  assert.equal(oversizedOutboundFrameFallback({ type: "ping" }, 2000, 1024), null);
});
