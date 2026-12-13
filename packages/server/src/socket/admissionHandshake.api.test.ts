import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { WebSocket } from "ws";

import { reconnectAdmissionOccupancySeconds } from "../metrics";
import { createApiTest } from "../test/integration/apiTest";
import { seedThreadFixture } from "../routes/channels.api.fixtures";
import {
  __resetReconnectAdmissionForTests,
  type AdmissionRefusal,
  configureReconnectAdmission,
  setAdmissionRefusalSink,
  WEB_AUTH_CAP_MS,
  webAdmissionGate,
  webPendingHandshakeIpCount,
} from "../services/reconnectAdmission";

const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { io: clientIo } = requireWeb("socket.io-client");
const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

// Reconnect admission (#raft-botiverse-deployment:#304): while every web slot
// of this task is held by a recovering session, a new Engine.IO handshake is
// refused with 503 server_busy at the same point a draining task refuses it
// (drainHandshake.api.test.ts), and each admitted session gives its slot back
// when its recovery ends.

const ORIGIN_SECRET = "admission-test-origin-secret";
const originalOriginSecret = process.env.ORIGIN_VERIFY_HEADER_VALUES;

afterEach(() => {
  __resetReconnectAdmissionForTests();
  if (originalOriginSecret === undefined) delete process.env.ORIGIN_VERIFY_HEADER_VALUES;
  else process.env.ORIGIN_VERIFY_HEADER_VALUES = originalOriginSecret;
});

/** A request through our CloudFront (origin secret) from `ip`: the visitor's address is known (lib/requestIngress.ts). */
function viaCloudFront(ip: string): Record<string, string> {
  process.env.ORIGIN_VERIFY_HEADER_VALUES = ORIGIN_SECRET;
  return { "x-origin-verify": ORIGIN_SECRET, "cloudfront-viewer-address": `${ip}:443` };
}

