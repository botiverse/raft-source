/**
 * Tests for DaemonConnection liveness watchdog behaviour.
 *
 * Uses a fake WebSocket factory so no real network is required.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { HttpsProxyAgent } from "https-proxy-agent";
import { classifyDaemonConnectionTraceEvent, DaemonConnection, MAX_RETRY_AFTER_MS, parseRetryAfterMs, PRE_READY_HOLD_MAX_BYTES, PRE_READY_HOLD_MAX_FRAMES } from "./connection";
import { DAEMON_PRE_READY_ALLOWED_FRAME_TYPES, PRE_READY_CARRIED_FRAME_TYPES } from "./preReadyFrames";
import type { Clock } from "./connection";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BasicTracer, MemoryTraceSink, RAFT_COMPUTER_VERSION_HANDSHAKE_HEADER } from "@botiverse/raft-shared";
import { createTraceClient, LocalRotatingTraceSink } from "@botiverse/raft-trace-client";
import type { MachineToServerMessage, ServerToMachineMessage, Tracer, TraceStatus } from "@botiverse/raft-shared";
import { FakeClock } from "./testing/drydock";
import { subscribeDaemonLogs } from "./logger";

type WebSocketOptions = import("ws").ClientOptions;

// ---------------------------------------------------------------------------
// Fake WebSocket
// ---------------------------------------------------------------------------
class FakeWebSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  terminated = false;
  closed = false;
  sent: string[] = [];

  send(data: string) {
    this.sent.push(data);
  }

  terminate() {
    if (this.terminated || this.closed) return;
    this.terminated = true;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1006, Buffer.from(""));
  }

  close(code = 1000, reason = "") {
    if (this.terminated || this.closed) return;
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code, Buffer.from(reason));
  }

  /** Simulate a message arriving from the server. */
  receiveMessage(msg: ServerToMachineMessage) {
    this.emit("message", Buffer.from(JSON.stringify(msg)));
  }

  /** Simulate a server-side close (no outstanding pong). */
  serverClose(code = 1000) {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code, Buffer.from(""));
  }
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeConnection(opts: {
  serverUrl?: string;
  onMessage?: (m: ServerToMachineMessage) => void;
  onConnect?: () => void;
  onDisconnect?: () => void;
  onTraceEvent?: (name: string, attrs?: Record<string, unknown>, status?: TraceStatus) => void;
  inboundWatchdogMs?: number;
  connectTimeoutMs?: number;
  minReconnectDelayMs?: number;
  proxyEnv?: NodeJS.ProcessEnv;
  clock?: Clock;
  autoOpen?: boolean;
  tracer?: Tracer;
  computerVersion?: string | null;
} = {}): {
  conn: DaemonConnection;
  getWs: () => FakeWebSocket;
  getAllWs: () => FakeWebSocket[];
  getWsOptions: () => WebSocketOptions | undefined;
  getWsUrl: () => string | undefined;
} {
  let currentWs: FakeWebSocket;
  const allWs: FakeWebSocket[] = [];
  let currentWsOptions: WebSocketOptions | undefined;
  let currentWsUrl: string | undefined;

  const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
    serverUrl: opts.serverUrl ?? "http://localhost:9999",
    apiKey: "sk_machine_test",
    computerVersion: opts.computerVersion,
    onMessage: opts.onMessage ?? (() => {}),
    onConnect: opts.onConnect ?? (() => {}),
    onDisconnect: opts.onDisconnect ?? (() => {}),
    onTraceEvent: opts.onTraceEvent,
    tracer: opts.tracer,
    inboundWatchdogMs: opts.inboundWatchdogMs ?? 50,
    connectTimeoutMs: opts.connectTimeoutMs,
    minReconnectDelayMs: opts.minReconnectDelayMs ?? 1000,
    proxyEnv: opts.proxyEnv,
    clock: opts.clock,
    wsFactory: (url: string, options) => {
      currentWsUrl = url;
      currentWsOptions = options;
      currentWs = new FakeWebSocket();
      allWs.push(currentWs);
      // Emit open asynchronously by default, as a real WebSocket would. Tests
      // that need deterministic timer control can emit it explicitly instead.
      if (opts.autoOpen !== false) setImmediate(() => currentWs.emit("open"));
      return currentWs as unknown as WebSocket;
    },
  });

  return {
    conn,
    getWs: () => currentWs,
    getAllWs: () => allWs,
    getWsOptions: () => currentWsOptions,
    getWsUrl: () => currentWsUrl,
  };
}

/** Send `ready` the way DaemonCore does; status/activity replay waits for it (RFC 069 §8). */
function sendReady(conn: DaemonConnection) {
  conn.send({ type: "ready", capabilities: [], runtimes: [], runningAgents: [] } as unknown as MachineToServerMessage);
}

/** Wait for the open event to have fired (i.e., the watchdog to have started). */
async function waitForOpen() {
  await new Promise((r) => setTimeout(r, 10));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("watchdog probes after inboundWatchdogMs and terminates only if the probe is unanswered", () => {
  const clock = new FakeClock();
  const disconnects: number[] = [];
  const { conn, getWs } = makeConnection({
    onDisconnect: () => disconnects.push(clock.now()),
    inboundWatchdogMs: 60,
    clock,
    autoOpen: false,
  });

  conn.connect();
  const ws = getWs();
  ws.emit("open");
  assert.equal(ws.terminated, false, "should not be terminated immediately after open");

  clock.advanceBy(59);
  assert.equal(ws.sent.length, 0, "watchdog should not probe before the inbound deadline");

  clock.advanceBy(1);
  assert.equal(ws.terminated, false, "first watchdog deadline should send a liveness probe, not reconnect");
  assert.deepEqual(JSON.parse(ws.sent.at(-1) ?? "{}"), { type: "ping" });
  assert.equal(disconnects.length, 0, "onDisconnect should not fire before the probe window elapses");

  clock.advanceBy(60);
  assert.equal(ws.terminated, true, "unanswered watchdog probe should call terminate()");
  assert.equal(disconnects.length >= 1, true, "onDisconnect should have been called");

  conn.disconnect();
});

test("daemon websocket auth uses Authorization header instead of query string", async () => {
  const { conn, getWsUrl, getWsOptions } = makeConnection({
    serverUrl: "https://api.slock.ai",
  });

  conn.connect();
  await waitForOpen();

  assert.equal(getWsUrl(), "wss://api.slock.ai/daemon/connect");
  assert.deepEqual(getWsOptions()?.headers, { Authorization: "Bearer sk_machine_test" });
  assert.equal(getWsUrl()?.includes("sk_machine_test"), false);

  conn.disconnect();
});

test("task #432: the upgrade request carries the Computer version header when the daemon runs under a Computer", async () => {
  const { conn, getWsOptions } = makeConnection({ computerVersion: " 1.54.0 " });

  conn.connect();
  await waitForOpen();

  assert.equal(RAFT_COMPUTER_VERSION_HANDSHAKE_HEADER, "Raft-Computer-Version");
  assert.deepEqual(getWsOptions()?.headers, {
    Authorization: "Bearer sk_machine_test",
    [RAFT_COMPUTER_VERSION_HANDSHAKE_HEADER]: "1.54.0",
  });

  conn.disconnect();
});

test("task #432: a standalone daemon (no or empty Computer version) sends no version header", async () => {
  for (const computerVersion of [undefined, null, "", "  "]) {
    const { conn, getWsOptions } = makeConnection({ computerVersion });

    conn.connect();
    await waitForOpen();

    assert.deepEqual(getWsOptions()?.headers, { Authorization: "Bearer sk_machine_test" });

    conn.disconnect();
  }
});

test("DaemonConnection bounds a hung websocket handshake and reconnects on the production default timeout", () => {
  const clock = new FakeClock();
  const traceEvents: Array<{ name: string; attrs?: Record<string, unknown>; status?: TraceStatus }> = [];
  const disconnects: number[] = [];
  const { conn, getWs, getAllWs } = makeConnection({
    clock,
    autoOpen: false,
    minReconnectDelayMs: 10,
    onDisconnect: () => disconnects.push(clock.now()),
    onTraceEvent: (name, attrs, status) => traceEvents.push({ name, attrs, status }),
  });

  conn.connect();
  const hungWs = getWs();
  hungWs.readyState = WebSocket.CONNECTING;

  clock.advanceBy(29_999);
  conn.connect();
  assert.equal(getAllWs().length, 1, "a hung CONNECTING socket still owns the reconnect slot before the deadline");
  assert.equal(hungWs.terminated, false, "the production default deadline should not fire early");

  clock.advanceBy(1);
  assert.equal(hungWs.terminated, true, "the timed-out CONNECTING socket must be terminated");
  assert.equal(hungWs.readyState, WebSocket.CLOSED, "the timed-out socket must leave CONNECTING");
  assert.deepEqual(disconnects, [30_000], "timeout-driven close should report one disconnect");
  assert.equal(getAllWs().length, 1, "the retry should wait for the configured reconnect delay");

  const timeoutTrace = traceEvents.find((event) => event.name === "daemon.connection.handshake_timeout");
  assert.equal(timeoutTrace?.status, "error");
  assert.equal(timeoutTrace?.attrs?.connect_timeout_ms, 30_000);
  assert.equal(timeoutTrace?.attrs?.ws_ready_state, WebSocket.CONNECTING);

  clock.advanceBy(10);
  assert.equal(getAllWs().length, 2, "the hung connect attempt must advance to attempt 2 after timeout plus backoff");

  conn.disconnect();
});

test("a timed-out CONNECTING socket whose terminate() throws still reconnects, once (#6248)", () => {
  const clock = new FakeClock();
  const traceEvents: string[] = [];
  const disconnects: number[] = [];
  const { conn, getWs, getAllWs } = makeConnection({
    clock,
    autoOpen: false,
    connectTimeoutMs: 30,
    minReconnectDelayMs: 10,
    onDisconnect: () => disconnects.push(clock.now()),
    onTraceEvent: (name) => traceEvents.push(name),
  });

  conn.connect();
  const hungWs = getWs();
  hungWs.readyState = WebSocket.CONNECTING;
  hungWs.terminate = () => {
    throw new Error("terminate failed");
  };

  clock.advanceBy(30);
  assert.equal(traceEvents.filter((name) => name === "daemon.connection.reconnect_scheduled").length, 1, "the failed terminate must schedule a reconnect");
  assert.deepEqual(disconnects, [30], "the failed terminate reports the disconnect the close handler would have");

  // A late 'close' from the dead socket must not schedule a second reconnect.
  hungWs.readyState = WebSocket.CLOSED;
  hungWs.emit("close", 1006, Buffer.from(""));
  assert.equal(traceEvents.filter((name) => name === "daemon.connection.reconnect_scheduled").length, 1, "a late close must not schedule again");
  assert.deepEqual(disconnects, [30], "a late close must not report a second disconnect");

  clock.advanceBy(10);
  assert.equal(getAllWs().length, 2, "the reconnect opens a new socket after the backoff");
  clock.advanceBy(1_000);
  assert.equal(getAllWs().length, 2, "exactly one replacement socket");

  conn.disconnect();
});

test("DaemonConnection connect timeout is cleared on open and disconnect", () => {
  const clock = new FakeClock();
  const { conn: openedConn, getWs: getOpenedWs, getAllWs: getOpenedSockets } = makeConnection({
    clock,
    autoOpen: false,
    inboundWatchdogMs: 1_000,
    connectTimeoutMs: 30,
    minReconnectDelayMs: 10,
  });

  openedConn.connect();
  const openingWs = getOpenedWs();
  openingWs.readyState = WebSocket.CONNECTING;
  clock.advanceBy(29);
  openingWs.readyState = WebSocket.OPEN;
  openingWs.emit("open");
  clock.advanceBy(100);
  assert.equal(openingWs.terminated, false, "opening before the deadline must clear the connect timeout");
  assert.equal(getOpenedSockets().length, 1, "a stale connect timer must not create a replacement after open");
  openedConn.disconnect();

  const stopClock = new FakeClock();
  const { conn: stoppedConn, getWs: getStoppedWs, getAllWs: getStoppedSockets } = makeConnection({
    clock: stopClock,
    autoOpen: false,
    inboundWatchdogMs: 1_000,
    connectTimeoutMs: 30,
    minReconnectDelayMs: 10,
  });

  stoppedConn.connect();
  const stoppedWs = getStoppedWs();
  stoppedWs.readyState = WebSocket.CONNECTING;
  stopClock.advanceBy(10);
  stoppedConn.disconnect();
  stopClock.advanceBy(100);
  assert.equal(stoppedWs.closed, true, "disconnect before the deadline should close the in-flight socket");
  assert.equal(stoppedWs.terminated, false, "disconnect should not be reclassified as a handshake timeout");
  assert.equal(getStoppedSockets().length, 1, "a cleared connect timeout must not restart after disconnect");
});

test("DaemonConnection emits diagnostic trace events for connect drops and reconnect", async () => {
  const traceEvents: Array<{ name: string; attrs?: Record<string, unknown>; status?: TraceStatus }> = [];
  const sink = new MemoryTraceSink();
  const { conn, getWs } = makeConnection({
    onTraceEvent: (name, attrs, status) => traceEvents.push({ name, attrs, status }),
    tracer: new BasicTracer({ sink }),
    inboundWatchdogMs: 60,
  });

  conn.send({ type: "pong" });
  conn.connect();
  await waitForOpen();
  getWs().serverClose(1006);

  assert.deepEqual(
    traceEvents.map((event) => event.name),
    [
      "daemon.connection.outbound_dropped",
      "daemon.connection.disconnected",
      "daemon.connection.reconnect_scheduled",
    ],
  );
  assert.equal(traceEvents[0].attrs?.outbound_message_kind, "pong");
  assert.equal(traceEvents[0].attrs?.reason, "not_replayable");
  const [connectSpan] = sink.getAllSpans().filter((span) => span.name === "daemon.connection.connect");
  assert.equal(connectSpan?.status, "ok");
  assert.equal(connectSpan?.attrs?.server_url_present, true);
  assert.equal(connectSpan?.attrs?.reconnect_attempt, 0);
  assert.equal(connectSpan?.attrs?.outcome, "connected");
  assert.equal(traceEvents[1].attrs?.close_code, 1006);
  assert.equal(traceEvents[1].attrs?.reconnecting, true);
  assert.equal(traceEvents[1].status, "cancelled");
  assert.equal(traceEvents[2].attrs?.reconnect_attempt, 1);
  const reconnectClassification = classifyDaemonConnectionTraceEvent(traceEvents[2].name, traceEvents[2].attrs);
  assert.equal(reconnectClassification?.eventClass, "control_plane_reconnect");
  assert.equal(reconnectClassification?.shouldAffectRuntimeState, false);

  conn.disconnect();
});

test("DaemonConnection records non-ping inbound messages with closed message kind", async () => {
  const sink = new MemoryTraceSink();
  const { conn, getWs } = makeConnection({
    tracer: new BasicTracer({ sink }),
    inboundWatchdogMs: 60,
  });

  conn.connect();
  await waitForOpen();
  getWs().receiveMessage({ type: "agent:start" } as unknown as ServerToMachineMessage);

  const inbound = sink.getAllSpans().find((span) => span.name === "daemon.connection.inbound");
  assert.equal(inbound?.status, "ok");
  assert.equal(inbound?.kind, "consumer");
  assert.equal(inbound?.attrs?.inbound_message_kind, "agent:start");
  assert.equal(Object.hasOwn(inbound?.attrs ?? {}, "message_type"), false);

  conn.disconnect();
});

test("the daemon fact id never reaches the local trace file through daemon.agent.activity.sent (task #423)", async () => {
  // Real LocalRotatingTraceSink + JSONL read-back: the fact id is scrubbed as
  // producer_fact_id by the sink, so the only way it can land is under another
  // allowed key. Before this fix it did, as correlation_id.
  const machineDir = await mkdtemp(path.join(os.tmpdir(), "slock-daemon-sent-correlation-"));
  try {
    const tracer = createTraceClient({
      source: "daemon",
      sinks: [new LocalRotatingTraceSink({ machineDir, maxFileBytes: 1024 * 1024, maxFiles: 4 })],
    });
    const { conn } = makeConnection({
      // Same wiring as DaemonCore.recordDaemonEvent.
      onTraceEvent: (name, attrs, status) => tracer.emitEvent(name, { surface: "daemon", attrs: { ...attrs, status } }),
      inboundWatchdogMs: 60,
    });
    const factId = "daemon_activity:agent-1:launch-1:7";
    conn.connect();
    await waitForOpen();
    sendReady(conn);
    conn.send({
      type: "agent:activity",
      agentId: "agent-1",
      activity: "working",
      detail: "",
      launchId: "launch-1",
      clientSeq: 7,
      producerFactId: factId,
    });
    conn.disconnect();

    const dir = path.join(machineDir, "traces");
    const raw = (await Promise.all((await readdir(dir)).map((file) => readFile(path.join(dir, file), "utf8")))).join("\n");
    const sent = raw.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { name?: string; attrs?: Record<string, unknown> })
      .filter((record) => record.name === "daemon.agent.activity.sent");
    assert.equal(sent.length, 1, "the sent span must reach the file (positive control)");
    assert.equal(sent[0]!.attrs?.correlation_id, "agent:agent-1:daemonActivity:launch-1:7");
    assert.equal(raw.includes(factId), false, "the fact id must not appear anywhere in the trace file");
  } finally {
    await rm(machineDir, { recursive: true, force: true });
  }
});

