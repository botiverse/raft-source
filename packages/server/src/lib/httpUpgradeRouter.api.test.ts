// End-to-end tests for Raft's single authoritative HTTP Upgrade router (#wg-live:#67):
// - Socket.IO runs with `destroyUpgrade: false` and only receives `/socket.io/*`.
// - `/daemon/connect` and `/api/voice/live/v1/stream` survive >1 s pre-upgrade work.
// - Unknown upgrade paths immediately reject with 404 Not Found (no timer hang).
// - Each async upgrade path enforces its own pre-upgrade timeout and cleans up late work
//   (cancels late voiceLive tickets so zero slots leak; never double-ends daemon auth spans
//   or registers timed-out machine sockets).
// - GA ingress listener forwards upgrades through the exact same single dispatcher.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { wsDialer } from "@holtjs/live/server/node";
import type { WsDialer } from "@holtjs/live/server/core";
import { dbTest as test } from "../test/integration/dbTest";
import { getDb } from "../db/index";
import { servers, users } from "../db/schema";
import { createApp, webCorsOptions } from "../app";
import { __resetDrainStateForTests } from "../services/drainState";
import { __resetMachineConnectRateLimitForTests } from "../services/machineConnectRateLimit";
import { __resetReconnectAdmissionForTests } from "../services/reconnectAdmission";
import { createRaftVoiceLiveCore } from "../services/voiceLive/core";
import { createMemoryVoiceLiveStore } from "../services/voiceLive/store";
import { createVoiceLiveStreamUpgradeHandler } from "../routes/voiceLive";
import { createMachineWebSocketUpgradeHandler } from "../routes/daemon";
import { setupSocket } from "../socket/index";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import type { Tracer } from "@botiverse/raft-shared";
import { createGaIngressListener } from "./gaIngressListener";
import {
  captureServerUpgradeListeners,
  mountServerUpgradeRouter,
} from "./httpUpgradeRouter";

interface CapturedSpan {
  name: string;
  endCalls: number;
  endStatus?: string;
  endAttrs?: Record<string, unknown>;
}

function createSpanRecorder(): { spans: CapturedSpan[]; tracer: Tracer } {
  const spans: CapturedSpan[] = [];
  const tracer = {
    startSpan(name: string) {
      const entry: CapturedSpan = { name, endCalls: 0 };
      spans.push(entry);
      return {
        context: { traceId: "0123456789abcdef0123456789abcdef", spanId: "0123456789abcdef", parentSpanId: null, traceFlags: "01" },
        addEvent() {},
        end(status?: string, opts?: { attrs?: Record<string, unknown> }) {
          entry.endCalls += 1;
          entry.endStatus = status;
          entry.endAttrs = opts?.attrs;
        },
      };
    },
    emitEvent() {},
  } as unknown as Tracer;
  return { spans, tracer };
}

async function seedServerAndUser() {
  const db = getDb();
  const userId = randomUUID();
  const serverId = randomUUID();
  await db.insert(users).values({
    id: userId,
    name: `upgr-u-${userId.slice(0, 8)}`,
    email: `upgr-${userId.slice(0, 8)}@example.test`,
    passwordHash: "unused",
    emailVerified: true,
  });
  await db.insert(servers).values({
    id: serverId,
    name: "Upgrade Router Test Server",
    slug: `upgr-${serverId.slice(0, 8)}`,
    ownerId: userId,
  });
  return { serverId, userId };
}