/** A raw Engine.IO WebSocket handshake that never sends a Socket.IO CONNECT (so never authenticates). */
function upgrade(baseUrl: string, headers?: Record<string, string>): Promise<{ status: number; reason?: string; retryAfter?: string; ws?: WebSocket }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${baseUrl.replace("http", "ws")}/socket.io/?EIO=4&transport=websocket`, headers ? { headers } : undefined);
    const timer = setTimeout(() => { ws.terminate(); reject(new Error("ws upgrade timeout")); }, 4_000);
    ws.on("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      res.resume();
      ws.terminate();
      resolve({ status: res.statusCode ?? 0, reason: res.headers["slock-reason"] as string | undefined, retryAfter: res.headers["retry-after"] as string | undefined });
    });
    ws.on("open", () => { clearTimeout(timer); resolve({ status: 101, ws }); });
    ws.on("error", () => {});
  });
}

/** How many web slots were given back for `release`. */
async function releases(release: string): Promise<number> {
  const { values } = await reconnectAdmissionOccupancySeconds.get();
  return values
    .filter((v) => v.metricName?.endsWith("_count") && v.labels.kind === "web" && v.labels.release === release)
    .reduce((sum, v) => sum + v.value, 0);
}

async function until(condition: () => boolean, what: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function connectClient(baseUrl: string, auth: { token: string; serverId: string }, options: Record<string, unknown> = {}) {
  const socket = clientIo(baseUrl, { auth, transports: ["websocket"], autoConnect: false, reconnection: false, ...options });
  const connected = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no connect")), 4_000);
    socket.once("connect", () => { clearTimeout(timer); resolve(); });
  });
  socket.connect();
  return { socket, connected };
}

test("slots full: a new handshake gets 503 server_busy on polling and on WebSocket, an open session is untouched; the slot comes back after the session's sync:resume and its tail", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  configureReconnectAdmission({ webSlots: 1, daemonSlots: 0, webTailMs: 1_500 });
  const refusals: AdmissionRefusal[] = [];
  setAdmissionRefusalSink((refusal) => { refusals.push(refusal); });
  const gate = webAdmissionGate();

  const { socket, connected } = connectClient(app.baseUrl, { token: f.ownerToken, serverId: f.serverId });
  try {
    await connected;
    assert.equal(gate.inUse, 1, "the admitted session holds the slot");

    const polling = await fetch(`${app.baseUrl}/socket.io/?EIO=4&transport=polling`);
    assert.equal(polling.status, 503);
    assert.equal(polling.headers.get("retry-after"), "5");
    assert.equal(((await polling.json()) as { code?: string }).code, "server_busy");
    const refused = await upgrade(app.baseUrl);
    assert.deepEqual(refused, { status: 503, reason: "server_busy", retryAfter: "5" });
    assert.deepEqual(refusals, [
      { reason: "server_busy", source: "web", cause: "slots_full", slotsInUse: 1, slots: 1 },
      { reason: "server_busy", source: "web", cause: "slots_full", slotsInUse: 1, slots: 1 },
    ]);
    assert.equal(socket.connected, true, "a refusal never touches an open session");

    // A real resume: answered, then the slot is held through the tail.
    const answered = new Promise<void>((resolve) => socket.once("sync:resume:response", () => resolve()));
    socket.emit("sync:resume", { lastSeq: 1 });
    await answered;
    assert.equal(gate.inUse, 1, "still held during the tail");
    await until(() => gate.inUse === 0, "slot released after the tail");
    assert.equal(socket.connected, true, "the slot ends, the session does not");

    const admitted = await upgrade(app.baseUrl);
    assert.equal(admitted.status, 101, "a freed slot admits the next handshake");
    assert.equal(gate.inUse, 1);
    admitted.ws!.close();
    await until(() => gate.inUse === 0, "slot released when the transport closes");
  } finally {
    socket.disconnect();
  }
});

test("no leak: an early-returning sync:resume, a disconnect, and a handshake Engine.IO rejects after admission each give the slot back", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  configureReconnectAdmission({ webSlots: 2, daemonSlots: 0, webTailMs: 0 });
  const gate = webAdmissionGate();

  // sync:resume without a lastSeq returns early: still a settled resume.
  const early = connectClient(app.baseUrl, { token: f.ownerToken, serverId: f.serverId });
  await early.connected;
  // Disconnect before any resume.
  const gone = connectClient(app.baseUrl, { token: f.ownerToken, serverId: f.serverId });
  await gone.connected;
  assert.equal(gate.inUse, 2);
  try {
    early.socket.emit("sync:resume", { lastSeq: 0 });
    await until(() => gate.inUse === 1, "early-return resume released its slot");
    gone.socket.disconnect();
    await until(() => gate.inUse === 0, "disconnect released its slot");

    // Admitted by the middleware, then rejected by Engine.IO's own checks.
    const bad = await fetch(`${app.baseUrl}/socket.io/?EIO=4&transport=bogus`);
    assert.equal(bad.status, 400);
    await bad.text();
    assert.equal(gate.inUse, 0, "a handshake that never became a session holds nothing");
    assert.equal(gate.snapshot().admitted, 3);
  } finally {
    early.socket.disconnect();
    gone.socket.disconnect();
  }
  await until(() => gate.inUse === 0, "every slot back");
});

test("socket.io-client treats a busy refusal as a failed connect and keeps backing off, then connects once a slot frees", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  configureReconnectAdmission({ webSlots: 1, daemonSlots: 0, webTailMs: 0 });
  const gate = webAdmissionGate();
  const blocker = gate.tryAcquire()!;
  let serverConnections = 0;
  const onServerConnection = () => { serverConnections += 1; };
  app.io.on("connection", onServerConnection);
  const socket = clientIo(app.baseUrl, {
    auth: { token: f.ownerToken, serverId: f.serverId },
    transports: ["websocket"],
    autoConnect: false,
    reconnectionDelay: 10,
    reconnectionDelayMax: 50,
    randomizationFactor: 0,
  });
  let connects = 0;
  let connectErrors = 0;
  let reconnectAttempts = 0;
  socket.on("connect", () => { connects += 1; });
  socket.on("connect_error", () => { connectErrors += 1; });
  socket.io.on("reconnect_attempt", () => { reconnectAttempts += 1; });
  try {
    socket.connect();
    await until(() => reconnectAttempts >= 4, "several reconnect attempts");
    assert.ok(connectErrors >= reconnectAttempts, `every attempt fails at the handshake (${connectErrors} errors, ${reconnectAttempts} attempts)`);
    assert.equal(connects, 0, "no attempt reaches connected, so the client backoff never resets");
    assert.equal(serverConnections, 0);

    blocker.release("recovered");
    await until(() => connects === 1, "connected once a slot is free");
    assert.equal(gate.inUse, 1);
  } finally {
    socket.disconnect();
    app.io.off("connection", onServerConnection);
  }
  await until(() => gate.inUse === 0, "the session's slot is back after it disconnects");
});

// Handshakes that never authenticate (Tenny, #raft-botiverse-deployment:#304):
// the slot is taken at the Engine.IO handshake, before Socket.IO auth, so
// such handshakes must not keep authenticated clients out. The auth cap test
// runs on the production constant (3 s), not a shortened one, on purpose.

test("a handshake that never authenticates keeps an authenticated client out for at most the auth cap", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  configureReconnectAdmission({ webSlots: 1, daemonSlots: 0, webTailMs: 0 });
  const gate = webAdmissionGate();
  const idle = await upgrade(app.baseUrl, viaCloudFront("203.0.113.7"));
  assert.equal(idle.status, 101, "admitted, and never sends a CONNECT");
  const heldSince = Date.now();
  assert.equal(gate.inUse, 1);
  const socket = clientIo(app.baseUrl, {
    auth: { token: f.ownerToken, serverId: f.serverId },
    transports: ["websocket"],
    autoConnect: false,
    extraHeaders: viaCloudFront("198.51.100.2"),
    reconnectionDelay: 50,
    reconnectionDelayMax: 100,
    randomizationFactor: 0,
  });
  let connectErrors = 0;
  socket.on("connect_error", () => { connectErrors += 1; });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("never connected")), WEB_AUTH_CAP_MS + 2_000);
      socket.once("connect", () => { clearTimeout(timer); resolve(); });
      socket.connect();
    });
    const waited = Date.now() - heldSince;
    assert.ok(connectErrors >= 1, "refused while the idle handshake held the slot");
    assert.ok(waited <= WEB_AUTH_CAP_MS + 1_000, `in within the auth cap (${waited} ms)`);
    assert.equal(idle.ws!.readyState, WebSocket.OPEN, "the idle connection is not closed, only its slot is gone");
    assert.equal(gate.inUse, 1, "the authenticated session holds the slot now");
  } finally {
    socket.disconnect();
    idle.ws!.close();
  }
  await until(() => gate.inUse === 0, "every slot back");
});

test("one client IP holds at most its limit of slots for handshakes not yet authenticated (here 1); other IPs still get in", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  configureReconnectAdmission({ webSlots: 3, daemonSlots: 0, webTailMs: 0, webPendingPerIp: 1 });
  const refusals: AdmissionRefusal[] = [];
  setAdmissionRefusalSink((refusal) => { refusals.push(refusal); });
  const gate = webAdmissionGate();
  const first = await upgrade(app.baseUrl, viaCloudFront("203.0.113.7"));
  const second = await upgrade(app.baseUrl, viaCloudFront("203.0.113.7"));
  const third = await upgrade(app.baseUrl, viaCloudFront("203.0.113.7"));
  assert.equal(first.status, 101);
  assert.deepEqual([second.status, second.reason, third.status, third.reason], [503, "server_busy", 503, "server_busy"]);
  assert.deepEqual(refusals.map((refusal) => refusal.cause), ["ip_pending", "ip_pending"]);
  assert.equal(gate.inUse, 1);
  const { socket, connected } = connectClient(app.baseUrl, { token: f.ownerToken, serverId: f.serverId }, { extraHeaders: viaCloudFront("198.51.100.2") });
  try {
    await connected;
    assert.equal(gate.inUse, 2, "another IP is admitted at its first attempt");
    assert.equal(webPendingHandshakeIpCount(), 1, "only the idle IP is still pending: the session authenticated");
  } finally {
    socket.disconnect();
    first.ws!.close();
  }
  await until(() => gate.inUse === 0, "every slot back");
});

test("while the visitor's address is unknown (no origin secret: a shared edge address), the per-IP limit does not apply", async ({ app }) => {
  configureReconnectAdmission({ webSlots: 3, daemonSlots: 0, webTailMs: 0, webPendingPerIp: 1 });
  const gate = webAdmissionGate();
  // Two visitors behind one CloudFront edge, as production without its origin secret sees them.
  const first = await upgrade(app.baseUrl, { "x-forwarded-for": "198.51.100.200", "cloudfront-viewer-address": "203.0.113.7:443" });
  const second = await upgrade(app.baseUrl, { "x-forwarded-for": "198.51.100.200", "cloudfront-viewer-address": "203.0.113.8:443" });
  try {
    assert.deepEqual([first.status, second.status], [101, 101]);
    assert.equal(gate.inUse, 2);
    assert.equal(webPendingHandshakeIpCount(), 0, "no per-IP entry for an edge address");
  } finally {
    first.ws?.close();
    second.ws?.close();
  }
  await until(() => gate.inUse === 0, "every slot back");
});

test("the auth middleware refusing the socket gives its slot back at once", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  configureReconnectAdmission({ webSlots: 1, daemonSlots: 0, webTailMs: 0 });
  const gate = webAdmissionGate();
  for (const token of ["not-a-jwt", ""]) {
    const refused = clientIo(app.baseUrl, { auth: { token, serverId: f.serverId }, transports: ["websocket"], autoConnect: false, reconnection: false });
    const error = new Promise<Error>((resolve) => refused.once("connect_error", resolve));
    refused.connect();
    try {
      const before = await releases("auth_refused");
      assert.match((await error).message, /Authentication required|Invalid or expired token/);
      await until(() => gate.inUse === 0, "slot back at the refusal", 500);
      assert.equal(await releases("auth_refused"), before + 1, "given back by the refusal, not by the transport closing");
    } finally {
      refused.disconnect();
    }
  }
  const { socket, connected } = connectClient(app.baseUrl, { token: f.ownerToken, serverId: f.serverId });
  try {
    await connected;
    assert.equal(gate.inUse, 1, "the next client takes the slot");
  } finally {
    socket.disconnect();
  }
  await until(() => gate.inUse === 0, "every slot back");
});

test("gate off (default): every handshake is admitted and nothing is counted", async ({ app }) => {
  const f = await seedThreadFixture(app.baseUrl);
  const sockets = [0, 1, 2].map(() => connectClient(app.baseUrl, { token: f.ownerToken, serverId: f.serverId }));
  try {
    await Promise.all(sockets.map((s) => s.connected));
    assert.equal(webAdmissionGate().enabled, false);
    assert.deepEqual(webAdmissionGate().snapshot(), { slots: 0, inUse: 0, waiting: 0, admitted: 0, refused: 0, fallbackTimeouts: 0 });
  } finally {
    for (const s of sockets) s.socket.disconnect();
  }
});