test("DaemonConnection traces agent:activity sent spans with emit-side join keys", async () => {
  const traceEvents: Array<{ name: string; attrs?: Record<string, unknown>; status?: TraceStatus }> = [];
  const { conn, getWs } = makeConnection({
    onTraceEvent: (name, attrs, status) => traceEvents.push({ name, attrs, status }),
    inboundWatchdogMs: 60,
  });

  const activity: MachineToServerMessage = {
    type: "agent:activity",
    agentId: "agent-1",
    activity: "working",
    detail: "Tool call",
    entries: [{ kind: "tool_start", toolName: "Bash", toolInput: "echo ok" }],
    launchId: "launch-1",
    clientSeq: 7,
    producerFactId: "daemon_activity:agent-1:launch-1:7",
  };

  conn.connect();
  await waitForOpen();
  sendReady(conn);
  conn.send(activity);

  const sent = traceEvents.find((event) => event.name === "daemon.agent.activity.sent");
  assert.ok(sent, "expected agent:activity.sent trace for open websocket send");
  assert.equal(sent.attrs?.agent_id, "agent-1");
  assert.equal(sent.attrs?.launch_id, "launch-1");
  assert.equal(sent.attrs?.launch_id_present, true);
  assert.equal(sent.attrs?.client_seq, 7);
  assert.equal(sent.attrs?.client_seq_present, true);
  // #422 item 3: neither the fact id nor a flag about it is emitted any more.
  // The wire message still carries it (see `activity` above), so this asserts
  // the emit site drops it rather than the fixture simply not supplying it.
  assert.ok(!("producer_fact_id" in (sent.attrs ?? {})), "the fact id is a banned join key (#460)");
  assert.ok(!("producerFactId" in (sent.attrs ?? {})), "…in either spelling");
  assert.ok(
    !("producer_fact_id_present" in (sent.attrs ?? {})),
    "and a flag for a scrubbed value would claim a field the record does not carry",
  );
  // The fact id is a banned join key (#460): correlation_id must never carry
  // it, whatever the wire message holds (task #423).
  assert.equal(sent.attrs?.correlation_id, "agent:agent-1:daemonActivity:launch-1:7");
  assert.equal(sent.attrs?.entry_kinds, "tool_start");
  assert.equal(sent.attrs?.send_path, "websocket_open");

  const raw = JSON.parse(getWs().sent.at(-1) ?? "{}") as MachineToServerMessage;
  assert.equal(raw.type, "agent:activity");
  if (raw.type === "agent:activity") {
    assert.equal(raw.producerFactId, "daemon_activity:agent-1:launch-1:7");
    assert.equal(raw.launchId, "launch-1");
    assert.equal(raw.clientSeq, 7);
  }

  conn.disconnect();
});

test("DaemonConnection logs Slock-Reason for rejected WebSocket handshakes", async () => {
  const logs: string[] = [];
  const traceEvents: Array<{ name: string; attrs?: Record<string, unknown>; status?: TraceStatus }> = [];
  const rejections: Array<{ statusCode: number; reason: string | null; code?: string | null }> = [];
  const unsubscribe = subscribeDaemonLogs((event) => logs.push(event.message));

  class RejectingWebSocket extends EventEmitter {
    readyState: number = WebSocket.CONNECTING;
    send() {}
    close() {
      this.terminate();
    }
    terminate() {
      if (this.readyState === WebSocket.CLOSED) return;
      this.readyState = WebSocket.CLOSED;
      this.emit("close", 1006, Buffer.from(""));
    }
  }

  try {
    const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
      serverUrl: "http://localhost:9999",
      apiKey: "sk_machine_secret_should_not_log",
      onMessage: () => {},
      onConnect: () => {},
      onDisconnect: () => {},
      onHandshakeRejected: (event) => rejections.push(event),
      onTraceEvent: (name, attrs, status) => traceEvents.push({ name, attrs, status }),
      minReconnectDelayMs: 60_000,
      wsFactory: () => {
        const ws = new RejectingWebSocket();
        setImmediate(() => {
          ws.emit("unexpected-response", {}, {
            statusCode: 401,
            headers: { "slock-reason": "computer_revoked" },
            resume() {},
          });
        });
        return ws as unknown as WebSocket;
      },
    });

    conn.connect();
    await new Promise((resolve) => setTimeout(resolve, 10));
    conn.disconnect();
  } finally {
    unsubscribe();
  }

  assert.ok(
    logs.some((message) => message.includes("WebSocket handshake rejected (status=401, slock_reason=computer_revoked)")),
    "expected local log to include the closed-set Slock-Reason",
  );
  assert.equal(logs.some((message) => message.includes("sk_machine_secret_should_not_log")), false);
  assert.deepEqual(rejections, [{ statusCode: 401, reason: "computer_revoked", code: null }]);
  assert.deepEqual(
    traceEvents.find((event) => event.name === "daemon.connection.handshake_rejected"),
    {
      name: "daemon.connection.handshake_rejected",
      attrs: {
        status_code: 401,
        slock_reason_present: true,
        slock_reason: "computer_revoked",
        slock_refusal_code: null,
        cf_pop: null,
      },
      status: "error",
    },
  );
  assert.ok(
    traceEvents.some((event) => event.name === "daemon.connection.reconnect_scheduled"),
    "non-migrated handshake rejections keep the existing reconnect behavior",
  );
  assert.equal(traceEvents.some((event) => event.name === "daemon.connection.reconnect_stopped"), false);
});

test("DaemonConnection passes Slock-Refusal-Code beside Slock-Reason (a deleted server), and logs and traces it", async () => {
  const logs: string[] = [];
  const traceEvents: Array<{ name: string; attrs?: Record<string, unknown>; status?: TraceStatus }> = [];
  const rejections: Array<{ statusCode: number; reason: string | null; code?: string | null }> = [];
  const unsubscribe = subscribeDaemonLogs((event) => logs.push(event.message));

  class RejectingWebSocket extends EventEmitter {
    readyState: number = WebSocket.CONNECTING;
    send() {}
    close() {
      this.terminate();
    }
    terminate() {
      if (this.readyState === WebSocket.CLOSED) return;
      this.readyState = WebSocket.CLOSED;
      this.emit("close", 1006, Buffer.from(""));
    }
  }

  try {
    const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
      serverUrl: "http://localhost:9999",
      apiKey: "sk_machine_secret_should_not_log",
      onMessage: () => {},
      onConnect: () => {},
      onDisconnect: () => {},
      onHandshakeRejected: (event) => rejections.push(event),
      onTraceEvent: (name, attrs, status) => traceEvents.push({ name, attrs, status }),
      minReconnectDelayMs: 60_000,
      wsFactory: () => {
        const ws = new RejectingWebSocket();
        setImmediate(() => {
          ws.emit("unexpected-response", {}, {
            statusCode: 401,
            headers: { "slock-reason": "server_not_found", "slock-refusal-code": "server_deleted" },
            resume() {},
          });
        });
        return ws as unknown as WebSocket;
      },
    });

    conn.connect();
    await new Promise((resolve) => setTimeout(resolve, 10));
    conn.disconnect();
  } finally {
    unsubscribe();
  }

  assert.ok(
    logs.some((message) => message.includes("WebSocket handshake rejected (status=401, slock_reason=server_not_found, slock_refusal_code=server_deleted)")),
    "expected local log to include the closed-set Slock-Reason",
  );
  assert.equal(logs.some((message) => message.includes("sk_machine_secret_should_not_log")), false);
  assert.deepEqual(rejections, [{ statusCode: 401, reason: "server_not_found", code: "server_deleted" }]);
  assert.deepEqual(
    traceEvents.find((event) => event.name === "daemon.connection.handshake_rejected"),
    {
      name: "daemon.connection.handshake_rejected",
      attrs: {
        status_code: 401,
        slock_reason_present: true,
        slock_reason: "server_not_found",
        slock_refusal_code: "server_deleted",
        cf_pop: null,
      },
      status: "error",
    },
  );
  assert.ok(
    traceEvents.some((event) => event.name === "daemon.connection.reconnect_scheduled"),
    "non-migrated handshake rejections keep the existing reconnect behavior",
  );
  assert.equal(traceEvents.some((event) => event.name === "daemon.connection.reconnect_stopped"), false);
});

// ---------------------------------------------------------------------------
// #proj-raft-computer:#162: the reconnect respects the Server's admission
// signals (4005 ready refusal, 1013 Try Again Later, Retry-After on a refused
// /daemon/connect). Fake clock: every delay is exact and nothing sleeps.
// ---------------------------------------------------------------------------
class ScriptedSocket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING;
  send() {}
  close() { this.terminate(); }
  terminate() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1006, Buffer.from(""));
  }
}