async function startMockSonioxServer() {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const { port } = wss.address() as AddressInfo;
  wss.on("connection", (ws) => {
    ws.on("message", (data, isBinary) => {
      if (!isBinary && data.toString("utf8") === "") {
        ws.send(JSON.stringify({ tokens: [{ text: "ok", is_final: true }], finished: true }));
        ws.close(1000, "done");
      }
    });
  });
  return {
    url: `ws://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => {
      for (const client of wss.clients) client.terminate();
      wss.close(() => resolve());
    }),
  };
}

function redirectDialerTo(targetUrl: string): WsDialer {
  const base = wsDialer(WebSocket);
  return (_url, headers, timeoutMs) => base(targetUrl, headers, timeoutMs);
}

function expectHttpUpgradeRejection(
  url: string,
  options?: { headers?: Record<string, string> },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string; elapsedMs: number }> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    let settled = false;
    const finish = (v: { status: number; headers: http.IncomingHttpHeaders; body: string; elapsedMs: number }) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    ws.once("open", () => {
      ws.terminate();
      reject(new Error(`expected HTTP rejection for ${url}, but upgrade succeeded`));
    });
    ws.once("unexpected-response", (_req, res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        ws.terminate();
        finish({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
          elapsedMs: Date.now() - startedAt,
        });
      });
    });
    ws.once("error", (err) => {
      if (!settled) reject(err);
    });
  });
}

function sendRawUpgrade(port: number, rawRequestTarget: string): Promise<{ statusLine: string; elapsedMs: number }> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => {
      sock.write(
        `GET ${rawRequestTarget} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${port}\r\n`
        + `Connection: Upgrade\r\n`
        + `Upgrade: websocket\r\n`
        + `Sec-WebSocket-Version: 13\r\n`
        + `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
      );
    });
    let buf = "";
    sock.on("data", (chunk) => { buf += chunk.toString("utf8"); });
    sock.on("end", () => resolve({ statusLine: buf.split("\r\n")[0] ?? "", elapsedMs: Date.now() - startedAt }));
    sock.on("close", () => resolve({ statusLine: buf.split("\r\n")[0] ?? "", elapsedMs: Date.now() - startedAt }));
    sock.on("error", reject);
  });
}