function admissionHarness(opts: { realJitter?: boolean } = {}) {
  const clock = new FakeClock();
  const sockets: ScriptedSocket[] = [];
  const scheduled: Array<Record<string, unknown>> = [];
  const traced: string[] = [];
  const conn = new DaemonConnection({
    ...(opts.realJitter ? {} : { reconnectDelayFor: (backoffMs: number) => backoffMs }),
    serverUrl: "http://localhost:9999",
    apiKey: "sk_machine_admission_162",
    onMessage: () => {},
    onConnect: () => {},
    onDisconnect: () => {},
    onTraceEvent: (name, attrs) => {
      traced.push(name);
      if (name === "daemon.connection.reconnect_scheduled") scheduled.push(attrs ?? {});
    },
    minReconnectDelayMs: 1000,
    clock,
    wsFactory: () => {
      const ws = new ScriptedSocket();
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });
  const current = () => sockets[sockets.length - 1]!;
  const last = () => scheduled[scheduled.length - 1]!;
  return {
    clock,
    conn,
    sockets,
    scheduled,
    traced,
    last,
    /** An attempt that gets no HTTP answer (a network error before the upgrade). */
    failWithoutAnswer() {
      const ws = current();
      ws.emit("error", new Error("connect ECONNREFUSED"));
      ws.readyState = WebSocket.CLOSED;
      ws.emit("close", 1006, Buffer.from(""));
    },
    refuse(statusCode: number, headers: Record<string, string>) {
      current().emit("unexpected-response", {}, { statusCode, headers, resume() {} });
    },
    openThenClose(code: number, reason = "") {
      const ws = current();
      ws.readyState = WebSocket.OPEN;
      ws.emit("open");
      ws.readyState = WebSocket.CLOSED;
      ws.emit("close", code, Buffer.from(reason));
    },
    /** The next attempt starts exactly at the scheduled delay, not a millisecond earlier. */
    reconnectAtScheduledDelay() {
      const before = sockets.length;
      const delay = Number(last().delay_ms);
      if (delay > 0) {
        clock.advanceBy(delay - 1);
        assert.equal(sockets.length, before, `no attempt before ${delay}ms`);
      }
      clock.advanceBy(1);
      assert.equal(sockets.length, before + 1, `an attempt at ${delay}ms`);
    },
  };
}

test("parseRetryAfterMs reads delta-seconds and HTTP-dates, caps at 10 minutes and ignores invalid values", () => {
  const now = Date.parse("Mon, 07 Dec 2026 12:00:00 GMT");
  assert.equal(parseRetryAfterMs("5", now), 5_000);
  assert.equal(parseRetryAfterMs(" 0 ", now), 0);
  assert.equal(parseRetryAfterMs(["30", "60"], now), 30_000);
  assert.equal(parseRetryAfterMs("Mon, 07 Dec 2026 12:02:00 GMT", now), 120_000);
  assert.equal(parseRetryAfterMs("Mon, 07 Dec 2026 11:59:00 GMT", now), 0, "a date already past waits nothing extra");
  assert.equal(parseRetryAfterMs("86400", now), MAX_RETRY_AFTER_MS);
  assert.equal(parseRetryAfterMs("Tue, 08 Dec 2026 12:00:00 GMT", now), MAX_RETRY_AFTER_MS);
  assert.equal(parseRetryAfterMs("Monday, 07-Dec-26 12:01:00 GMT", now), 60_000, "obsolete RFC 850 form");
  assert.equal(parseRetryAfterMs("Mon Dec  7 12:00:30 2026", now), 30_000, "obsolete asctime form");
  for (const invalid of [undefined, "", "  ", "-5", "1.5", "+5", "1e3", "soon", "Mon, 99 Foo 2026", "foo 2030", "Retry 5", "Z 12", "2026-12-07T12:05:00Z"]) {
    assert.equal(parseRetryAfterMs(invalid, now), null, `invalid: ${JSON.stringify(invalid)}`);
  }
});

test("#162: after a 4005 ready refusal the backoff keeps growing instead of resetting on open", () => {
  const h = admissionHarness();
  h.conn.connect();
  const backoffs: number[] = [];
  for (let i = 0; i < 7; i += 1) {
    h.openThenClose(4005, "daemon_instance_id_invalid");
    backoffs.push(Number(h.last().backoff_ms));
    assert.equal(h.last().reason, "ready_refused");
    assert.equal(h.last().close_code, 4005);
    h.reconnectAtScheduledDelay();
  }
  assert.deepEqual(backoffs, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  // The Server then answers the handshake with 409 computer_version_unsupported (no Retry-After) for a minute: still growing.
  h.refuse(409, { "slock-reason": "computer_version_unsupported" });
  assert.equal(h.last().reason, "handshake_refused");
  assert.equal(h.last().backoff_ms, 30000);
  assert.equal(h.last().retry_after_ms, null);
  h.conn.disconnect();
});

test("#162: an accepted connection that drops resets the backoff, as an open used to", () => {
  const h = admissionHarness();
  h.conn.connect();
  for (let i = 0; i < 3; i += 1) {
    h.openThenClose(4005, "computer_version_unsupported");
    h.reconnectAtScheduledDelay();
  }
  assert.equal(h.last().backoff_ms, 4000);
  h.openThenClose(1006);
  assert.equal(h.last().reason, "disconnected");
  assert.equal(h.last().backoff_ms, 1000, "reset to the minimum");
  assert.equal(h.last().delay_ms, 1000);
  h.reconnectAtScheduledDelay();
  h.conn.disconnect();
});

test("#162: 1001 server_draining keeps the 0-5 s jitter of the drain spread", () => {
  const random = Math.random;
  try {
    for (const r of [0, 0.5, 0.9999]) {
      Math.random = () => r;
      const h = admissionHarness({ realJitter: true });
      h.conn.connect();
      // Grow the backoff first; the drain close still resets it.
      h.refuse(503, { "slock-reason": "server_draining" });
      h.reconnectAtScheduledDelay();
      h.refuse(503, { "slock-reason": "server_draining" });
      h.reconnectAtScheduledDelay();
      h.refuse(503, { "slock-reason": "server_draining" });
      h.reconnectAtScheduledDelay();
      h.openThenClose(1001, "server_draining");
      assert.equal(h.last().reason, "server_draining");
      assert.equal(h.last().backoff_ms, 1000);
      assert.equal(h.last().floor_ms, 0);
      assert.equal(h.last().delay_ms, Math.floor(r * 5000));
      h.reconnectAtScheduledDelay();
      h.conn.disconnect();
    }
  } finally {
    Math.random = random;
  }
});

test("#162: a 1013 close (no admission slot) backs off with jitter on top of 5 s instead of reconnecting at once", () => {
  const random = Math.random;
  try {
    Math.random = () => 0;
    const h = admissionHarness({ realJitter: true });
    h.conn.connect();
    h.openThenClose(1013, "admission_wait_timeout");
    assert.equal(h.last().reason, "try_again_later");
    assert.equal(h.last().delay_ms, 5000, "even the luckiest jitter waits 5 s");
    h.reconnectAtScheduledDelay();
    h.conn.disconnect();
  } finally {
    Math.random = random;
  }

  const h = admissionHarness();
  h.conn.connect();
  const delays: number[] = [];
  for (const reason of ["admission_wait_timeout", "admission_queue_full", "admission_wait_timeout", "admission_queue_full"]) {
    h.openThenClose(1013, reason);
    assert.equal(h.last().reason, "try_again_later");
    assert.equal(h.last().floor_ms, 5000);
    delays.push(Number(h.last().delay_ms));
    h.reconnectAtScheduledDelay();
  }
  assert.deepEqual(delays, [6000, 7000, 9000, 13000], "5 s plus a backoff that keeps growing");
  h.conn.disconnect();
});

test("#162: a 503 server_busy Retry-After (seconds) is waited before the jittered backoff", () => {
  const h = admissionHarness();
  h.conn.connect();
  h.refuse(503, { "slock-reason": "server_busy", "retry-after": "5" });
  assert.equal(h.last().reason, "handshake_refused");
  assert.equal(h.last().status_code, 503);
  assert.equal(h.last().retry_after_ms, 5000);
  assert.equal(h.last().delay_ms, 6000);
  h.reconnectAtScheduledDelay();
  h.refuse(503, { "slock-reason": "server_busy", "retry-after": "5" });
  assert.equal(h.last().delay_ms, 7000, "the backoff under it keeps growing");
  h.reconnectAtScheduledDelay();
  // A draining task's 503 carries no Retry-After: the plain growing backoff, as before.
  h.refuse(503, { "slock-reason": "server_draining" });
  assert.equal(h.last().retry_after_ms, null);
  assert.equal(h.last().delay_ms, 4000);
  h.conn.disconnect();
});

test("#162: an attempt that fails before opening keeps today's growing backoff and leaks no earlier refusal", () => {
  const h = admissionHarness();
  h.conn.connect();
  h.refuse(503, { "slock-reason": "server_busy", "retry-after": "5" });
  assert.equal(h.last().delay_ms, 6000);
  h.reconnectAtScheduledDelay();
  // Network error: close 1006 without an open or a refusal.
  h.sockets[h.sockets.length - 1]!.terminate();
  assert.equal(h.last().reason, "connect_failed");
  assert.equal(h.last().retry_after_ms, null, "the previous attempt's Retry-After is not reused");
  assert.equal(h.last().delay_ms, 2000);
  h.reconnectAtScheduledDelay();
  // Connect timeout (30 s): terminated, still a plain growing backoff.
  h.clock.advanceBy(30_000);
  assert.equal(h.last().reason, "connect_failed");
  assert.equal(h.last().delay_ms, 4000);
  h.conn.disconnect();
});

test("#162: the duplicate-machine 5-minute delay still wins and is traced as the override", () => {
  const h = admissionHarness();
  h.conn.connect();
  h.openThenClose(4003, "duplicate_machine_connection");
  assert.equal(h.last().override_ms, DaemonConnection.DUPLICATE_RECONNECT_DELAY_MS);
  assert.equal(h.last().delay_ms, DaemonConnection.DUPLICATE_RECONNECT_DELAY_MS);
  h.reconnectAtScheduledDelay();
  h.conn.disconnect();
});

const LONG_MIN = DaemonConnection.PERSISTENT_REFUSAL_RECONNECT_DELAY_MS * 0.9;
const LONG_MAX = DaemonConnection.PERSISTENT_REFUSAL_RECONNECT_DELAY_MS * 1.1;
const isLong = (value: unknown) => Number(value) >= LONG_MIN && Number(value) <= LONG_MAX;

function refuseFor(h: ReturnType<typeof admissionHarness>, ms: number, reason: string) {
  const started = h.clock.now();
  while (h.clock.now() - started < ms) {
    h.refuse(401, { "slock-reason": reason });
    assert.equal(h.last().override_ms, null, `${reason}: normal backoff while unconfirmed`);
    assert.ok(Number(h.last().delay_ms) <= 30_000);
    h.reconnectAtScheduledDelay();
  }
}

test("#431: a persistent 401 refusal switches to the ~30-minute delay once it has lasted 30 minutes, logs and traces once, and never stops", () => {
  for (const reason of ["server_not_found", "machine_key_invalid"]) {
    const h = admissionHarness();
    h.conn.connect();
    refuseFor(h, DaemonConnection.PERSISTENT_REFUSAL_CONFIRM_MS, reason);
    assert.equal(h.traced.filter((name) => name === "daemon.connection.persistent_refusal").length, 0);
    for (let i = 0; i < 3; i += 1) {
      h.refuse(401, { "slock-reason": reason });
      assert.ok(isLong(h.last().override_ms), `${reason}: long delay (${String(h.last().override_ms)})`);
      assert.equal(h.last().delay_ms, h.last().override_ms);
      h.reconnectAtScheduledDelay();
    }
    assert.equal(h.traced.filter((name) => name === "daemon.connection.persistent_refusal").length, 1, `${reason}: traced once`);
    h.conn.disconnect();
  }
});

test("#431: an open, a different answer, or a 409 starts the persistent-refusal clock over; an attempt with no answer does not", () => {
  const h = admissionHarness();
  h.conn.connect();
  const almost = DaemonConnection.PERSISTENT_REFUSAL_CONFIRM_MS - 60_000;
  refuseFor(h, almost, "server_not_found");
  h.refuse(401, { "slock-reason": "machine_key_invalid" });
  assert.equal(h.last().override_ms, null, "another reason: a new clock");
  h.reconnectAtScheduledDelay();
  refuseFor(h, almost, "machine_key_invalid");
  h.refuse(503, { "retry-after": "1" });
  h.reconnectAtScheduledDelay();
  h.refuse(401, { "slock-reason": "machine_key_invalid" });
  assert.equal(h.last().override_ms, null, "another answer in between: a new clock");
  h.reconnectAtScheduledDelay();
  refuseFor(h, almost, "machine_key_invalid");
  h.openThenClose(1006);
  h.reconnectAtScheduledDelay();
  h.refuse(401, { "slock-reason": "machine_key_invalid" });
  assert.equal(h.last().override_ms, null, "an open in between: a new clock");
  h.reconnectAtScheduledDelay();
  refuseFor(h, almost, "machine_key_invalid");
  h.failWithoutAnswer();
  h.reconnectAtScheduledDelay();
  h.clock.advanceBy(60_000);
  h.refuse(401, { "slock-reason": "machine_key_invalid" });
  assert.ok(isLong(h.last().override_ms), "no answer in between: the clock kept running");
  h.reconnectAtScheduledDelay();
  h.refuse(409, { "slock-reason": "duplicate_machine_connection_held" });
  h.reconnectAtScheduledDelay();
  h.refuse(401, { "slock-reason": "machine_key_invalid" });
  assert.equal(h.last().override_ms, null, "a 409 in between: a new clock");
  h.conn.disconnect();
});

test("#431: other 401 reasons keep the normal backoff however long they last", () => {
  const h = admissionHarness();
  h.conn.connect();
  refuseFor(h, 2 * DaemonConnection.PERSISTENT_REFUSAL_CONFIRM_MS, "computer_revoked");
  h.conn.disconnect();
});

test("#162: a 409 Retry-After HTTP-date is waited; 429 too; caps and invalid values", () => {
  const h = admissionHarness();
  h.clock.advanceBy(Date.parse("Mon, 07 Dec 2026 12:00:00 GMT"));
  h.conn.connect();
  h.refuse(409, { "slock-reason": "computer_version_unsupported", "retry-after": "Mon, 07 Dec 2026 12:02:00 GMT" });
  assert.equal(h.last().retry_after_ms, 120_000);
  assert.equal(h.last().delay_ms, 121_000);
  h.reconnectAtScheduledDelay();
  h.refuse(429, { "slock-reason": "connect_rate_limited", "retry-after": "30" });
  assert.equal(h.last().delay_ms, 32_000);
  h.reconnectAtScheduledDelay();
  h.refuse(503, { "slock-reason": "server_busy", "retry-after": "86400" });
  assert.equal(h.last().retry_after_ms, MAX_RETRY_AFTER_MS);
  assert.equal(h.last().delay_ms, MAX_RETRY_AFTER_MS + 4000);
  h.reconnectAtScheduledDelay();
  h.refuse(503, { "slock-reason": "server_busy", "retry-after": "soon" });
  assert.equal(h.last().retry_after_ms, null);
  assert.equal(h.last().delay_ms, 8000, "an invalid Retry-After is ignored, never faster than the backoff");
  h.reconnectAtScheduledDelay();
  // Only the admission/rate statuses carry a hint the daemon honours.
  h.refuse(500, { "retry-after": "60" });
  assert.equal(h.last().retry_after_ms, null);
  assert.equal(h.last().delay_ms, 16000);
  h.conn.disconnect();
});

test("DaemonConnection stops retrying a migrated legacy key and prints setup recovery guidance", async () => {
  const logs: string[] = [];
  const traceEvents: Array<{ name: string; attrs?: Record<string, unknown>; status?: TraceStatus }> = [];
  const clock = new FakeClock();
  const sockets: RejectingMigratedKeyWebSocket[] = [];
  const unsubscribe = subscribeDaemonLogs((event) => logs.push(event.message));

  class RejectingMigratedKeyWebSocket extends EventEmitter {
    readyState: number = WebSocket.CONNECTING;
    send() {}
    close() {
      this.terminate();
    }
    terminate() {
      if (this.readyState === WebSocket.CLOSED) return;
      this.readyState = WebSocket.CLOSED;
      this.emit("close", 1006, Buffer.from(""));
    }
  }

  const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
    serverUrl: "http://localhost:9999",
    apiKey: "sk_machine_migrated",
    onMessage: () => {},
    onConnect: () => {},
    onDisconnect: () => {},
    onTraceEvent: (name, attrs, status) => traceEvents.push({ name, attrs, status }),
    minReconnectDelayMs: 1000,
    clock,
    wsFactory: () => {
      const ws = new RejectingMigratedKeyWebSocket();
      sockets.push(ws);
      setImmediate(() => {
        ws.emit("unexpected-response", {}, {
          statusCode: 401,
          headers: { "slock-reason": "legacy_machine_key_migrated" },
          resume() {},
        });
      });
      return ws as unknown as WebSocket;
    },
  });

  try {
    conn.connect();
    await new Promise<void>((resolve) => setImmediate(resolve));
    clock.advanceBy(120_000);

    assert.equal(sockets.length, 1, "a migrated key must not open another websocket after the terminal rejection");
    assert.ok(
      logs.some((message) => message.includes("Reconnects are stopped because this key cannot authenticate again")),
      "expected terminal retry guidance",
    );
    assert.ok(
      logs.some((message) => message.includes("raft-computer: command not found? Install or re-run setup")),
      "expected a recovery path that does not assume raft-computer is installed",
    );
    assert.deepEqual(
      traceEvents.find((event) => event.name === "daemon.connection.reconnect_stopped"),
      {
        name: "daemon.connection.reconnect_stopped",
        attrs: {
          status_code: 401,
          slock_reason: "legacy_machine_key_migrated",
          terminal: true,
        },
        status: "error",
      },
    );
  } finally {
    conn.disconnect();
    unsubscribe();
  }
});

test("DaemonConnection passes proxy-backed options into the websocket factory", async () => {
  const { conn, getWsOptions } = makeConnection({
    proxyEnv: {
      HTTP_PROXY: "http://proxy.internal:8080",
    },
  });

  conn.connect();
  await waitForOpen();

  const options = getWsOptions();
  assert.ok(options);
  assert.ok(options.agent instanceof HttpsProxyAgent);

  conn.disconnect();
});

test("DaemonConnection bypasses proxy when NO_PROXY matches the websocket target", async () => {
  const { conn, getWsOptions } = makeConnection({
    serverUrl: "http://localhost:9999",
    proxyEnv: {
      HTTP_PROXY: "http://proxy.internal:8080",
      NO_PROXY: "localhost",
    },
  });

  conn.connect();
  await waitForOpen();

  const options = getWsOptions();
  assert.ok(options);
  assert.equal(options.agent, undefined);
  assert.deepEqual(options.headers, { Authorization: "Bearer sk_machine_test" });

  conn.disconnect();
});

test("watchdog reconnect path is deterministic with FakeClock", async () => {
  const clock = new FakeClock();
  const sockets: FakeWebSocket[] = [];
  let connectCount = 0;
  let disconnectCount = 0;

  const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
    serverUrl: "http://localhost:9999",
    apiKey: "sk_machine_test",
    onMessage: () => {},
    onConnect: () => { connectCount++; },
    onDisconnect: () => { disconnectCount++; },
    inboundWatchdogMs: 70_000,
    minReconnectDelayMs: 1_000,
    clock,
    wsFactory: () => {
      const ws = new FakeWebSocket();
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });

  conn.connect();
  assert.equal(sockets.length, 1, "initial connect should create one socket");
  sockets[0].emit("open");
  assert.equal(connectCount, 1, "initial open should fire onConnect");

  clock.advanceBy(69_999);
  assert.equal(sockets[0].terminated, false, "watchdog should not fire before threshold");
  assert.equal(disconnectCount, 0, "disconnect should not fire before threshold");

  clock.advanceBy(1);
  assert.equal(sockets[0].terminated, false, "watchdog should probe the stale socket first");
  assert.deepEqual(JSON.parse(sockets[0].sent.at(-1) ?? "{}"), { type: "ping" });
  assert.equal(disconnectCount, 0, "probe should not flow into disconnect handling");

  clock.advanceBy(70_000);
  assert.equal(sockets[0].terminated, true, "watchdog should terminate the stale socket after unanswered probe");
  assert.equal(disconnectCount, 1, "terminate should flow into disconnect handling");

  clock.advanceBy(999);
  assert.equal(sockets.length, 1, "reconnect should not happen before backoff elapses");

  clock.advanceBy(1);
  assert.equal(sockets.length, 2, "reconnect should create a new socket after backoff");
  sockets[1].emit("open");
  assert.equal(connectCount, 2, "reconnected socket should fire onConnect again");

  conn.disconnect();
});

test("watchdog timeout traces last inbound message kind and age", async () => {
  const clock = new FakeClock();
  const sockets: FakeWebSocket[] = [];
  const traceEvents: Array<{ name: string; attrs?: Record<string, unknown>; status?: TraceStatus }> = [];

  const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
    serverUrl: "http://localhost:9999",
    apiKey: "sk_machine_test",
    onMessage: () => {},
    onConnect: () => {},
    onDisconnect: () => {},
    onTraceEvent: (name, attrs, status) => traceEvents.push({ name, attrs, status }),
    inboundWatchdogMs: 70_000,
    minReconnectDelayMs: 1_000,
    clock,
    wsFactory: () => {
      const ws = new FakeWebSocket();
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });

  conn.connect();
  sockets[0].emit("open");
  clock.advanceBy(40_000);
  sockets[0].receiveMessage({ type: "ping" });
  clock.advanceBy(69_999);
  assert.equal(sockets[0].terminated, false, "ping should reset watchdog window");

  clock.advanceBy(1);
  assert.equal(sockets[0].terminated, false, "first stale-inbound deadline should send a liveness probe");
  assert.deepEqual(JSON.parse(sockets[0].sent.at(-1) ?? "{}"), { type: "ping" });

  clock.advanceBy(70_000);

  const inbound = traceEvents.find((event) => event.name === "daemon.connection.inbound_received");
  assert.equal(inbound, undefined, "normal ping messages should not emit per-message inbound spans");
  const probe = traceEvents.find((event) => event.name === "daemon.connection.inbound_probe_sent");
  assert.equal(probe?.attrs?.last_inbound_message_kind, "ping");
  assert.equal(probe?.attrs?.last_inbound_age_ms_bucket, "60s-120s");
  const timeout = traceEvents.find((event) => event.name === "daemon.connection.watchdog_timeout");
  assert.equal(timeout?.status, "error");
  assert.equal(timeout?.attrs?.probe_in_flight, true);
  assert.equal(timeout?.attrs?.last_inbound_message_kind, "ping");
  assert.equal(timeout?.attrs?.last_inbound_age_ms_bucket, "120s+");
  assert.equal(timeout?.attrs?.ws_ready_state, WebSocket.OPEN);
  const disconnect = traceEvents.find((event) => event.name === "daemon.connection.disconnected");
  assert.equal(disconnect?.attrs?.close_code, 1006);
  assert.equal(disconnect?.attrs?.last_inbound_message_kind, "ping");
  assert.equal(disconnect?.attrs?.last_inbound_age_ms_bucket, "120s+");

  conn.disconnect();
});

test("connect and disconnect traces carry the CloudFront PoP of that connection, null without the header", async () => {
  const clock = new FakeClock();
  const traceEvents: Array<{ name: string; attrs?: Record<string, unknown>; status?: TraceStatus }> = [];
  const logs: string[] = [];
  const unsubscribe = subscribeDaemonLogs((event) => logs.push(event.message));
  const sink = new MemoryTraceSink();
  const { conn, getAllWs } = makeConnection({
    onTraceEvent: (name, attrs, status) => traceEvents.push({ name, attrs, status }),
    tracer: new BasicTracer({ sink }),
    inboundWatchdogMs: 70_000,
    clock,
    autoOpen: false,
  });
  const upgrade = (ws: FakeWebSocket, headers: Record<string, string>) => ws.emit("upgrade", { headers });

  try {
    conn.connect();
    upgrade(getAllWs()[0], { "x-amz-cf-pop": "NRT57-P7" });
    getAllWs()[0].emit("open");
    assert.equal(conn.cfPop, "NRT57-P7");
    clock.advanceBy(140_000);

    const probe = traceEvents.find((event) => event.name === "daemon.connection.inbound_probe_sent");
    assert.equal(probe?.attrs?.cf_pop, "NRT57-P7");
    const timeout = traceEvents.find((event) => event.name === "daemon.connection.watchdog_timeout");
    assert.equal(timeout?.attrs?.cf_pop, "NRT57-P7");
    const disconnect = traceEvents.find((event) => event.name === "daemon.connection.disconnected");
    assert.equal(disconnect?.attrs?.close_code, 1006);
    assert.equal(disconnect?.attrs?.last_inbound_age_ms_bucket, "120s+");
    assert.equal(disconnect?.attrs?.cf_pop, "NRT57-P7");
    assert.ok(logs.some((line) => line.includes("Connected to server, cf_pop=NRT57-P7")));
    assert.ok(logs.some((line) => line.includes("Disconnected from server (code=1006") && line.includes("cf_pop=NRT57-P7")));

    // The replacement connection has no header (direct or local): null, not the old PoP.
    clock.advanceBy(1_000);
    assert.equal(getAllWs().length, 2);
    upgrade(getAllWs()[1], {});
    getAllWs()[1].emit("open");
    assert.equal(conn.cfPop, null);
    getAllWs()[1].serverClose(1006);
    const secondDisconnect = traceEvents.filter((event) => event.name === "daemon.connection.disconnected")[1];
    assert.equal(secondDisconnect?.attrs?.cf_pop, null);
    const lastDisconnectLog = logs.filter((line) => line.includes("Disconnected from server")).at(-1);
    assert.ok(lastDisconnectLog && !lastDisconnectLog.includes("cf_pop"), "no cf_pop in the log line without the header");

    const connectSpans = sink.getAllSpans().filter((span) => span.name === "daemon.connection.connect");
    assert.deepEqual(connectSpans.map((span) => span.attrs?.cf_pop), ["NRT57-P7", null]);

    // A header that is not a PoP code is not copied into traces.
    clock.advanceBy(2_000);
    upgrade(getAllWs()[2], { "x-amz-cf-pop": "NRT57 <script>" });
    getAllWs()[2].emit("open");
    assert.equal(conn.cfPop, "invalid_header");
  } finally {
    unsubscribe();
    conn.disconnect();
  }
});

test("message just before watchdog deadline extends the window deterministically", async () => {
  const clock = new FakeClock();
  const sockets: FakeWebSocket[] = [];

  const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
    serverUrl: "http://localhost:9999",
    apiKey: "sk_machine_test",
    onMessage: () => {},
    onConnect: () => {},
    onDisconnect: () => {},
    inboundWatchdogMs: 70_000,
    minReconnectDelayMs: 1_000,
    clock,
    wsFactory: () => {
      const ws = new FakeWebSocket();
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });

  conn.connect();
  assert.equal(sockets.length, 1, "initial connect should create one socket");
  sockets[0].emit("open");

  clock.advanceBy(69_999);
  assert.equal(sockets[0].terminated, false, "watchdog should not fire before the first deadline");

  sockets[0].receiveMessage({ type: "ping" } as unknown as ServerToMachineMessage);
  clock.advanceBy(69_999);
  assert.equal(sockets[0].terminated, false, "inbound traffic should reset the watchdog window");

  clock.advanceBy(1);
  assert.equal(sockets[0].terminated, false, "watchdog should probe once the reset deadline fully elapses");
  assert.deepEqual(JSON.parse(sockets[0].sent.at(-1) ?? "{}"), { type: "ping" });

  clock.advanceBy(70_000);
  assert.equal(sockets[0].terminated, true, "watchdog should terminate if the probe is unanswered");

  conn.disconnect();
});

test("answered watchdog probe keeps an otherwise idle connection alive", async () => {
  const clock = new FakeClock();
  const sockets: FakeWebSocket[] = [];

  const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
    serverUrl: "http://localhost:9999",
    apiKey: "sk_machine_test",
    onMessage: () => {},
    onConnect: () => {},
    onDisconnect: () => {},
    inboundWatchdogMs: 70_000,
    minReconnectDelayMs: 1_000,
    clock,
    wsFactory: () => {
      const ws = new FakeWebSocket();
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });

  conn.connect();
  sockets[0].emit("open");

  clock.advanceBy(70_000);
  assert.equal(sockets[0].terminated, false, "idle connection should be probed before reconnecting");
  assert.deepEqual(JSON.parse(sockets[0].sent.at(-1) ?? "{}"), { type: "ping" });

  sockets[0].receiveMessage({ type: "ping" } as unknown as ServerToMachineMessage);
  clock.advanceBy(69_999);
  assert.equal(sockets[0].terminated, false, "server echo should reset the watchdog window");

  clock.advanceBy(1);
  assert.equal(sockets[0].terminated, false, "next idle deadline should send a new probe, not churn");
  assert.deepEqual(JSON.parse(sockets[0].sent.at(-1) ?? "{}"), { type: "ping" });

  conn.disconnect();
});