test("single upgrade router isolates Socket.IO, allows >1s upgrades on voiceLive & daemon, rejects unknown paths immediately with 404, and forwards GA upgrades", async ({ db }) => {
  void db;
  __resetDrainStateForTests();
  __resetMachineConnectRateLimitForTests();
  __resetReconnectAdmissionForTests();

  const { serverId, userId } = await seedServerAndUser();
  const mockSoniox = await startMockSonioxServer();
  const runtime = createRaftVoiceLiveCore({
    env: {
      JWT_SECRET: "test-jwt-secret-at-least-32-chars-long",
      SONIOX_API_KEY: "snx_test_dummy_key_12345",
      SONIOX_REGION: "jp",
    },
    store: createMemoryVoiceLiveStore({ getDatabase: () => getDb() }),
    dial: redirectDialerTo(mockSoniox.url),
  });
  assert.ok(runtime);

  let voicePrepareDelayMs = 0;
  const controlledCore = {
    ...runtime.core,
    async prepareStream(init: Parameters<typeof runtime.core.prepareStream>[0]) {
      if (voicePrepareDelayMs > 0) {
        await new Promise((r) => setTimeout(r, voicePrepareDelayMs));
      }
      return runtime.core.prepareStream(init);
    },
  };

  let registeredMachines = 0;
  const mockOrchestrator = {
    registerMachine: async () => { registeredMachines += 1; },
    handleMachineMessage: async () => {},
    handleMachineDisconnect: async () => {},
    isParkedRefusedSocket: () => false,
  } as unknown as AgentOrchestrator;

  const { spans, tracer } = createSpanRecorder();
  const fakeMachine = {
    id: randomUUID(),
    serverId,
    name: "Slow Auth Machine",
    daemonVersion: "1.55.0",
    computerVersion: "1.55.0",
    lastRefusedAt: null,
  };

  let daemonAuthDelayMs = 0;
  const machineUpgrade = createMachineWebSocketUpgradeHandler(mockOrchestrator, tracer, {
    preUpgradeTimeoutMs: 5_000,
    resolveAuth: async () => {
      if (daemonAuthDelayMs > 0) {
        await new Promise((r) => setTimeout(r, daemonAuthDelayMs));
      }
      return {
        outcome: "accepted",
        principalKind: "computer",
        machine: fakeMachine as never,
      };
    },
  });
  const voiceLiveUpgrade = createVoiceLiveStreamUpgradeHandler({
    getCore: () => controlledCore,
    preUpgradeTimeoutMs: 5_000,
  });

  const app = createApp({ voiceLiveCore: () => controlledCore });
  const server = http.createServer(app);
  const { result: io, upgradeListeners: socketIoUpgradeListeners } = captureServerUpgradeListeners(
    server,
    () => setupSocket(server, webCorsOptions()),
  );
  assert.equal(server.listeners("upgrade").length, 0, "Socket.IO upgrade listeners must be detached before mounting router");
  const detachRouter = mountServerUpgradeRouter(server, {
    socketIoListeners: socketIoUpgradeListeners,
    machineHandler: machineUpgrade.handleUpgrade,
    voiceLiveHandler: voiceLiveUpgrade.handleUpgrade,
  });
  assert.equal(server.listeners("upgrade").length, 1, "server must have exactly one authoritative upgrade listener");

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const primaryPort = (server.address() as AddressInfo).port;

  // Also test GA ingress listener forwarding through the exact same single router.
  const gaConfigPort = primaryPort === 65535 ? 65534 : primaryPort + 1;
  const ga = createGaIngressListener(server, primaryPort, { GA_INGRESS_LOCAL_PORT: String(gaConfigPort) });
  assert.ok(ga);
  await new Promise<void>((resolve) => ga.server.listen(0, "127.0.0.1", resolve));
  const gaPort = (ga.server.address() as AddressInfo).port;

  try {
    // 1. Unknown upgrade paths reject immediately with 404 (no 1s/10s timer) on BOTH primary & GA ports.
    const unknownPrimary = await expectHttpUpgradeRejection(`ws://127.0.0.1:${primaryPort}/ws/does-not-exist`);
    assert.equal(unknownPrimary.status, 404);
    assert.ok(unknownPrimary.elapsedMs < 400, `unknown path took too long: ${unknownPrimary.elapsedMs}ms`);

    const unknownGa = await expectHttpUpgradeRejection(`ws://127.0.0.1:${gaPort}/api/voice/live/v2/stream`);
    assert.equal(unknownGa.status, 404);
    assert.ok(unknownGa.elapsedMs < 400, `GA unknown path took too long: ${unknownGa.elapsedMs}ms`);

    // Protocol-relative target rejected immediately with 400.
    const malformed = await sendRawUpgrade(primaryPort, "//evil.example/daemon/connect");
    assert.match(malformed.statusLine, /^HTTP\/1\.1 400\b/);

    // 2. Socket.IO `/socket.io/` upgrades cleanly through the single router.
    const sioWs = new WebSocket(`ws://127.0.0.1:${primaryPort}/socket.io/?EIO=4&transport=websocket`);
    const firstSioFrame = await new Promise<string>((resolve, reject) => {
      sioWs.once("message", (d) => resolve(d.toString("utf8")));
      sioWs.once("error", reject);
    });
    assert.ok(firstSioFrame.startsWith("0{"), `expected Engine.IO open packet, got: ${firstSioFrame}`);
    sioWs.close();

    // 3. VoiceLive `/api/voice/live/v1/stream` survives >1 s pre-upgrade admission (1,250 ms > old 1,000 ms Engine.IO timer).
    voicePrepareDelayMs = 1_250;
    const permit = await runtime.core.issuePermit({
      sub: userId,
      scope: serverId,
      maxMs: 60_000,
      dailyLimitS: 3_600,
    });
    assert.equal(permit.ok, true);
    if (!permit.ok) return;

    const voiceStart = Date.now();
    const voiceWs = new WebSocket(`ws://127.0.0.1:${primaryPort}/api/voice/live/v1/stream`, {
      headers: { Authorization: `Bearer ${permit.permit}` },
    });
    await new Promise<void>((resolve, reject) => {
      voiceWs.once("open", resolve);
      voiceWs.once("error", reject);
      voiceWs.once("close", (code) => reject(new Error(`voiceLive closed before open: ${code}`)));
    });
    assert.ok(Date.now() - voiceStart >= 1_150, "voiceLive must have waited >1 s before 101");
    const voiceReady = new Promise<void>((resolve) => {
      voiceWs.on("message", (raw) => {
        if ((JSON.parse(raw.toString()) as { deck?: string }).deck === "ready") resolve();
      });
    });
    voiceWs.send(JSON.stringify({ deck: "start", v: 2, sample_rate: 16000, mode: "hold", codec: "pcm16" }));
    await voiceReady;
    const voiceClosed = new Promise<number>((resolve) => voiceWs.once("close", (code) => resolve(code)));
    voiceWs.send(Buffer.alloc(3200));
    voiceWs.send(JSON.stringify({ deck: "stop" }));
    assert.equal(await voiceClosed, 1000);

    // 4. GA ingress port cleanly forwards `/api/voice/live/v1/stream` upgrades.
    voicePrepareDelayMs = 0;
    const gaPermit = await runtime.core.issuePermit({
      sub: userId,
      scope: serverId,
      maxMs: 60_000,
      dailyLimitS: 3_600,
    });
    assert.equal(gaPermit.ok, true);
    if (!gaPermit.ok) return;
    const gaVoiceWs = new WebSocket(`ws://127.0.0.1:${gaPort}/api/voice/live/v1/stream`, {
      headers: { Authorization: `Bearer ${gaPermit.permit}` },
    });
    await new Promise<void>((resolve, reject) => {
      gaVoiceWs.once("open", resolve);
      gaVoiceWs.once("error", reject);
    });
    gaVoiceWs.close();

    // 5. Machine `/daemon/connect` survives >1 s pre-upgrade auth (1,250 ms > old 1,000 ms Engine.IO timer).
    daemonAuthDelayMs = 1_250;
    const daemonStart = Date.now();
    const daemonWs = new WebSocket(`ws://127.0.0.1:${primaryPort}/daemon/connect`, {
      headers: { Authorization: "Bearer sk_computer_slow_test_key" },
    });
    await new Promise<void>((resolve, reject) => {
      daemonWs.once("open", resolve);
      daemonWs.once("error", reject);
      daemonWs.once("close", (code) => reject(new Error(`daemon closed before open: ${code}`)));
    });
    assert.ok(Date.now() - daemonStart >= 1_150, "daemon must have waited >1 s before 101");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(registeredMachines, 1);
    const acceptSpan = spans.find((s) => s.name === "server.daemon.connect.auth");
    assert.equal(acceptSpan?.endCalls, 1);
    assert.equal(acceptSpan?.endAttrs?.outcome, "accepted");
    daemonWs.close();
  } finally {
    detachRouter();
    machineUpgrade.close();
    voiceLiveUpgrade.close();
    await new Promise<void>((resolve) => ga.server.close(() => resolve()));
    await new Promise<void>((resolve) => io.close(() => resolve()));
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await runtime.destroy();
    await mockSoniox.close();
  }
});