test("outbound-only traffic does not mask an inbound black-hole", async () => {
  const clock = new FakeClock();
  const sockets: FakeWebSocket[] = [];

  const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
    serverUrl: "http://localhost:9999",
    apiKey: "sk_machine_test",
    onMessage: () => {},
    onConnect: () => {},
    onDisconnect: () => {},
    inboundWatchdogMs: 70_000,
    minReconnectDelayMs: 1_000,
    clock,
    wsFactory: () => {
      const ws = new FakeWebSocket();
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });

  conn.connect();
  sockets[0].emit("open");

  clock.advanceBy(30_000);
  conn.send({ type: "pong" });
  clock.advanceBy(30_000);
  conn.send({ type: "pong" });
  clock.advanceBy(9_999);
  assert.equal(
    sockets[0].terminated,
    false,
    "outbound-only traffic should not terminate before the inbound watchdog threshold",
  );

  clock.advanceBy(1);
  assert.equal(
    sockets[0].terminated,
    false,
    "outbound-only traffic should trigger a liveness probe before reconnect",
  );
  assert.deepEqual(JSON.parse(sockets[0].sent.at(-1) ?? "{}"), { type: "ping" });

  clock.advanceBy(70_000);
  assert.equal(
    sockets[0].terminated,
    true,
    "unanswered outbound-only probe should not extend the inbound watchdog window",
  );

  conn.disconnect();
});

test("replacement socket can stabilize after a watchdog reconnect once inbound traffic resumes", async () => {
  const clock = new FakeClock();
  const sockets: FakeWebSocket[] = [];

  const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
    serverUrl: "http://localhost:9999",
    apiKey: "sk_machine_test",
    onMessage: () => {},
    onConnect: () => {},
    onDisconnect: () => {},
    inboundWatchdogMs: 70_000,
    minReconnectDelayMs: 1_000,
    clock,
    wsFactory: () => {
      const ws = new FakeWebSocket();
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });

  conn.connect();
  sockets[0].emit("open");

  clock.advanceBy(70_000);
  assert.equal(sockets[0].terminated, false, "the original black-holed socket should be probed first");

  clock.advanceBy(70_000);
  assert.equal(sockets[0].terminated, true, "the original black-holed socket should be terminated after unanswered probe");

  clock.advanceBy(1_000);
  assert.equal(sockets.length, 2, "watchdog reconnect should create a replacement socket");
  sockets[1].emit("open");

  clock.advanceBy(69_999);
  sockets[1].receiveMessage({ type: "ping" } as unknown as ServerToMachineMessage);
  clock.advanceBy(69_999);
  assert.equal(
    sockets[1].terminated,
    false,
    "fresh inbound traffic on the replacement socket should stabilize the recovered connection",
  );

  conn.disconnect();
});

test("disconnect cancels a scheduled reconnect deterministically", async () => {
  const clock = new FakeClock();
  const sockets: FakeWebSocket[] = [];

  const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
    serverUrl: "http://localhost:9999",
    apiKey: "sk_machine_test",
    onMessage: () => {},
    onConnect: () => {},
    onDisconnect: () => {},
    inboundWatchdogMs: 70_000,
    minReconnectDelayMs: 1_000,
    clock,
    wsFactory: () => {
      const ws = new FakeWebSocket();
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });

  conn.connect();
  sockets[0].emit("open");
  sockets[0].serverClose(1006);

  conn.disconnect();
  clock.advanceBy(5_000);
  assert.equal(sockets.length, 1, "disconnect should cancel any pending reconnect timer");
});

test("reconnect backoff doubles after consecutive failures and resets after a successful open", async () => {
  const clock = new FakeClock();
  const sockets: FakeWebSocket[] = [];

  const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
    serverUrl: "http://localhost:9999",
    apiKey: "sk_machine_test",
    onMessage: () => {},
    onConnect: () => {},
    onDisconnect: () => {},
    inboundWatchdogMs: 70_000,
    minReconnectDelayMs: 1_000,
    clock,
    wsFactory: () => {
      const ws = new FakeWebSocket();
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });

  conn.connect();
  sockets[0].emit("open");
  sockets[0].serverClose(1006);

  clock.advanceBy(999);
  assert.equal(sockets.length, 1, "first reconnect should wait the minimum backoff");

  clock.advanceBy(1);
  assert.equal(sockets.length, 2, "first reconnect should happen after 1s");

  sockets[1].serverClose(1006);
  clock.advanceBy(1_999);
  assert.equal(sockets.length, 2, "second reconnect should wait the doubled backoff");

  clock.advanceBy(1);
  assert.equal(sockets.length, 3, "second reconnect should happen after 2s");

  sockets[2].emit("open");
  sockets[2].serverClose(1006);
  clock.advanceBy(999);
  assert.equal(sockets.length, 3, "a successful open should reset backoff to the minimum");

  clock.advanceBy(1);
  assert.equal(sockets.length, 4, "post-success reconnect should use the minimum delay again");

  conn.disconnect();
});

test("connect() is idempotent while already connecting, connected, or waiting to reconnect", async () => {
  const clock = new FakeClock();
  const sockets: FakeWebSocket[] = [];

  const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
    serverUrl: "http://localhost:9999",
    apiKey: "sk_machine_test",
    onMessage: () => {},
    onConnect: () => {},
    onDisconnect: () => {},
    inboundWatchdogMs: 70_000,
    minReconnectDelayMs: 1_000,
    clock,
    wsFactory: () => {
      const ws = new FakeWebSocket();
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });

  conn.connect();
  conn.connect();
  assert.equal(sockets.length, 1, "calling connect twice should not create a duplicate socket");

  sockets[0].emit("open");
  conn.connect();
  assert.equal(sockets.length, 1, "calling connect while already open should be a no-op");

  sockets[0].serverClose(1006);
  conn.connect();
  assert.equal(sockets.length, 1, "calling connect while reconnect is already scheduled should not bypass the timer");

  clock.advanceBy(1_000);
  assert.equal(sockets.length, 2, "only the scheduled reconnect should create the next socket");

  conn.disconnect();
});

test("late close from a stale socket does not disturb the active replacement connection", async () => {
  const clock = new FakeClock();
  const sockets: FakeWebSocket[] = [];
  let disconnectCount = 0;

  const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
    serverUrl: "http://localhost:9999",
    apiKey: "sk_machine_test",
    onMessage: () => {},
    onConnect: () => {},
    onDisconnect: () => { disconnectCount++; },
    inboundWatchdogMs: 70_000,
    minReconnectDelayMs: 1_000,
    clock,
    wsFactory: () => {
      const ws = new FakeWebSocket();
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });

  conn.connect();
  sockets[0].emit("open");
  sockets[0].serverClose(1006);
  assert.equal(disconnectCount, 1, "initial close should report one disconnect");

  clock.advanceBy(1_000);
  assert.equal(sockets.length, 2, "scheduled reconnect should create a replacement socket");
  sockets[1].emit("open");

  sockets[0].serverClose(1006);
  assert.equal(disconnectCount, 1, "stale close should not report another disconnect");

  clock.advanceBy(1_000);
  assert.equal(sockets.length, 2, "stale close should not schedule another reconnect");

  conn.disconnect();
});

test("late message from a stale socket does not reset the active socket watchdog", async () => {
  const clock = new FakeClock();
  const sockets: FakeWebSocket[] = [];

  const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
    serverUrl: "http://localhost:9999",
    apiKey: "sk_machine_test",
    onMessage: () => {},
    onConnect: () => {},
    onDisconnect: () => {},
    inboundWatchdogMs: 70_000,
    minReconnectDelayMs: 1_000,
    clock,
    wsFactory: () => {
      const ws = new FakeWebSocket();
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });

  conn.connect();
  sockets[0].emit("open");
  sockets[0].serverClose(1006);

  clock.advanceBy(1_000);
  assert.equal(sockets.length, 2, "scheduled reconnect should create a replacement socket");
  sockets[1].emit("open");

  clock.advanceBy(69_999);
  sockets[0].receiveMessage({ type: "ping" } as unknown as ServerToMachineMessage);
  clock.advanceBy(1);
  assert.equal(sockets[1].terminated, false, "stale traffic should not prevent the active socket probe");
  assert.deepEqual(JSON.parse(sockets[1].sent.at(-1) ?? "{}"), { type: "ping" });

  clock.advanceBy(70_000);
  assert.equal(sockets[1].terminated, true, "stale traffic should not extend the active socket watchdog");

  conn.disconnect();
});

test("reconnect backoff caps at the maximum delay deterministically", async () => {
  const clock = new FakeClock();
  const sockets: FakeWebSocket[] = [];

  const conn = new DaemonConnection({
    reconnectDelayFor: (backoffMs: number) => backoffMs,
    serverUrl: "http://localhost:9999",
    apiKey: "sk_machine_test",
    onMessage: () => {},
    onConnect: () => {},
    onDisconnect: () => {},
    inboundWatchdogMs: 70_000,
    minReconnectDelayMs: 1_000,
    clock,
    wsFactory: () => {
      const ws = new FakeWebSocket();
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });

  conn.connect();
  sockets[0].serverClose(1006);

  clock.advanceBy(1_000);
  assert.equal(sockets.length, 2, "first reconnect should happen after 1s");
  sockets[1].serverClose(1006);

  clock.advanceBy(2_000);
  assert.equal(sockets.length, 3, "second reconnect should happen after 2s");
  sockets[2].serverClose(1006);

  clock.advanceBy(4_000);
  assert.equal(sockets.length, 4, "third reconnect should happen after 4s");
  sockets[3].serverClose(1006);

  clock.advanceBy(8_000);
  assert.equal(sockets.length, 5, "fourth reconnect should happen after 8s");
  sockets[4].serverClose(1006);

  clock.advanceBy(16_000);
  assert.equal(sockets.length, 6, "fifth reconnect should happen after 16s");
  sockets[5].serverClose(1006);

  clock.advanceBy(29_999);
  assert.equal(sockets.length, 6, "reconnect should still be waiting just before the capped 30s delay");

  clock.advanceBy(1);
  assert.equal(sockets.length, 7, "reconnect delay should cap at 30s");
  sockets[6].serverClose(1006);

  clock.advanceBy(29_999);
  assert.equal(sockets.length, 7, "subsequent retries should stay capped at 30s");

  clock.advanceBy(1);
  assert.equal(sockets.length, 8, "reconnect should continue using the capped delay");

  conn.disconnect();
});

test("receiving a message resets the watchdog — no spurious terminate within window", async () => {
  const { conn, getWs } = makeConnection({ inboundWatchdogMs: 80 });

  conn.connect();
  await waitForOpen();
  const ws = getWs();

  // Receive a message at ~40 ms (before original 80 ms watchdog fires)
  await new Promise((r) => setTimeout(r, 40));
  ws.receiveMessage({ type: "ping" } as unknown as ServerToMachineMessage);

  // At 40+50 = 90 ms from open, the NEW watchdog window has not yet elapsed
  // (it was reset to +80 ms from t=40, so it fires at t≈120).
  // At t=90 the connection should still be alive.
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(ws.terminated, false, "connection should still be alive after message resets watchdog");

  conn.disconnect();
});

test("close event clears watchdog — terminate() is not called on an already-closed socket", async () => {
  let terminalCalls = 0;
  const { conn, getWs } = makeConnection({ inboundWatchdogMs: 80 });

  conn.connect();
  await waitForOpen();
  const ws = getWs();

  const origTerminate = ws.terminate.bind(ws);
  ws.terminate = function (this: FakeWebSocket) {
    terminalCalls++;
    origTerminate.call(this);
  };

  // Server closes cleanly before the watchdog fires
  ws.serverClose(1000);

  // Wait past the original watchdog window
  await new Promise((r) => setTimeout(r, 110));
  assert.equal(terminalCalls, 0, "watchdog should not call terminate() after clean close");

  conn.disconnect();
});

test("disconnect() clears watchdog — no terminate() after disconnect", async () => {
  let terminalCalls = 0;
  const { conn, getWs } = makeConnection({ inboundWatchdogMs: 50 });

  conn.connect();
  await waitForOpen();
  const ws = getWs();

  // Patch terminate to count calls
  const origTerminate = ws.terminate.bind(ws);
  ws.terminate = function (this: FakeWebSocket) {
    terminalCalls++;
    origTerminate.call(this);
  };

  conn.disconnect();

  // Wait past watchdog window
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(terminalCalls, 0, "watchdog should not fire after disconnect()");
});

test("onConnect fires on every reconnect — agent:session can be reliably re-sent", async () => {
  // This covers the fix for issue #461 item 4:
  // An agent:session message dropped during a disconnect window is recovered
  // by re-sending it in the onConnect callback on every reconnect.
  const sentOnConnect: string[] = [];
  let connectCount = 0;

  const { conn, getWs } = makeConnection({
    onConnect: () => {
      connectCount++;
      // Simulate what index.ts does: re-send agent:session for all running agents
      conn.send({ type: "agent:session", agentId: "agent-1", sessionId: "sess-abc" } as any);
    },
    inboundWatchdogMs: 200,   // large — should not fire during test
    minReconnectDelayMs: 10,  // fast reconnect for test
  });

  // Track sent messages by capturing send() calls while WS is OPEN
  const origSend = (conn as any).options.onConnect;
  const sent: Array<{ type: string; connectRound: number }> = [];
  (conn as any).options.onConnect = () => {
    const round = connectCount + 1; // will be incremented by original onConnect
    origSend();
    // Record which round this send happened in
    sent.push({ type: "agent:session", connectRound: round });
  };

  conn.connect();
  await waitForOpen();
  assert.equal(connectCount, 1, "onConnect should fire on initial connect");

  // Simulate server closing (e.g. server restart / sleep/wake network drop)
  const ws1 = getWs();
  ws1.serverClose(1000);

  // Wait for reconnect (minReconnectDelayMs=10ms + open setImmediate)
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(connectCount, 2, "onConnect should fire again after reconnect");

  conn.disconnect();
});

test("replays a dropped exact session invalidation before reconnect session resync", async () => {
  let conn!: DaemonConnection;
  const fixture = makeConnection({
    onConnect: () => {
      conn.send({
        type: "agent:session",
        agentId: "agent-1",
        sessionId: "fresh-session",
        launchId: "launch-1",
      });
    },
  });
  conn = fixture.conn;

  conn.send({
    type: "agent:session:invalidate",
    agentId: "agent-1",
    sessionId: "stale-session",
    launchId: "launch-1",
    reason: "missing",
  });
  conn.connect();
  await waitForOpen();

  assert.deepEqual(fixture.getWs().sent.map((raw) => JSON.parse(raw)), [
    {
      type: "agent:session:invalidate",
      agentId: "agent-1",
      sessionId: "stale-session",
      launchId: "launch-1",
      reason: "missing",
    },
    {
      type: "agent:session",
      agentId: "agent-1",
      sessionId: "fresh-session",
      launchId: "launch-1",
    },
  ]);

  conn.disconnect();
});

test("does not replay an old-launch invalidation after a newer launch reuses the same session", async () => {
  let conn!: DaemonConnection;
  const fixture = makeConnection({
    onConnect: () => {
      conn.send({
        type: "agent:session",
        agentId: "agent-1",
        sessionId: "shared-session",
        launchId: "launch-new",
      });
    },
  });
  conn = fixture.conn;

  const staleInvalidation: MachineToServerMessage = {
    type: "agent:session:invalidate",
    agentId: "agent-1",
    sessionId: "shared-session",
    launchId: "launch-old",
    reason: "missing",
  };
  conn.send(staleInvalidation);
  conn.send({
    type: "agent:session",
    agentId: "agent-1",
    sessionId: "shared-session",
    launchId: "launch-new",
  });
  conn.send(staleInvalidation);

  conn.connect();
  await waitForOpen();

  assert.deepEqual(fixture.getWs().sent.map((raw) => JSON.parse(raw)), [{
    type: "agent:session",
    agentId: "agent-1",
    sessionId: "shared-session",
    launchId: "launch-new",
  }]);

  conn.disconnect();
});

test("replays each agent's latest status and activity only after ready, in client-sequence order (RFC 069 §8)", async () => {
  const { conn, getWs } = makeConnection({});

  conn.send({ type: "agent:status", agentId: "agent-1", status: "active", launchId: "launch-1", daemonInstanceId: "d-1", clientSeq: 1 });
  conn.send({ type: "agent:activity", agentId: "agent-1", activity: "working", detail: "Running", launchId: "launch-1", clientSeq: 2 });
  // The runtime exits while disconnected: this status is the one that must survive.
  conn.send({ type: "agent:status", agentId: "agent-1", status: "inactive", launchId: "launch-1", daemonInstanceId: "d-1", clientSeq: 3 });
  conn.send({ type: "agent:status", agentId: "agent-2", status: "active", launchId: "launch-2", daemonInstanceId: "d-1", clientSeq: 1 });

  conn.connect();
  await waitForOpen();
  // The server pins this connection's daemon instance id from `ready`; a
  // status that reached it first would be classified as unsequenced.
  conn.send({ type: "agent:status", agentId: "agent-2", status: "inactive", launchId: "launch-2", daemonInstanceId: "d-1", clientSeq: 2 });
  // Activity waits too: before `ready` the server lets it drive agent state.
  conn.send({ type: "agent:activity", agentId: "agent-3", activity: "working", detail: "Running", launchId: "launch-3", clientSeq: 1 });
  assert.deepEqual(getWs().sent, []);

  sendReady(conn);
  conn.send({ type: "agent:status", agentId: "agent-1", status: "active", launchId: "launch-1b", daemonInstanceId: "d-1", clientSeq: 4 });

  const sent = getWs().sent.map((payload) => JSON.parse(payload) as { type: string; agentId?: string; status?: string; clientSeq?: number });
  // #185: one arrival order across agents (each kept frame at the position of
  // its latest version); within an agent it is the client sequence.
  assert.deepEqual(
    sent.map((msg) => [msg.type, msg.agentId ?? null, msg.status ?? null, msg.clientSeq ?? null]),
    [
      ["ready", null, null, null],
      ["agent:activity", "agent-1", null, 2],
      ["agent:status", "agent-1", "inactive", 3],
      ["agent:status", "agent-2", "inactive", 2],
      ["agent:activity", "agent-3", null, 1],
      ["agent:status", "agent-1", "active", 4],
    ],
  );
});

type ReplayFrame = { type: string; agentId?: string; launchId?: string; status?: string; detailKind?: string };
const replayShape = (sent: string[]) => sent.map((payload) => JSON.parse(payload) as ReplayFrame)
  .map((msg) => [msg.type, msg.agentId ?? null, msg.launchId ?? null, msg.status ?? msg.detailKind ?? null]);

// A daemon-local restart and a per-turn continuation reuse the launch, so the
// server's failed-start streak depends on whether ready(L) or a failure of L
// came first: the replay must keep the order they were produced in.
test("replays a ready frame sent while disconnected in causal order with the agent's failure frames", async () => {
  const { conn, getWs } = makeConnection({});
  conn.send({ type: "agent:status", agentId: "agent-1", status: "active", launchId: "launch-1", daemonInstanceId: "d-1", clientSeq: 1 });
  conn.send({ type: "agent:runtime:ready", agentId: "agent-1", launchId: "launch-1" });
  conn.send({ type: "agent:status", agentId: "agent-1", status: "inactive", launchId: "launch-1", daemonInstanceId: "d-1", clientSeq: 2 });
  conn.send({ type: "agent:activity", agentId: "agent-1", activity: "offline", detail: "start failed", detailKind: "runtime_unavailable", launchId: "launch-1", clientSeq: 3 });
  // Coalesced: only the latest ready of an agent is kept.
  conn.send({ type: "agent:runtime:ready", agentId: "agent-2", launchId: "launch-2a" });
  conn.send({ type: "agent:runtime:ready", agentId: "agent-2", launchId: "launch-2b" });

  conn.connect();
  await waitForOpen();
  sendReady(conn);

  assert.deepEqual(replayShape(getWs().sent), [
    ["ready", null, null, null],
    ["agent:runtime:ready", "agent-1", "launch-1", null],
    ["agent:status", "agent-1", "launch-1", "inactive"],
    ["agent:activity", "agent-1", "launch-1", "runtime_unavailable"],
    ["agent:runtime:ready", "agent-2", "launch-2b", null],
  ]);
  conn.disconnect();
});

test("a failure followed by readiness while disconnected replays as failure, then ready", async () => {
  const { conn, getWs } = makeConnection({});
  conn.send({ type: "agent:status", agentId: "agent-1", status: "inactive", launchId: "launch-1", daemonInstanceId: "d-1", clientSeq: 1 });
  conn.send({ type: "agent:activity", agentId: "agent-1", activity: "offline", detail: "start failed", detailKind: "runtime_unavailable", launchId: "launch-1", clientSeq: 2 });
  conn.send({ type: "agent:status", agentId: "agent-1", status: "active", launchId: "launch-1", daemonInstanceId: "d-1", clientSeq: 3 });
  conn.send({ type: "agent:runtime:ready", agentId: "agent-1", launchId: "launch-1" });

  conn.connect();
  await waitForOpen();
  sendReady(conn);

  assert.deepEqual(replayShape(getWs().sent), [
    ["ready", null, null, null],
    ["agent:activity", "agent-1", "launch-1", "runtime_unavailable"],
    ["agent:status", "agent-1", "launch-1", "active"],
    ["agent:runtime:ready", "agent-1", "launch-1", null],
  ]);
  conn.disconnect();
});

test("a ready frame sent after the socket opens but before the daemon's ready is held in order with status and activity", async () => {
  const { conn, getWs } = makeConnection({});
  conn.connect();
  await waitForOpen();
  conn.send({ type: "agent:status", agentId: "agent-1", status: "active", launchId: "launch-1", daemonInstanceId: "d-1", clientSeq: 1 });
  conn.send({ type: "agent:runtime:ready", agentId: "agent-1", launchId: "launch-1" });
  conn.send({ type: "agent:status", agentId: "agent-1", status: "inactive", launchId: "launch-1", daemonInstanceId: "d-1", clientSeq: 2 });
  assert.deepEqual(getWs().sent, [], "nothing before the daemon's ready");

  sendReady(conn);
  assert.deepEqual(replayShape(getWs().sent), [
    ["ready", null, null, null],
    ["agent:runtime:ready", "agent-1", "launch-1", null],
    ["agent:status", "agent-1", "launch-1", "inactive"],
  ]);
  conn.disconnect();
});

// #proj-raft-computer:#48 (reconciler step 4b): the server lifts a wake block
// on `agent:credential:restored`, and the runtime error that set the block may
// itself be held or replayed: the restore is held and replayed with them, in
// the order produced, one per agent and reason.
test("a credential restore sent while disconnected replays after the error it ends and before a later one, one per agent and reason", async () => {
  const { conn, getWs } = makeConnection({});
  const restoredShape = (sent: string[]) => sent.map((payload) => JSON.parse(payload) as { type: string; agentId?: string; reason?: string; releaseCause?: string; detailKind?: string })
    .map((msg) => [msg.type, msg.agentId ?? null, msg.reason ?? msg.detailKind ?? null, msg.releaseCause ?? null]);
  conn.send({ type: "agent:activity", agentId: "agent-1", activity: "error", detail: "not logged in", detailKind: "runtime_error", launchId: "launch-1", clientSeq: 1 });
  conn.send({ type: "agent:credential:restored", agentId: "agent-1", reason: "user_reauth", releaseCause: "explicit_stop", launchId: "launch-1" });
  conn.send({ type: "agent:credential:restored", agentId: "agent-1", reason: "user_reauth", releaseCause: "model_output", launchId: "launch-1" });
  conn.send({ type: "agent:credential:restored", agentId: "agent-1", reason: "billing", releaseCause: "model_output", launchId: "launch-1" });
  conn.send({ type: "agent:credential:restored", agentId: "agent-2", reason: "user_model_access", releaseCause: "credentials_changed" });

  conn.connect();
  await waitForOpen();
  conn.send({ type: "agent:credential:restored", agentId: "agent-3", reason: "user_reauth", releaseCause: "credentials_changed" });
  assert.deepEqual(getWs().sent, [], "nothing before the daemon's ready");
  sendReady(conn);

  assert.deepEqual(restoredShape(getWs().sent), [
    ["ready", null, null, null],
    ["agent:activity", "agent-1", "runtime_error", null],
    ["agent:credential:restored", "agent-1", "user_reauth", "model_output"],
    ["agent:credential:restored", "agent-1", "billing", "model_output"],
    ["agent:credential:restored", "agent-2", "user_model_access", "credentials_changed"],
    ["agent:credential:restored", "agent-3", "user_reauth", "credentials_changed"],
  ]);

  // After ready it goes straight out.
  conn.send({ type: "agent:credential:restored", agentId: "agent-1", reason: "user_reauth", releaseCause: "explicit_stop" });
  assert.deepEqual(restoredShape(getWs().sent).at(-1), ["agent:credential:restored", "agent-1", "user_reauth", "explicit_stop"]);
  conn.disconnect();
});

test("holds status again on a new socket until that socket's ready (RFC 069 §8)", async () => {
  const { conn, getWs } = makeConnection({});

  conn.connect();
  await waitForOpen();
  sendReady(conn);
  conn.send({ type: "agent:status", agentId: "agent-1", status: "active", launchId: "launch-1", daemonInstanceId: "d-1", clientSeq: 1 });
  assert.deepEqual(getWs().sent.map((payload) => (JSON.parse(payload) as { type: string }).type), ["ready", "agent:status"]);

  conn.disconnect();
  conn.connect();
  await waitForOpen();
  conn.send({ type: "agent:status", agentId: "agent-1", status: "inactive", launchId: "launch-1", daemonInstanceId: "d-1", clientSeq: 2 });
  assert.deepEqual(getWs().sent, []);

  sendReady(conn);
  assert.deepEqual(
    getWs().sent.map((payload) => {
      const msg = JSON.parse(payload) as { type: string; status?: string };
      return [msg.type, msg.status ?? null];
    }),
    [["ready", null], ["agent:status", "inactive"]],
  );
  conn.disconnect();
});

test("replays latest dropped agent activity per agent after reconnect", async () => {
  const traceEvents: Array<{ name: string; attrs?: Record<string, unknown>; status?: TraceStatus }> = [];
  const { conn, getWs } = makeConnection({
    onTraceEvent: (name, attrs, status) => traceEvents.push({ name, attrs, status }),
  });

  conn.send({
    type: "agent:activity",
    agentId: "agent-1",
    activity: "working",
    detail: "Starting...",
    launchId: "launch-1",
    clientSeq: 1,
    producerFactId: "daemon_activity:agent-1:launch-1:1",
  });
  conn.send({
    type: "agent:activity",
    agentId: "agent-1",
    activity: "error",
    detail: "Startup timed out",
    launchId: "launch-1",
    clientSeq: 2,
    producerFactId: "daemon_activity:agent-1:launch-1:2",
  });
  conn.send({
    type: "agent:activity",
    agentId: "agent-2",
    activity: "offline",
    detail: "Stopped",
    launchId: "launch-2",
    clientSeq: 1,
    producerFactId: "daemon_activity:agent-2:launch-2:1",
  });

  conn.connect();
  await waitForOpen();
  sendReady(conn);

  const replayed = getWs().sent.slice(1).map((payload) => JSON.parse(payload) as { type: string; agentId?: string; activity?: string; detail?: string; launchId?: string; clientSeq?: number; producerFactId?: string });
  assert.deepEqual(replayed, [
    { type: "agent:activity", agentId: "agent-1", activity: "error", detail: "Startup timed out", launchId: "launch-1", clientSeq: 2, producerFactId: "daemon_activity:agent-1:launch-1:2" },
    { type: "agent:activity", agentId: "agent-2", activity: "offline", detail: "Stopped", launchId: "launch-2", clientSeq: 1, producerFactId: "daemon_activity:agent-2:launch-2:1" },
  ]);
  assert.equal(
    traceEvents.filter((event) => event.name === "daemon.connection.outbound_dropped").length,
    0,
    "a replayable activity frame is queued, not dropped",
  );
  const queuedTraces = traceEvents.filter((event) => event.name === "daemon.connection.outbound_queued");
  assert.equal(queuedTraces.length, 3, "each disconnected activity send is traced as queued");
  assert.deepEqual(
    queuedTraces.map((event) => [event.attrs?.agentId, event.attrs?.replaced_pending, event.attrs?.launch_id_present]),
    [["agent-1", false, true], ["agent-1", true, true], ["agent-2", false, true]],
    "the second agent-1 frame replaces the pending one (latest per agent kept)",
  );
  const replayTrace = traceEvents.find((event) => event.name === "daemon.connection.outbound_replayed");
  assert.equal(replayTrace?.attrs?.outbound_message_kind, "agent:activity");
  assert.equal(replayTrace?.attrs?.message_count, 2);
  const sentSpans = traceEvents.filter((event) => event.name === "daemon.agent.activity.sent");
  assert.equal(sentSpans.length, 2);
  assert.deepEqual(
    sentSpans.map((event) => ({
      agentId: event.attrs?.agent_id,
      launchId: event.attrs?.launch_id,
      clientSeq: event.attrs?.client_seq,
      sendPath: event.attrs?.send_path,
    })),
    [
      {
        agentId: "agent-1",
        launchId: "launch-1",
        clientSeq: 2,
        sendPath: "replay",
      },
      {
        agentId: "agent-2",
        launchId: "launch-2",
        clientSeq: 1,
        sendPath: "replay",
      },
    ],
  );

  conn.disconnect();
});

test("drops pending activity when disconnected lifecycle observes a new launch", async () => {
  const traceEvents: Array<{ name: string; attrs?: Record<string, unknown>; status?: TraceStatus }> = [];
  const { conn, getWs } = makeConnection({
    onTraceEvent: (name, attrs, status) => traceEvents.push({ name, attrs, status }),
  });

  conn.send({
    type: "agent:activity",
    agentId: "agent-1",
    activity: "working",
    detail: "old launch",
    launchId: "launch-x",
    clientSeq: 1,
  });
  conn.send({
    type: "agent:session",
    agentId: "agent-1",
    sessionId: "session-y",
    launchId: "launch-y",
  });

  conn.connect();
  await waitForOpen();

  assert.deepEqual(getWs().sent, [], "superseded old-launch activity should not replay on reconnect");
  assert.equal(
    traceEvents.filter((event) => event.name === "daemon.connection.outbound_queued").length,
    1,
    "the activity frame was queued at send time",
  );
  const dropped = traceEvents.filter((event) => event.name === "daemon.connection.outbound_dropped");
  assert.deepEqual(
    dropped.map((event) => [event.attrs?.outbound_message_kind, event.attrs?.reason]),
    [["agent:session", "not_replayable"]],
    "only the non-replayable session message is traced as dropped",
  );
  const invalidated = traceEvents.find((event) => event.name === "daemon.connection.pending_activity_invalidated");
  assert.equal(invalidated?.attrs?.reason, "launch_changed");
  assert.equal(invalidated?.attrs?.outbound_message_kind, "agent:session");
  assert.equal(invalidated?.attrs?.agentId, "agent-1");
  assert.equal(
    traceEvents.find((event) => event.name === "daemon.connection.outbound_replayed"),
    undefined,
    "nothing should be replayed after the old launch is invalidated",
  );

  conn.disconnect();
});

// task #1129: a queued activity frame must not be logged as "Dropping" — that
// wording sent an investigation after lost evidence that was in fact replayed.
test("disconnected activity send logs as queued for replay, not as dropped", async () => {
  const logs: string[] = [];
  const unsubscribe = subscribeDaemonLogs((event) => logs.push(event.message));
  try {
    const { conn } = makeConnection({});
    conn.send({ type: "agent:activity", agentId: "agent-1", activity: "working", detail: "x", launchId: "launch-1", clientSeq: 1 });
    conn.send({ type: "pong" });
    assert.ok(logs.some((line) => line.includes("Queued outbound agent:activity for replay while disconnected")), logs.join("\n"));
    assert.ok(!logs.some((line) => line.includes("Dropping outbound message while disconnected") && line.includes("agent:activity")), logs.join("\n"));
    assert.ok(logs.some((line) => line.includes("Dropping outbound message while disconnected (no replay path): pong")), logs.join("\n"));
    conn.disconnect();
  } finally {
    unsubscribe();
  }
});

// Task #374: the server closes the older of two connections using one machine
// key (reason duplicate_machine_connection) and refuses new ones while the
// winner is alive (reason duplicate_machine_connection_held).
async function reconnectDelayAfterCloses(closes: Array<[number, string]>): Promise<{
  delays: unknown[];
  duplicateEvents: Array<Record<string, unknown> | undefined>;
}> {
  const traceEvents: Array<{ name: string; attrs?: Record<string, unknown> }> = [];
  const clock = new FakeClock();
  const { conn, getWs } = makeConnection({
    onTraceEvent: (name, attrs) => traceEvents.push({ name, attrs }),
    minReconnectDelayMs: 1000,
    clock,
    autoOpen: false,
  });
  conn.connect();
  for (const [code, reason] of closes) {
    getWs().emit("open");
    getWs().close(code, reason);
    const scheduled = traceEvents.filter((event) => event.name === "daemon.connection.reconnect_scheduled").at(-1);
    // Let the scheduled reconnect fire, which opens the next socket.
    clock.advanceBy(Number(scheduled?.attrs?.delay_ms ?? 0));
  }
  conn.disconnect();
  return {
    delays: traceEvents.filter((event) => event.name === "daemon.connection.reconnect_scheduled").map((event) => event.attrs?.delay_ms),
    duplicateEvents: traceEvents.filter((event) => event.name === "daemon.connection.duplicate_machine_close").map((event) => event.attrs),
  };
}

test("task #374: closed as the duplicate, the daemon waits five minutes before reconnecting", async () => {
  const { delays, duplicateEvents } = await reconnectDelayAfterCloses([[4003, "duplicate_machine_connection"]]);
  assert.deepEqual(delays, [DaemonConnection.DUPLICATE_RECONNECT_DELAY_MS]);
  assert.deepEqual(duplicateEvents, [{ close_reason: "closed_as_duplicate", long_delay: true }]);
});

test("task #374: refused while another process holds the key, a winner whose own socket dropped keeps the normal backoff", async () => {
  const { delays, duplicateEvents } = await reconnectDelayAfterCloses([[4003, "duplicate_machine_connection_held"]]);
  assert.deepEqual(delays, [1000], "back within the server's hold window, not five minutes later");
  assert.deepEqual(duplicateEvents, [{ close_reason: "refused_held", long_delay: false }]);
});

test("task #374: after being closed as the duplicate, later refusals keep the long delay instead of retrying every few seconds", async () => {
  const { delays } = await reconnectDelayAfterCloses([
    [4003, "duplicate_machine_connection"],
    [4003, "duplicate_machine_connection_held"],
    [4003, "duplicate_machine_connection_held"],
  ]);
  assert.deepEqual(delays, [
    DaemonConnection.DUPLICATE_RECONNECT_DELAY_MS,
    DaemonConnection.DUPLICATE_RECONNECT_DELAY_MS,
    DaemonConnection.DUPLICATE_RECONNECT_DELAY_MS,
  ]);
});

// A server that refuses a held duplicate during the handshake answers 409
// (Slock-Reason duplicate_machine_connection_held); the socket never opens and
// the daemon terminates it (close 1006). Steps are either an opened socket the
// server closes, or a rejected handshake.
type DuplicateStep = { close: [number, string] } | { reject: [number, string] };

async function reconnectDelayAfterSteps(steps: DuplicateStep[]): Promise<{
  delays: unknown[];
  duplicateEvents: Array<Record<string, unknown> | undefined>;
}> {
  const traceEvents: Array<{ name: string; attrs?: Record<string, unknown> }> = [];
  const clock = new FakeClock();
  const { conn, getWs } = makeConnection({
    onTraceEvent: (name, attrs) => traceEvents.push({ name, attrs }),
    minReconnectDelayMs: 1000,
    clock,
    autoOpen: false,
  });
  conn.connect();
  for (const step of steps) {
    const ws = getWs();
    if ("close" in step) {
      ws.emit("open");
      ws.close(step.close[0], step.close[1]);
    } else {
      ws.emit("unexpected-response", {}, {
        statusCode: step.reject[0],
        headers: { "slock-reason": step.reject[1] },
        resume() {},
      });
    }
    const scheduled = traceEvents.filter((event) => event.name === "daemon.connection.reconnect_scheduled").at(-1);
    clock.advanceBy(Number(scheduled?.attrs?.delay_ms ?? 0));
  }
  conn.disconnect();
  return {
    delays: traceEvents.filter((event) => event.name === "daemon.connection.reconnect_scheduled").map((event) => event.attrs?.delay_ms),
    duplicateEvents: traceEvents.filter((event) => event.name === "daemon.connection.duplicate_machine_close").map((event) => event.attrs),
  };
}

test("task #374: a 409 held-duplicate handshake refusal keeps the five-minute delay after being closed as the duplicate", async () => {
  const { delays, duplicateEvents } = await reconnectDelayAfterSteps([
    { close: [4003, "duplicate_machine_connection"] },
    { reject: [409, "duplicate_machine_connection_held"] },
    { reject: [409, "duplicate_machine_connection_held"] },
  ]);
  assert.deepEqual(delays, [
    DaemonConnection.DUPLICATE_RECONNECT_DELAY_MS,
    DaemonConnection.DUPLICATE_RECONNECT_DELAY_MS,
    DaemonConnection.DUPLICATE_RECONNECT_DELAY_MS,
  ]);
  assert.deepEqual(duplicateEvents.map((event) => event?.close_reason), ["closed_as_duplicate", "refused_held", "refused_held"]);
});

test("task #374: a 409 held refusal without a recent duplicate close keeps the normal backoff (a winner whose socket dropped)", async () => {
  const { delays, duplicateEvents } = await reconnectDelayAfterSteps([{ reject: [409, "duplicate_machine_connection_held"] }]);
  assert.deepEqual(delays, [1000]);
  assert.deepEqual(duplicateEvents, [{ close_reason: "refused_held", long_delay: false }]);
});

test("task #374: other handshake rejections are not treated as duplicate refusals", async () => {
  const { delays, duplicateEvents } = await reconnectDelayAfterSteps([
    { close: [4003, "duplicate_machine_connection"] },
    { reject: [409, "something_else"] },
  ]);
  assert.equal(delays.length, 2);
  assert.notEqual(delays[1], DaemonConnection.DUPLICATE_RECONNECT_DELAY_MS, "an unrelated 409 keeps the normal backoff");
  assert.deepEqual(duplicateEvents.map((event) => event?.close_reason), ["closed_as_duplicate"]);
});

test("task #374: other server close codes keep the normal backoff", async () => {
  const { delays, duplicateEvents } = await reconnectDelayAfterCloses([[4001, "computer_machine_unlinked"]]);
  assert.deepEqual(delays, [1000]);
  assert.deepEqual(duplicateEvents, []);
});

// ---------------------------------------------------------------------------
// #185: frames off the server's pre-ready list wait for `ready`
// ---------------------------------------------------------------------------

const ack = (seq: number): MachineToServerMessage => ({ type: "agent:deliver:ack", agentId: "agent-1", seq });
const catalog = (n: number): MachineToServerMessage => ({ type: "machine:runtime_models:catalog", n } as unknown as MachineToServerMessage);
const upgradeDone = (): MachineToServerMessage => ({ type: "computer:upgrade:done", requestId: "u-1" } as unknown as MachineToServerMessage);
const sentTypes = (ws: FakeWebSocket) => ws.sent.map((payload) => (JSON.parse(payload) as { type: string }).type);
const sentFrames = (ws: FakeWebSocket) => ws.sent.map((payload) => JSON.parse(payload) as { type: string; seq?: number; n?: number; agentId?: string });

test("#185: a frame off the pre-ready list is held until ready, then flushed in arrival order before anything after it", async () => {
  const traces: Array<{ name: string; attrs?: Record<string, unknown> }> = [];
  const { conn, getWs } = makeConnection({ onTraceEvent: (name, attrs) => traces.push({ name, attrs }) });
  conn.connect();
  await waitForOpen();
  const leaves: string[] = [];
  assert.equal(conn.send(catalog(1), (fate) => leaves.push(`catalog:${fate}`)), "held");
  assert.equal(conn.send(ack(7)), "held");
  conn.send({ type: "machine:workers:snapshot", snapshot: {} } as unknown as MachineToServerMessage);
  // On the server's pre-ready list: at once, before the held ones.
  assert.equal(conn.send({ type: "agent:session", agentId: "agent-1", sessionId: "s-1" } as unknown as MachineToServerMessage), "sent");
  assert.equal(conn.send({ type: "ping" }), "sent");
  assert.deepEqual(sentTypes(getWs()), ["agent:session", "ping"]);
  assert.equal(conn.heldFrameCount, 3);
  assert.equal(conn.readySent, false);
  assert.deepEqual(leaves, [], "not left yet: its timer must not start");

  sendReady(conn);
  assert.equal(conn.readySent, true);
  assert.equal(conn.send(catalog(2)), "sent");
  assert.deepEqual(sentTypes(getWs()), [
    "agent:session", "ping", "ready",
    "machine:runtime_models:catalog", "agent:deliver:ack", "machine:workers:snapshot",
    "machine:runtime_models:catalog",
  ]);
  assert.deepEqual(sentFrames(getWs()).filter((frame) => frame.type === "machine:runtime_models:catalog").map((frame) => frame.n), [1, 2]);
  assert.deepEqual(leaves, ["catalog:sent"], "left the hold at the flush");
  assert.equal(conn.heldFrameCount, 0);
  const replayed = traces.filter((trace) => trace.name === "daemon.connection.outbound_replayed" && trace.attrs?.held_until_ready === true);
  assert.deepEqual(replayed.map((trace) => [trace.attrs?.outbound_message_kind, trace.attrs?.message_count]), [
    ["machine:runtime_models:catalog", 1], ["agent:deliver:ack", 1], ["machine:workers:snapshot", 1],
  ]);
});

test("#185: the held frames and the latest-per-agent status/activity go out in one arrival order", async () => {
  const { conn, getWs } = makeConnection({});
  conn.connect();
  await waitForOpen();
  conn.send(ack(1));
  conn.send({ type: "agent:status", agentId: "agent-1", status: "active", launchId: "l-1", daemonInstanceId: "d-1", clientSeq: 1 });
  conn.send(catalog(1));
  // Replaces the earlier status and takes its own (later) position.
  conn.send({ type: "agent:status", agentId: "agent-1", status: "inactive", launchId: "l-1", daemonInstanceId: "d-1", clientSeq: 2 });
  conn.send(ack(2));
  sendReady(conn);
  assert.deepEqual(sentFrames(getWs()).map((frame) => [frame.type, frame.seq ?? frame.n ?? null]), [
    ["ready", null],
    ["agent:deliver:ack", 1],
    ["machine:runtime_models:catalog", 1],
    ["agent:status", null],
    ["agent:deliver:ack", 2],
  ]);
});

test("#185: a sender's onLeave runs after every held frame is written, so a send from it cannot overtake one", async () => {
  const { conn, getWs } = makeConnection({});
  conn.connect();
  await waitForOpen();
  conn.send(catalog(1), () => conn.send(catalog(99)));
  conn.send(catalog(2));
  sendReady(conn);
  assert.deepEqual(sentFrames(getWs()).map((frame) => frame.n ?? null), [null, 1, 2, 99]);
});

test("#185: the hold is bounded by count; full, the oldest frame not carried across a reconnect is dropped, counted and told", async () => {
  const traces: Array<{ name: string; attrs?: Record<string, unknown> }> = [];
  const { conn, getWs } = makeConnection({ onTraceEvent: (name, attrs) => traces.push({ name, attrs }) });
  conn.connect();
  await waitForOpen();
  const fates: string[] = [];
  conn.send(ack(1));
  conn.send(catalog(0), (fate) => fates.push(`0:${fate}`));
  for (let n = 1; n < PRE_READY_HOLD_MAX_FRAMES - 1; n += 1) conn.send(catalog(n));
  assert.equal(conn.heldFrameCount, PRE_READY_HOLD_MAX_FRAMES);
  assert.equal(fates.length, 0);
  conn.send(catalog(PRE_READY_HOLD_MAX_FRAMES), (fate) => fates.push(`last:${fate}`));
  assert.equal(conn.heldFrameCount, PRE_READY_HOLD_MAX_FRAMES, "never more than the bound");
  assert.deepEqual(fates, ["0:dropped"], "the oldest droppable one, told at once");
  const full = traces.filter((trace) => trace.name === "daemon.connection.outbound_dropped" && trace.attrs?.reason === "pre_ready_hold_full");
  assert.deepEqual(full.map((trace) => [trace.attrs?.outbound_message_kind, trace.attrs?.message_count]), [["machine:runtime_models:catalog", 1]]);

  sendReady(conn);
  const frames = sentFrames(getWs());
  assert.equal(frames.length, PRE_READY_HOLD_MAX_FRAMES + 1);
  assert.deepEqual([frames[1]?.type, frames[1]?.seq], ["agent:deliver:ack", 1], "the carried ack survived, still first");
  assert.equal(frames[2]?.n, 1, "catalog 0 was the one dropped");
  assert.equal(frames.at(-1)?.n, PRE_READY_HOLD_MAX_FRAMES);
  assert.deepEqual(fates, ["0:dropped", "last:sent"]);
});

test("#185: full of carried frames only, the oldest carried one goes", async () => {
  const { conn, getWs } = makeConnection({});
  conn.connect();
  await waitForOpen();
  for (let seq = 1; seq <= PRE_READY_HOLD_MAX_FRAMES + 2; seq += 1) conn.send(ack(seq));
  assert.equal(conn.heldFrameCount, PRE_READY_HOLD_MAX_FRAMES);
  sendReady(conn);
  const seqs = sentFrames(getWs()).slice(1).map((frame) => frame.seq);
  assert.equal(seqs[0], 3);
  assert.equal(seqs.at(-1), PRE_READY_HOLD_MAX_FRAMES + 2);
});

test("#185: the hold is bounded by bytes too; a single frame over the bound is kept alone", async () => {
  const { conn, getWs } = makeConnection({});
  conn.connect();
  await waitForOpen();
  const big = (n: number) => ({ type: "machine:runtime_models:catalog", n, pad: "x".repeat(PRE_READY_HOLD_MAX_BYTES / 3) } as unknown as MachineToServerMessage);
  conn.send(big(1));
  conn.send(big(2));
  assert.equal(conn.heldFrameCount, 2);
  conn.send(big(3));
  assert.equal(conn.heldFrameCount, 2, "three would be over the byte bound: the oldest went");
  conn.send({ type: "machine:runtime_models:catalog", n: 4, pad: "x".repeat(PRE_READY_HOLD_MAX_BYTES + 1) } as unknown as MachineToServerMessage);
  assert.equal(conn.heldFrameCount, 1, "the oversized frame alone");
  sendReady(conn);
  assert.deepEqual(sentFrames(getWs()).map((frame) => frame.n ?? null), [null, 4]);
});

test("#185: a socket that closes before its ready keeps the carried frames for the next one and drops the rest, counted", async () => {
  const traces: Array<{ name: string; attrs?: Record<string, unknown> }> = [];
  const { conn, getAllWs } = makeConnection({ minReconnectDelayMs: 1, onTraceEvent: (name, attrs) => traces.push({ name, attrs }) });
  conn.connect();
  await waitForOpen();
  const fates: string[] = [];
  conn.send(ack(1));
  conn.send(catalog(1), (fate) => fates.push(fate));
  conn.send(upgradeDone());
  conn.send({ type: "machine:workers:snapshot", snapshot: {} } as unknown as MachineToServerMessage);
  getAllWs()[0]!.serverClose(1006);
  assert.deepEqual(fates, ["dropped"]);
  assert.equal(conn.heldFrameCount, 2);
  const closed = traces.filter((trace) => trace.name === "daemon.connection.outbound_dropped" && trace.attrs?.reason === "closed_before_ready");
  assert.deepEqual(closed.map((trace) => [trace.attrs?.outbound_message_kind, trace.attrs?.message_count]).sort(), [
    ["machine:runtime_models:catalog", 1], ["machine:workers:snapshot", 1],
  ]);
  assert.deepEqual(getAllWs()[0]!.sent, [], "nothing reached the closed socket");

  // No socket: a carried type is held; anything else is dropped as before.
  assert.equal(conn.send(ack(2)), "held");
  assert.equal(conn.send(catalog(2)), "dropped");

  await new Promise((resolve) => setTimeout(resolve, 30));
  const next = getAllWs()[1]!;
  assert.ok(next, "reconnected");
  assert.deepEqual(next.sent, [], "still held on the new socket until its ready");
  sendReady(conn);
  assert.deepEqual(sentFrames(next).map((frame) => [frame.type, frame.seq ?? null]), [
    ["ready", null],
    ["agent:deliver:ack", 1],
    ["computer:upgrade:done", null],
    ["agent:deliver:ack", 2],
  ]);
});

test("#185: a close after the ready finds nothing held; disconnect() drops what is held, counted", async () => {
  const traces: Array<{ name: string; attrs?: Record<string, unknown> }> = [];
  const { conn, getWs } = makeConnection({ onTraceEvent: (name, attrs) => traces.push({ name, attrs }) });
  conn.connect();
  await waitForOpen();
  const fates: string[] = [];
  conn.send(ack(1), (fate) => fates.push(fate));
  conn.send(catalog(1), (fate) => fates.push(fate));
  conn.disconnect();
  assert.deepEqual(fates, ["dropped", "dropped"], "the carried ones too: the daemon is stopping");
  assert.equal(conn.heldFrameCount, 0);
  const dropped = traces.filter((trace) => trace.name === "daemon.connection.outbound_dropped" && trace.attrs?.reason === "disconnect_requested");
  assert.equal(dropped.length, 2);
  assert.deepEqual(getWs().sent, []);
});

test("#185: the daemon's pre-ready list holds none of the latest-per-agent types and carries no allowed type", () => {
  for (const type of ["agent:status", "agent:activity", "agent:runtime:ready", "agent:credential:restored"] as const) {
    assert.equal(DAEMON_PRE_READY_ALLOWED_FRAME_TYPES.has(type), false, type);
  }
  for (const type of PRE_READY_CARRIED_FRAME_TYPES) assert.equal(DAEMON_PRE_READY_ALLOWED_FRAME_TYPES.has(type), false, type);
  assert.ok(DAEMON_PRE_READY_ALLOWED_FRAME_TYPES.has("ready"));
});

test("#185: a write that throws during the flush drops what was not written and tells its sender", async () => {
  const traces: Array<{ name: string; attrs?: Record<string, unknown> }> = [];
  const { conn, getWs } = makeConnection({ onTraceEvent: (name, attrs) => traces.push({ name, attrs }) });
  conn.connect();
  await waitForOpen();
  const fates: string[] = [];
  conn.send(catalog(1), (fate) => fates.push(`1:${fate}`));
  conn.send(catalog(2), (fate) => fates.push(`2:${fate}`));
  const ws = getWs();
  const realSend = ws.send.bind(ws);
  ws.send = (data: string) => {
    if ((JSON.parse(data) as { n?: number }).n === 2) throw new Error("EPIPE");
    realSend(data);
  };
  sendReady(conn);
  assert.deepEqual(sentFrames(ws).map((frame) => frame.n ?? null), [null, 1]);
  assert.deepEqual(fates.sort(), ["1:sent", "2:dropped"]);
  assert.ok(traces.some((trace) => trace.name === "daemon.connection.outbound_dropped" && trace.attrs?.reason === "flush_failed"));
  assert.equal(conn.heldFrameCount, 0);
});

test("#185: a write that throws mid-flush keeps the unwritten carried frames, in order, for the next socket; the rest is dropped and told", async () => {
  const traces: Array<{ name: string; attrs?: Record<string, unknown> }> = [];
  const { conn, getWs, getAllWs } = makeConnection({ minReconnectDelayMs: 1, onTraceEvent: (name, attrs) => traces.push({ name, attrs }) });
  conn.connect();
  await waitForOpen();
  const fates: string[] = [];
  const told = (label: string) => (fate: string) => fates.push(`${label}:${fate}`);
  conn.send(ack(1), told("ack1"));
  conn.send(catalog(1), told("catalog1"));
  conn.send(ack(2), told("ack2"));
  conn.send(catalog(2), told("catalog2"));
  conn.send(upgradeDone(), told("done"));
  conn.send(ack(3), told("ack3"));
  const first = getWs();
  const realSend = first.send.bind(first);
  first.send = (data: string) => {
    if ((JSON.parse(data) as { seq?: number }).seq === 2) throw new Error("EPIPE");
    realSend(data);
  };
  sendReady(conn);
  assert.deepEqual(sentFrames(first).map((frame) => [frame.type, frame.seq ?? frame.n ?? null]), [
    ["ready", null], ["agent:deliver:ack", 1], ["machine:runtime_models:catalog", 1],
  ]);
  assert.deepEqual(fates.sort(), ["ack1:sent", "catalog1:sent", "catalog2:dropped"], "the kept ones have not left yet");
  assert.equal(conn.heldFrameCount, 3);
  const failed = traces.filter((trace) => trace.name === "daemon.connection.outbound_dropped" && trace.attrs?.reason === "flush_failed");
  assert.deepEqual(failed.map((trace) => [trace.attrs?.outbound_message_kind, trace.attrs?.message_count]), [["machine:runtime_models:catalog", 1]]);

  first.serverClose(1006);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const next = getAllWs()[1]!;
  assert.ok(next, "reconnected");
  assert.deepEqual(next.sent, [], "held until the new socket's ready");
  fates.length = 0;
  sendReady(conn);
  assert.deepEqual(sentFrames(next).map((frame) => [frame.type, frame.seq ?? null]), [
    ["ready", null], ["agent:deliver:ack", 2], ["computer:upgrade:done", null], ["agent:deliver:ack", 3],
  ]);
  assert.deepEqual(fates, ["ack2:sent", "done:sent", "ack3:sent"]);
  assert.equal(conn.heldFrameCount, 0);
});

test("#185: after disconnect() a carried type is not held: there is no next socket", async () => {
  const { conn } = makeConnection({});
  conn.connect();
  await waitForOpen();
  conn.disconnect();
  assert.equal(conn.send(ack(1)), "dropped");
  assert.equal(conn.heldFrameCount, 0);
});