test("hung pre-upgrade handshakes hit each path's own timeout and release late tickets/spans cleanly", async ({ db }) => {
  void db;
  __resetDrainStateForTests();
  __resetMachineConnectRateLimitForTests();
  __resetReconnectAdmissionForTests();

  const { serverId, userId } = await seedServerAndUser();
  const mockSoniox = await startMockSonioxServer();
  const runtime = createRaftVoiceLiveCore({
    env: {
      JWT_SECRET: "test-jwt-secret-at-least-32-chars-long",
      SONIOX_API_KEY: "snx_test_dummy_key_12345",
      SONIOX_REGION: "jp",
    },
    store: createMemoryVoiceLiveStore({ getDatabase: () => getDb() }),
    dial: redirectDialerTo(mockSoniox.url),
  });
  assert.ok(runtime);

  const voiceGate: { release: (() => void) | null } = { release: null };
  let hangNextVoice = true;
  const hungCore = {
    ...runtime.core,
    async prepareStream(init: Parameters<typeof runtime.core.prepareStream>[0]) {
      const admission = await runtime.core.prepareStream(init);
      if (hangNextVoice) {
        hangNextVoice = false;
        await new Promise<void>((resolve) => { voiceGate.release = resolve; });
      }
      return admission;
    },
  };

  const daemonGate: { release: (() => void) | null } = { release: null };
  let registeredAfterTimeout = 0;
  const mockOrchestrator = {
    registerMachine: async () => { registeredAfterTimeout += 1; },
    handleMachineMessage: async () => {},
    handleMachineDisconnect: async () => {},
    isParkedRefusedSocket: () => false,
  } as unknown as AgentOrchestrator;
  const { spans, tracer } = createSpanRecorder();

  const machineUpgrade = createMachineWebSocketUpgradeHandler(mockOrchestrator, tracer, {
    preUpgradeTimeoutMs: 150,
    resolveAuth: async () => {
      await new Promise<void>((resolve) => { daemonGate.release = resolve; });
      return {
        outcome: "accepted",
        principalKind: "computer",
        machine: {
          id: randomUUID(),
          serverId,
          name: "Timed Out Machine",
          daemonVersion: "1.55.0",
          computerVersion: "1.55.0",
          lastRefusedAt: null,
        } as never,
      };
    },
  });
  const voiceLiveUpgrade = createVoiceLiveStreamUpgradeHandler({
    getCore: () => hungCore,
    preUpgradeTimeoutMs: 150,
  });

  const app = createApp({ voiceLiveCore: () => hungCore });
  const server = http.createServer(app);
  const { result: io, upgradeListeners: socketIoUpgradeListeners } = captureServerUpgradeListeners(
    server,
    () => setupSocket(server, webCorsOptions()),
  );
  const detachRouter = mountServerUpgradeRouter(server, {
    socketIoListeners: socketIoUpgradeListeners,
    machineHandler: machineUpgrade.handleUpgrade,
    voiceLiveHandler: voiceLiveUpgrade.handleUpgrade,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  try {
    // 1. Hung voiceLive pre-upgrade times out at 150 ms with 503 E_UNAVAILABLE, and late resolution cancels its ticket!
    const ruPermit = await runtime.core.issuePermit({
      sub: userId,
      scope: serverId,
      maxMs: 60_000,
      dailyLimitS: 3_600,
      reusable: true,
    });
    assert.equal(ruPermit.ok, true);
    if (!ruPermit.ok) return;

    const voiceTimeout = await expectHttpUpgradeRejection(`ws://127.0.0.1:${port}/api/voice/live/v1/stream`, {
      headers: { Authorization: `Bearer ${ruPermit.permit}` },
    });
    assert.equal(voiceTimeout.status, 503);
    assert.equal((JSON.parse(voiceTimeout.body) as { error: { code: string } }).error.code, "E_UNAVAILABLE");
    assert.ok(voiceTimeout.elapsedMs >= 120 && voiceTimeout.elapsedMs < 800, `unexpected voice timeout duration: ${voiceTimeout.elapsedMs}ms`);

    // Now resolve the hung prepareStream (which already acquired 1 reusable slot!) and verify cancelTicket frees it.
    assert.ok(voiceGate.release, "expected hung prepareStream promise to be pending");
    voiceGate.release();
    await new Promise((r) => setTimeout(r, 30));

    // All 3 reusable slots must be free (if cancelTicket had been missed, the 3rd socket would 429!).
    const sockets: WebSocket[] = [];
    for (let i = 0; i < 3; i++) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/voice/live/v1/stream`, {
        headers: { Authorization: `Bearer ${ruPermit.permit}` },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      sockets.push(ws);
    }
    for (const ws of sockets) ws.close();

    // 2. Hung daemon pre-upgrade times out at 150 ms with 503 handshake_timeout, ends span ONCE, and ignores late auth.
    const daemonTimeout = await expectHttpUpgradeRejection(`ws://127.0.0.1:${port}/daemon/connect`, {
      headers: { Authorization: "Bearer sk_computer_hung_test_key" },
    });
    assert.equal(daemonTimeout.status, 503);
    assert.equal(daemonTimeout.headers["slock-reason"], "handshake_timeout");
    assert.ok(daemonTimeout.elapsedMs >= 120 && daemonTimeout.elapsedMs < 800, `unexpected daemon timeout duration: ${daemonTimeout.elapsedMs}ms`);

    assert.ok(daemonGate.release, "expected hung daemon auth promise to be pending");
    daemonGate.release();
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(registeredAfterTimeout, 0, "timed-out daemon handshake must never register a machine");
    const timeoutSpan = spans.find((s) => s.name === "server.daemon.connect.auth");
    assert.equal(timeoutSpan?.endCalls, 1, "auth span must end exactly once even after late resolveAuth");
    assert.equal(timeoutSpan?.endStatus, "error");
    assert.equal(timeoutSpan?.endAttrs?.reason, "handshake_timeout");
  } finally {
    detachRouter();
    machineUpgrade.close();
    voiceLiveUpgrade.close();
    await new Promise<void>((resolve) => io.close(() => resolve()));
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await runtime.destroy();
    await mockSoniox.close();
  }
});
