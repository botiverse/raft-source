// End-to-end tests for Raft-internal voice dictation runtime & routes (#wg-live:#67):
// - GET /api/voice/live/health (unauthenticated codec/readiness probe)
// - GET /api/voice/live/v1/stream (pre-upgrade HTTP refusals, subprotocol echo,
//   cancelTicket on malformed upgrade, real worker-thread Opus decode, Soniox 429 -> busy/4009,
//   PG quota settlement, privacy-pinned telemetry, and two-tier ECS drain).
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { OPUS_FRAMES_CONTENT_TYPE, packOpusFrames } from "@holtjs/live/opus";
import { wsDialer } from "@holtjs/live/server/node";
import type { LiveEvent, WsDialer } from "@holtjs/live/server/core";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { eq } from "drizzle-orm";
import { dbTest as test } from "../test/integration/dbTest";
import { getDb } from "../db/index";
import { servers, users, voiceDictationQuotaBuckets, voiceDictationSettlements } from "../db/schema";
import { createApp } from "../app";
import { voiceLiveEventsTotal } from "../metrics";
import { __resetDrainStateForTests, markDraining } from "../services/drainState";
import { createRaftVoiceLiveCore, type RaftVoiceLiveRuntime } from "../services/voiceLive/core";
import { createMemoryVoiceLiveStore } from "../services/voiceLive/store";
import { VOICE_DICTATION_SUMMARY_ALLOWED_KEYS, VOICE_DICTATION_SUMMARY_EVENT } from "../services/voiceLive/summary";
import { setupVoiceLiveStreamWebSocket } from "./voiceLive";

// Valid RFC 6716 20ms mono silent CELT frame: decodes to 320 PCM16 samples (640 bytes) at 16 kHz.
const SILENT_OPUS_20MS = Uint8Array.from([0xf8, 0xff, 0xfe]);

async function seedServerAndUser() {
  const db = getDb();
  const userId = randomUUID();
  const serverId = randomUUID();
  await db.insert(users).values({
    id: userId,
    name: `vlapi-u-${userId.slice(0, 8)}`,
    email: `vlapi-${userId.slice(0, 8)}@example.test`,
    passwordHash: "unused",
    emailVerified: true,
  });
  await db.insert(servers).values({
    id: serverId,
    name: "Voice Live API Test Server",
    slug: `vlapi-${serverId.slice(0, 8)}`,
    ownerId: userId,
  });
  return { serverId, userId };
}

interface MockSonioxServer {
  url: string;
  receivedPcmBytes: number;
  lastStartPayload: Record<string, unknown> | null;
  setBehavior(behavior: "normal" | "rate_limited"): void;
  setTranscript(text: string): void;
  close(): Promise<void>;
}

async function startMockSonioxServer(): Promise<MockSonioxServer> {
  let behavior: "normal" | "rate_limited" = "normal";
  let transcript = "你好 Raft";
  let receivedPcmBytes = 0;
  let lastStartPayload: Record<string, unknown> | null = null;
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const { port } = wss.address() as AddressInfo;

  wss.on("connection", (ws) => {
    let sawConfig = false;
    ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
        if (!sawConfig) {
          sawConfig = true;
          try {
            lastStartPayload = JSON.parse(text) as Record<string, unknown>;
          } catch {
            lastStartPayload = null;
          }
          if (behavior === "rate_limited") {
            ws.send(JSON.stringify({
              error_code: 429,
              error_type: "rate_limit_exceeded",
              error_message: "Concurrent stream quota exceeded",
            }));
            ws.close(1008, "rate_limited");
            return;
          }
          // Empty tokens message signals ready to Soniox client.
          ws.send(JSON.stringify({ tokens: [] }));
          return;
        }
        // Empty text frame is Soniox's end-of-audio marker.
        if (text === "") {
          ws.send(JSON.stringify({
            tokens: [{ text: transcript, is_final: true }],
            finished: true,
          }));
          ws.close(1000, "done");
        }
        return;
      }
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      receivedPcmBytes += chunk.byteLength;
      if (receivedPcmBytes > 0 && behavior === "normal") {
        ws.send(JSON.stringify({
          tokens: [{ text: "你好", is_final: false }],
        }));
      }
    });
  });

  return {
    url: `ws://127.0.0.1:${port}`,
    get receivedPcmBytes() { return receivedPcmBytes; },
    get lastStartPayload() { return lastStartPayload; },
    setBehavior(next) { behavior = next; },
    setTranscript(next) { transcript = next; },
    close: () => new Promise<void>((resolve) => {
      for (const client of wss.clients) client.terminate();
      wss.close(() => resolve());
    }),
  };
}

function redirectDialerTo(localUrl: string): WsDialer {
  const realDial = wsDialer(WebSocket as unknown as Parameters<typeof wsDialer>[0]);
  return (_upstreamUrl, headers, opts) => realDial(localUrl, headers, opts);
}

interface StartedVoiceServer {
  httpOrigin: string;
  wsOrigin: string;
  port: number;
  close(): Promise<void>;
}

async function startVoiceLiveTestServer(getRuntime: () => RaftVoiceLiveRuntime | null): Promise<StartedVoiceServer> {
  const app = createApp({
    voiceLiveCore: () => getRuntime()?.core ?? null,
  });
  const server = http.createServer(app);
  const wsHandle = setupVoiceLiveStreamWebSocket(server, {
    getCore: () => getRuntime()?.core ?? null,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    httpOrigin: `http://127.0.0.1:${port}`,
    wsOrigin: `ws://127.0.0.1:${port}`,
    port,
    close: async () => {
      wsHandle.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function connectExpectHttpRejection(
  wsUrl: string,
  opts?: { headers?: Record<string, string>; protocols?: string[] },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const ws = opts?.protocols
      ? new WebSocket(wsUrl, opts.protocols, { headers: opts.headers })
      : new WebSocket(wsUrl, { headers: opts?.headers });
    ws.once("open", () => {
      ws.terminate();
      reject(new Error("expected HTTP rejection before 101, but WebSocket upgraded"));
    });
    ws.once("unexpected-response", (_req, res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    ws.once("error", (err) => {
      // `ws` emits error right after unexpected-response if unhandled; ignore once handled.
      void err;
    });
  });
}

test("GET /api/voice/live/health reports unauthenticated codec/readiness state and isolates unknown subpaths", async ({ db }) => {
  void db;
  __resetDrainStateForTests();
  let runtime: RaftVoiceLiveRuntime | null = null;
  const srv = await startVoiceLiveTestServer(() => runtime);

  try {
    // 1. No runtime -> 503 with codecs advertised, no auth required.
    const r0 = await fetch(`${srv.httpOrigin}/api/voice/live/health`);
    assert.equal(r0.status, 503);
    assert.equal(r0.headers.get("cache-control"), "no-store");
    assert.deepEqual(await r0.json(), {
      ok: false,
      codecs: ["pcm16", "opus"],
      streams: [],
      dictation: [2],
    });

    // 2. Runtime without SONIOX_API_KEY -> 503 ok:false.
    runtime = createRaftVoiceLiveCore({
      env: { JWT_SECRET: "test-jwt-secret-at-least-32-chars-long" },
      store: createMemoryVoiceLiveStore({ getDatabase: () => getDb() }),
    });
    assert.ok(runtime);
    assert.equal(runtime.configured, false);
    const r1 = await fetch(`${srv.httpOrigin}/api/voice/live/health`);
    assert.equal(r1.status, 503);
    assert.deepEqual(await r1.json(), {
      ok: false,
      codecs: ["pcm16", "opus"],
      streams: [],
      dictation: [2],
    });
    await runtime.destroy();

    // 3. Runtime WITH SONIOX_API_KEY -> 200 ok:true + codecs:["pcm16","opus"].
    runtime = createRaftVoiceLiveCore({
      env: {
        JWT_SECRET: "test-jwt-secret-at-least-32-chars-long",
        SONIOX_API_KEY: "snx_test_dummy_key_12345",
        SONIOX_REGION: "jp",
      },
      store: createMemoryVoiceLiveStore({ getDatabase: () => getDb() }),
    });
    assert.ok(runtime);
    assert.equal(runtime.configured, true);
    const r2 = await fetch(`${srv.httpOrigin}/api/voice/live/health`);
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), {
      ok: true,
      codecs: ["pcm16", "opus"],
      streams: ["soniox"],
      dictation: [2],
    });

    // 4. Unknown subpath under /api/voice/live terminates with 404 (never falls through to /api/voice 401).
    const r404 = await fetch(`${srv.httpOrigin}/api/voice/live/does-not-exist`);
    assert.equal(r404.status, 404);

    // 5. While draining -> 503 ok:false.
    markDraining();
    const rDrain = await fetch(`${srv.httpOrigin}/api/voice/live/health`);
    assert.equal(rDrain.status, 503);
    assert.equal(((await rDrain.json()) as { ok: boolean }).ok, false);
  } finally {
    __resetDrainStateForTests();
    await runtime?.destroy();
    await srv.close();
  }
});

test("GET /api/voice/live/v1/stream decodes real Opus in worker threads, echoes subprotocol, settles PG quota, and emits privacy-safe summary", async ({ db }) => {
  void db;
  __resetDrainStateForTests();
  const { serverId, userId } = await seedServerAndUser();
  const mockSoniox = await startMockSonioxServer();
  const sink = new MemoryTraceSink();
  const tracer = new BasicTracer({ sink });
  const events: LiveEvent[] = [];

  const runtime = createRaftVoiceLiveCore({
    env: {
      JWT_SECRET: "test-jwt-secret-at-least-32-chars-long",
      SONIOX_API_KEY: "snx_secret_key_must_not_leak_9999",
      SONIOX_REGION: "jp",
    },
    store: createMemoryVoiceLiveStore({ getDatabase: () => getDb() }),
    dial: redirectDialerTo(mockSoniox.url),
    tracer,
    onEvent: (e) => events.push(e),
  });
  assert.ok(runtime);
  const srv = await startVoiceLiveTestServer(() => runtime);

  try {
    // 1. Missing permit rejects with HTTP 401 BEFORE 101 upgrade.
    const noPermit = await connectExpectHttpRejection(`${srv.wsOrigin}/api/voice/live/v1/stream`);
    assert.equal(noPermit.status, 401);
    assert.equal((JSON.parse(noPermit.body) as { error: { code: string } }).error.code, "E_PERMIT");

    // 2. Issue single-use WS permit with restricted origins + hotwords.
    const issued = await runtime.core.issuePermit({
      sub: userId,
      scope: serverId,
      maxMs: 60_000,
      dailyLimitS: 3_600,
      language: "zh",
      origins: ["https://raft.example"],
      hot: { SECRET_HOTWORD_OMEGA: 5 },
      context: { text: "PRIVATE_CONTEXT_TEXT_12345" },
    });
    assert.equal(issued.ok, true);
    if (!issued.ok) return;

    // 3. Disallowed Origin rejected with HTTP 403 BEFORE 101 (and does NOT consume the single-use permit!).
    const badOrigin = await connectExpectHttpRejection(
      `${srv.wsOrigin}/api/voice/live/v1/stream`,
      {
        protocols: [`bearer.${issued.permit}`],
        headers: { Origin: "https://evil.example" },
      },
    );
    assert.equal(badOrigin.status, 403);
    assert.equal((JSON.parse(badOrigin.body) as { error: { code: string } }).error.code, "E_ORIGIN");

    // 4. Valid upgrade echoes `bearer.<permit>`, parses W3C `?tp=` traceparent, decodes 3 real Opus frames in worker_threads, completes dictation.
    const wsTraceId = "abcdef0123456789abcdef0123456789";
    const receivedFrames: Array<Record<string, unknown>> = [];
    const clientWs = new WebSocket(
      `${srv.wsOrigin}/api/voice/live/v1/stream?tp=00-${wsTraceId}-0123456789abcdef-01`,
      [`bearer.${issued.permit}`],
      { headers: { Origin: "https://raft.example" } },
    );

    const closed = new Promise<{ code: number; reason: string }>((resolve, reject) => {
      clientWs.once("error", reject);
      clientWs.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
    });

    await new Promise<void>((resolve, reject) => {
      clientWs.once("open", resolve);
      clientWs.once("error", reject);
    });
    assert.equal(clientWs.protocol, `bearer.${issued.permit}`, "server must echo bearer.<permit> subprotocol");

    const readyPromise = new Promise<Record<string, unknown>>((resolve) => {
      clientWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        receivedFrames.push(msg);
        if (msg.deck === "ready") resolve(msg);
      });
    });

    clientWs.send(JSON.stringify({ deck: "start", v: 2, sample_rate: 16000, mode: "hold", codec: "opus" }));
    const ready = await readyPromise;
    assert.equal(ready.session_id, issued.jti);

    // Send 3 real 20ms RFC 6716 Opus frames (3 * 640 = 1920 bytes decoded PCM16 at 16 kHz).
    clientWs.send(SILENT_OPUS_20MS);
    clientWs.send(SILENT_OPUS_20MS);
    clientWs.send(SILENT_OPUS_20MS);
    clientWs.send(JSON.stringify({ deck: "stop" }));

    const closeInfo = await closed;
    assert.equal(closeInfo.code, 1000);
    assert.equal(mockSoniox.receivedPcmBytes, 3 * 640, "all 3 Opus frames decoded in worker_threads and sent to Soniox");
    assert.equal(mockSoniox.lastStartPayload?.sample_rate, 16000);
    assert.ok(receivedFrames.some((f) => f.deck === "text" && f.text === "你好 Raft"));
    assert.ok(receivedFrames.some((f) => f.deck === "done"));

    // 5. Replaying the same single-use permit is rejected with HTTP 401 BEFORE 101.
    const replay = await connectExpectHttpRejection(
      `${srv.wsOrigin}/api/voice/live/v1/stream`,
      { protocols: [`bearer.${issued.permit}`], headers: { Origin: "https://raft.example" } },
    );
    assert.equal(replay.status, 401);

    // 6. Wait briefly for background PG settlement + summary emission, then verify both.
    await new Promise((r) => setTimeout(r, 80));
    const [bucket] = await getDb()
      .select({ v2CommittedSeconds: voiceDictationQuotaBuckets.v2CommittedSeconds })
      .from(voiceDictationQuotaBuckets)
      .where(eq(voiceDictationQuotaBuckets.serverId, serverId))
      .limit(1);
    assert.ok((bucket?.v2CommittedSeconds ?? 0) >= 1, "PG daily quota bucket incremented");

    const settlements = await getDb()
      .select({ streamId: voiceDictationSettlements.streamId })
      .from(voiceDictationSettlements)
      .where(eq(voiceDictationSettlements.serverId, serverId));
    assert.deepEqual(settlements.map((s) => s.streamId), [issued.jti]);

    // 7. Verify privacy-pinned `slock.voice.dictation_summary` OTel emission (zero sensitive data!).
    const summaryEvents = sink.getAllLogEvents().filter((e) => e.name === VOICE_DICTATION_SUMMARY_EVENT);
    assert.equal(summaryEvents.length, 1);
    const attrs = summaryEvents[0]!.attrs ?? {};
    const allowedSet = new Set<string>(VOICE_DICTATION_SUMMARY_ALLOWED_KEYS);
    for (const k of Object.keys(attrs)) {
      assert.ok(allowedSet.has(k), `unexpected telemetry attr: ${k}`);
    }
    assert.equal(attrs.audio_codec, "opus");
    assert.equal(attrs.transport, "ws");
    assert.equal(summaryEvents[0]!.context?.traceId, wsTraceId);
    assert.equal(attrs.ok, true);
    assert.equal(attrs.end_reason, "done");
    assert.equal(attrs.asr_starts, 1);
    assert.ok(typeof attrs.ctx_est_tokens === "number" && attrs.ctx_est_tokens > 0, "ctx_est_tokens > 0");
    assert.ok(typeof attrs.ctx_text_chars === "number" && attrs.ctx_text_chars > 0, "ctx_text_chars > 0");
    assert.ok(typeof attrs.ctx_terms_count === "number" && attrs.ctx_terms_count >= 1, "ctx_terms_count >= 1");
    assert.equal(attrs.transcript_chars, [..."你好 Raft"].length);
    assert.equal(attrs.refine_calls, 0);
    assert.equal(attrs.refine_tokens_in, 0);
    assert.equal(attrs.refine_tokens_out, 0);
    assert.equal(attrs.refine_tokens_cached, 0);
    const serialized = JSON.stringify({ attrs, events });
    for (const secret of [
      userId,
      serverId,
      "snx_secret_key_must_not_leak_9999",
      issued.permit,
      "你好 Raft",
      "SECRET_HOTWORD_OMEGA",
      "PRIVATE_CONTEXT_TEXT_12345",
    ]) {
      assert.equal(serialized.includes(secret), false, `telemetry leaked sensitive value: ${secret}`);
    }
  } finally {
    await srv.close();
    await runtime.destroy();
    await mockSoniox.close();
  }
});

test("POST /api/voice/live/v1/dictate handles CORS preflight, Opus & PCM16 uploads, optional refiner, 5-min supersede delta, 413 caps, and 429 busy", async ({ db }) => {
  void db;
  __resetDrainStateForTests();
  const { serverId, userId } = await seedServerAndUser();
  const mockSoniox = await startMockSonioxServer();
  const sink = new MemoryTraceSink();
  const tracer = new BasicTracer({ sink });

  // Local mock OpenAI-compatible refiner server (verifies auth + model + transcript rewrite).
  const refineState: { auth: string; body: Record<string, unknown> | null } = { auth: "", body: null };
  const refineServer = http.createServer((req, res) => {
    refineState.auth = req.headers.authorization ?? "";
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      refineState.body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        model: "test-refine-model",
        usage: {
          prompt_tokens: 412,
          completion_tokens: 38,
          prompt_cache_hit_tokens: 256,
        },
        choices: [{
          finish_reason: "stop",
          message: { content: "今天下午三点在会议室开会，记得带上设计文档。" },
        }],
      }));
    });
  });
  await new Promise<void>((resolve) => refineServer.listen(0, "127.0.0.1", resolve));
  const refinePort = (refineServer.address() as AddressInfo).port;

  const runtime = createRaftVoiceLiveCore({
    env: {
      JWT_SECRET: "test-jwt-secret-at-least-32-chars-long",
      SONIOX_API_KEY: "snx_test_dummy_key_12345",
      SONIOX_REGION: "jp",
      VOICE_DICTATION_REFINE_API_KEY: "sk-test-refine-secret-1234",
      VOICE_DICTATION_REFINE_BASE_URL: `http://127.0.0.1:${refinePort}`,
      VOICE_DICTATION_REFINE_MODEL: "test-refine-model",
    },
    store: createMemoryVoiceLiveStore({ getDatabase: () => getDb() }),
    dial: redirectDialerTo(mockSoniox.url),
    tracer,
  });
  assert.ok(runtime);
  assert.equal(runtime.refineConfigured, true);
  const srv = await startVoiceLiveTestServer(() => runtime);

  try {
    // 1. OPTIONS CORS preflight reflects custom dictation headers cleanly (204).
    const preflight = await fetch(`${srv.httpOrigin}/api/voice/live/v1/dictate`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5173",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type,x-audio-sample-rate,x-holt-fallback-reason,x-holt-supersedes-session",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "http://localhost:5173");
    const allowedHeaders = (preflight.headers.get("access-control-allow-headers") ?? "").toLowerCase();
    assert.ok(allowedHeaders.includes("x-audio-sample-rate"));
    assert.ok(allowedHeaders.includes("x-holt-supersedes-session"));

    // 2. Missing permit rejects BEFORE raw body buffering (even >6.4 MB returns 401 E_PERMIT, not 413); mode="ws" permit -> 401 E_PERMIT.
    const noAuth = await fetch(`${srv.httpOrigin}/api/voice/live/v1/dictate`, {
      method: "POST",
      headers: { "Content-Type": "audio/pcm", "X-Audio-Sample-Rate": "16000" },
      body: Buffer.alloc(6_500_000),
    });
    assert.equal(noAuth.status, 401);
    assert.equal(((await noAuth.json()) as { error: { code: string } }).error.code, "E_PERMIT");

    const wsPermit = await runtime.core.issuePermit({
      sub: userId,
      scope: serverId,
      mode: "ws",
      maxMs: 60_000,
      dailyLimitS: 3_600,
    });
    assert.equal(wsPermit.ok, true);
    if (!wsPermit.ok) return;
    const wrongMode = await fetch(`${srv.httpOrigin}/api/voice/live/v1/dictate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${wsPermit.permit}`,
        "Content-Type": "audio/pcm",
        "X-Audio-Sample-Rate": "16000",
      },
      body: Buffer.alloc(3200),
    });
    assert.equal(wrongMode.status, 401);

    // 3. Opus frames upload decoded in worker_threads -> 200 + quota settled + summary emitted.
    const opusPermit = await runtime.core.issuePermit({
      sub: userId,
      scope: serverId,
      mode: "http",
      maxMs: 60_000,
      dailyLimitS: 3_600,
    });
    assert.equal(opusPermit.ok, true);
    if (!opusPermit.ok) return;

    const httpTraceId = "11223344556677889900aabbccddeeff";
    const packedOpus = packOpusFrames([SILENT_OPUS_20MS, SILENT_OPUS_20MS, SILENT_OPUS_20MS]);
    const opusRes = await fetch(`${srv.httpOrigin}/api/voice/live/v1/dictate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opusPermit.permit}`,
        "Content-Type": OPUS_FRAMES_CONTENT_TYPE,
        "X-Holt-Fallback-Reason": "connect_failed",
        traceparent: `00-${httpTraceId}-fedcba9876543210-01`,
      },
      body: Buffer.from(packedOpus),
    });
    assert.equal(opusRes.status, 200);
    const opusBody = (await opusRes.json()) as { text: string; duration_ms: number; refined: boolean; session_id: string };
    assert.equal(opusBody.text, "你好 Raft");
    assert.equal(opusBody.duration_ms, 60);
    assert.equal(opusBody.refined, false);
    assert.equal(opusBody.session_id, opusPermit.jti);

    // Replay of the same HTTP permit -> 401 E_PERMIT.
    const replayRes = await fetch(`${srv.httpOrigin}/api/voice/live/v1/dictate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opusPermit.permit}`,
        "Content-Type": OPUS_FRAMES_CONTENT_TYPE,
      },
      body: Buffer.from(packedOpus),
    });
    assert.equal(replayRes.status, 401);

    // 4. PCM16 upload + optional refiner + 5-min supersede delta (only charges delta 3s - 1s = 2s!).
    mockSoniox.setTranscript("今天下午三点在会议室开会记得带上设计文档");
    // Seed a completed WS stream that settled 1s (using the already-settled opusPermit.jti is 1s,
    // which `settleQuota` recorded via `noteEnded`!).
    const pcmPermit = await runtime.core.issuePermit({
      sub: userId,
      scope: serverId,
      mode: "http",
      maxMs: 60_000,
      dailyLimitS: 3_600,
      refineMode: "session",
    });
    assert.equal(pcmPermit.ok, true);
    if (!pcmPermit.ok) return;

    // 3 seconds of 16 kHz mono PCM16 = 3 * 16000 * 2 = 96,000 bytes.
    const pcm3s = Buffer.alloc(96_000);
    const pcmRes = await fetch(`${srv.httpOrigin}/api/voice/live/v1/dictate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pcmPermit.permit}`,
        "Content-Type": "audio/pcm",
        "X-Audio-Sample-Rate": "16000",
        "X-Holt-Fallback-Reason": "mid_stream_drop",
        "X-Holt-Supersedes-Session": opusPermit.jti,
      },
      body: pcm3s,
    });
    assert.equal(pcmRes.status, 200);
    const pcmBody = (await pcmRes.json()) as { text: string; raw_text?: string; duration_ms: number; refined: boolean };
    assert.equal(pcmBody.refined, true);
    assert.equal(pcmBody.text, "今天下午三点在会议室开会，记得带上设计文档。");
    assert.equal(pcmBody.raw_text, "今天下午三点在会议室开会记得带上设计文档");
    assert.equal(pcmBody.duration_ms, 3000);
    assert.equal(refineState.auth, "Bearer sk-test-refine-secret-1234");
    assert.equal(refineState.body?.model, "test-refine-model");

    // Verify supersede charged ONLY delta (1s original + 2s delta = 3s total, NOT 1 + 3 = 4s!).
    const [bucket] = await getDb()
      .select({ v2CommittedSeconds: voiceDictationQuotaBuckets.v2CommittedSeconds })
      .from(voiceDictationQuotaBuckets)
      .where(eq(voiceDictationQuotaBuckets.serverId, serverId))
      .limit(1);
    assert.equal(bucket?.v2CommittedSeconds, 3, "supersede must charge only delta (1 + (3 - 1) = 3s)");

    // 5. Oversized bodies: > 2.5 MiB Opus (core 413) AND > 6.4 MB (Express body error handler 413).
    const bigOpusPermit = await runtime.core.issuePermit({
      sub: userId,
      scope: serverId,
      mode: "http",
      maxMs: 60_000,
      dailyLimitS: 3_600,
    });
    assert.equal(bigOpusPermit.ok, true);
    if (!bigOpusPermit.ok) return;
    const tooLargeOpus = await fetch(`${srv.httpOrigin}/api/voice/live/v1/dictate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bigOpusPermit.permit}`,
        "Content-Type": OPUS_FRAMES_CONTENT_TYPE,
      },
      body: Buffer.alloc(2_700_000),
    });
    assert.equal(tooLargeOpus.status, 413);
    assert.equal(((await tooLargeOpus.json()) as { error: { code: string } }).error.code, "E_TOO_LARGE");

    const tooLargeExpress = await fetch(`${srv.httpOrigin}/api/voice/live/v1/dictate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bigOpusPermit.permit}`,
        "Content-Type": "audio/pcm",
        "X-Audio-Sample-Rate": "16000",
      },
      body: Buffer.alloc(6_500_000),
    });
    assert.equal(tooLargeExpress.status, 413);
    assert.equal(((await tooLargeExpress.json()) as { error: { code: string } }).error.code, "E_TOO_LARGE");

    // 6. Soniox 429 rate limit -> HTTP 429 E_BUSY.
    mockSoniox.setBehavior("rate_limited");
    const busyPermit = await runtime.core.issuePermit({
      sub: userId,
      scope: serverId,
      mode: "http",
      maxMs: 60_000,
      dailyLimitS: 3_600,
    });
    assert.equal(busyPermit.ok, true);
    if (!busyPermit.ok) return;
    const busyRes = await fetch(`${srv.httpOrigin}/api/voice/live/v1/dictate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${busyPermit.permit}`,
        "Content-Type": "audio/pcm",
        "X-Audio-Sample-Rate": "16000",
      },
      body: Buffer.alloc(3200),
    });
    assert.equal(busyRes.status, 429);
    assert.equal(((await busyRes.json()) as { error: { code: string } }).error.code, "E_BUSY");

    // 7. While draining -> 503 E_UNAVAILABLE.
    markDraining();
    const drainRes = await fetch(`${srv.httpOrigin}/api/voice/live/v1/dictate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${busyPermit.permit}`,
        "Content-Type": "audio/pcm",
        "X-Audio-Sample-Rate": "16000",
      },
      body: Buffer.alloc(3200),
    });
    assert.equal(drainRes.status, 503);
    assert.equal(((await drainRes.json()) as { error: { code: string } }).error.code, "E_UNAVAILABLE");

    // Verify HTTP summary events emitted with privacy allowlist intact and W3C traceparent stitched (no raw transcript/secrets!).
    const httpSummaries = sink.getAllLogEvents().filter(
      (e) => e.name === VOICE_DICTATION_SUMMARY_EVENT && e.attrs?.transport === "http",
    );
    assert.ok(httpSummaries.length >= 2);
    assert.ok(httpSummaries.some((e) => e.context?.traceId === httpTraceId), "W3C traceparent trace_id must stitch into HTTP summary");
    const refinedSummary = httpSummaries.find((e) => e.attrs?.refine_calls === 1);
    assert.ok(refinedSummary, "expected HTTP summary with refine cost counters");
    assert.equal(refinedSummary.attrs?.asr_starts, 1);
    assert.equal(refinedSummary.attrs?.transcript_chars, [..."今天下午三点在会议室开会记得带上设计文档"].length);
    assert.equal(refinedSummary.attrs?.refine_model, "test-refine-model");
    assert.equal(refinedSummary.attrs?.refine_tokens_in, 412);
    assert.equal(refinedSummary.attrs?.refine_tokens_out, 38);
    assert.equal(refinedSummary.attrs?.refine_tokens_cached, 256);
    const serializedSummaries = JSON.stringify(httpSummaries);
    for (const secret of ["sk-test-refine-secret-1234", "snx_test_dummy_key_12345", "今天下午三点", userId, serverId]) {
      assert.equal(serializedSummaries.includes(secret), false, `HTTP summary leaked ${secret}`);
    }
  } finally {
    __resetDrainStateForTests();
    await srv.close();
    await runtime.destroy();
    await mockSoniox.close();
    await new Promise<void>((resolve) => refineServer.close(() => resolve()));
  }
});

test("Soniox 429 maps to deck error `busy` + close code 4009; malformed upgrade releases reusable slot immediately; ECS drain closes warm sockets 1001 while active finishes", async ({ db }) => {
  void db;
  __resetDrainStateForTests();
  const { serverId, userId } = await seedServerAndUser();
  const mockSoniox = await startMockSonioxServer();
  const sink = new MemoryTraceSink();
  const tracer = new BasicTracer({ sink });

  const runtime = createRaftVoiceLiveCore({
    env: {
      JWT_SECRET: "test-jwt-secret-at-least-32-chars-long",
      SONIOX_API_KEY: "snx_test_dummy_key_12345",
    },
    store: createMemoryVoiceLiveStore({ getDatabase: () => getDb() }),
    dial: redirectDialerTo(mockSoniox.url),
    tracer,
  });
  assert.ok(runtime);
  const srv = await startVoiceLiveTestServer(() => runtime);

  try {
    // --- Part A: Soniox 429 concurrency limit -> { deck: "error", code: "busy" } + close 4009 ---
    mockSoniox.setBehavior("rate_limited");
    const rlPermit = await runtime.core.issuePermit({
      sub: userId,
      scope: serverId,
      maxMs: 60_000,
      dailyLimitS: 3_600,
    });
    assert.equal(rlPermit.ok, true);
    if (!rlPermit.ok) return;

    const rlWs = new WebSocket(`${srv.wsOrigin}/api/voice/live/v1/stream`, {
      headers: { Authorization: `Bearer ${rlPermit.permit}` },
    });
    const rlFrames: Array<Record<string, unknown>> = [];
    const rlClosed = new Promise<number>((resolve) => {
      rlWs.on("message", (raw) => rlFrames.push(JSON.parse(raw.toString()) as Record<string, unknown>));
      rlWs.once("close", (code) => resolve(code));
    });
    await new Promise<void>((resolve, reject) => {
      rlWs.once("open", resolve);
      rlWs.once("error", reject);
    });
    rlWs.send(JSON.stringify({ deck: "start", v: 2, sample_rate: 16000, mode: "tap", codec: "pcm16" }));
    assert.equal(await rlClosed, 4009);
    assert.ok(rlFrames.some((f) => f.deck === "error" && f.code === "busy"));
    assert.ok(sink.getAllLogEvents().some((e) => e.name === "slock.voice.dictation_rate_limited"));

    // --- Part B: Reusable token in URL rejected 401; malformed upgrade immediately cancels ticket ---
    mockSoniox.setBehavior("normal");
    const ruPermit = await runtime.core.issuePermit({
      sub: userId,
      scope: serverId,
      maxMs: 60_000,
      dailyLimitS: 3_600,
      reusable: true,
    });
    assert.equal(ruPermit.ok, true);
    if (!ruPermit.ok) return;

    const urlReusable = await connectExpectHttpRejection(
      `${srv.wsOrigin}/api/voice/live/v1/stream?permit=${encodeURIComponent(ruPermit.permit)}`,
    );
    assert.equal(urlReusable.status, 401);
    assert.equal((JSON.parse(urlReusable.body) as { error: { code: string } }).error.code, "E_PERMIT");

    // Send 4 raw HTTP Upgrade requests missing `Sec-WebSocket-Key` with valid reusable Authorization.
    // If `cancelTicket` were NOT called on synchronous `wss.handleUpgrade` abort, the 4th would hit 429 E_BUSY!
    for (let i = 0; i < 4; i++) {
      const rawStatus = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(srv.port, "127.0.0.1", () => {
          sock.write(
            `GET /api/voice/live/v1/stream HTTP/1.1\r\n`
            + `Host: 127.0.0.1:${srv.port}\r\n`
            + `Connection: Upgrade\r\n`
            + `Upgrade: websocket\r\n`
            + `Sec-WebSocket-Version: 13\r\n`
            + `Authorization: Bearer ${ruPermit.permit}\r\n\r\n`,
          );
        });
        let buf = "";
        sock.on("data", (d) => { buf += d.toString("utf8"); });
        sock.on("end", () => resolve(buf.split("\r\n")[0] ?? ""));
        sock.on("close", () => resolve(buf.split("\r\n")[0] ?? ""));
        sock.on("error", reject);
      });
      assert.match(rawStatus, /^HTTP\/1\.1 400\b/, `attempt ${i + 1}: expected 400 (slot released), got ${rawStatus}`);
    }

    // --- Part C: Reusable 3-stream limit + Two-tier ECS drain ---
    const openReusable = async () => {
      const ws = new WebSocket(`${srv.wsOrigin}/api/voice/live/v1/stream`, {
        headers: { Authorization: `Bearer ${ruPermit.permit}` },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      return ws;
    };

    const warm1 = await openReusable();
    const warm2 = await openReusable();
    const active = await openReusable();

    // 4th reusable socket rejected 429 BEFORE 101.
    const fourth = await connectExpectHttpRejection(`${srv.wsOrigin}/api/voice/live/v1/stream`, {
      headers: { Authorization: `Bearer ${ruPermit.permit}` },
    });
    assert.equal(fourth.status, 429);
    assert.equal((JSON.parse(fourth.body) as { error: { code: string } }).error.code, "E_BUSY");

    // Promote `active` into a speaking utterance.
    const activeFrames: Array<Record<string, unknown>> = [];
    const activeReady = new Promise<void>((resolve) => {
      active.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        activeFrames.push(msg);
        if (msg.deck === "ready") resolve();
      });
    });
    active.send(JSON.stringify({ deck: "start", v: 2, sample_rate: 16000, mode: "hold", codec: "pcm16" }));
    await activeReady;
    assert.deepEqual(runtime.core.stats(), { activeStreams: 1, warmStreams: 2, draining: false });

    const warm1Close = new Promise<number>((resolve) => warm1.once("close", (code) => resolve(code)));
    const warm2Close = new Promise<number>((resolve) => warm2.once("close", (code) => resolve(code)));
    const activeClose = new Promise<number>((resolve) => active.once("close", (code) => resolve(code)));

    // Trigger ECS two-tier drain: warm1 & warm2 MUST close 1001 immediately, active stays open!
    const drainPromise = runtime.drain({ graceMs: 5_000 });
    assert.equal(await warm1Close, 1001);
    assert.equal(await warm2Close, 1001);
    assert.equal(active.readyState, WebSocket.OPEN, "active utterance must stay open during drain grace");

    // New upgrades during drain get 503 BEFORE 101.
    const duringDrain = await connectExpectHttpRejection(`${srv.wsOrigin}/api/voice/live/v1/stream`, {
      headers: { Authorization: `Bearer ${ruPermit.permit}` },
    });
    assert.equal(duringDrain.status, 503);

    // Finish active utterance cleanly; drainPromise resolves with active closing 1000!
    active.send(Buffer.alloc(3200));
    active.send(JSON.stringify({ deck: "stop" }));
    assert.equal(await activeClose, 1000);
    assert.ok(activeFrames.some((f) => f.deck === "done"));
    await drainPromise;
    assert.deepEqual(runtime.core.stats(), { activeStreams: 0, warmStreams: 0, draining: true });
  } finally {
    await srv.close();
    await runtime.destroy();
    await mockSoniox.close();
  }
});

function sendHeadersOnlyDictateRequest(
  port: number,
  headers: Record<string, string>,
): Promise<{ status: number; body: string; elapsedMs: number }> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/api/voice/live/v1/dictate",
      method: "POST",
      headers,
    });
    let settled = false;
    const finish = (v: { status: number; body: string; elapsedMs: number }) => {
      if (settled) return;
      settled = true;
      req.destroy();
      resolve(v);
    };
    req.once("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        finish({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
          elapsedMs: Date.now() - startedAt,
        });
      });
    });
    req.once("error", (err) => {
      if (!settled) reject(err);
    });
    // Send ONLY HTTP headers (NEVER write any body bytes!) — proves server rejects before reading body.
    req.flushHeaders();
  });
}

test("POST /api/voice/live/v1/dictate rejects forged Bearer and concurrency-cap overflow WITHOUT reading request body, and bounds slowloris/chunked uploads", async ({ db }) => {
  void db;
  __resetDrainStateForTests();
  const { serverId, userId } = await seedServerAndUser();
  const { userId: otherUserId } = await seedServerAndUser();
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

  const app = createApp({
    voiceLiveCore: () => runtime.core,
    testHarness: {
      voiceLiveDictateMaxInFlight: 2,
      voiceLiveDictateBodyReadTimeoutMs: 1_500,
    },
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  try {
    // 1. Forged Bearer with unsent 6.5 MB Content-Length rejects immediately 401 E_PERMIT from headers alone (0 body bytes read!).
    const forgedIdle = await sendHeadersOnlyDictateRequest(port, {
      Authorization: "Bearer hv2.forged.invalid.signature",
      "Content-Type": "audio/pcm",
      "X-Audio-Sample-Rate": "16000",
      "Content-Length": "6500000",
    });
    assert.equal(forgedIdle.status, 401);
    assert.equal((JSON.parse(forgedIdle.body) as { error: { code: string } }).error.code, "E_PERMIT");
    assert.ok(forgedIdle.elapsedMs < 500, `forged Bearer waited too long: ${forgedIdle.elapsedMs}ms`);

    // 2. Global concurrency cap (maxInFlight = 2): hold 2 valid requests mid-upload, verify 3rd valid
    //    (even from a different user!) gets 503 E_BUSY AND forged Bearer still gets 401 E_PERMIT — BOTH
    //    without reading a single body byte!
    const permits = await Promise.all([
      runtime.core.issuePermit({
        sub: userId,
        scope: serverId,
        mode: "http",
        maxMs: 60_000,
        dailyLimitS: 3_600,
      }),
      runtime.core.issuePermit({
        sub: userId,
        scope: serverId,
        mode: "http",
        maxMs: 60_000,
        dailyLimitS: 3_600,
      }),
      runtime.core.issuePermit({
        sub: otherUserId,
        scope: serverId,
        mode: "http",
        maxMs: 60_000,
        dailyLimitS: 3_600,
      }),
    ]);
    const [p1, p2, p3] = permits;
    assert.ok(p1?.ok && p2?.ok && p3?.ok);
    if (!p1?.ok || !p2?.ok || !p3?.ok) return;

    const startStreamingUpload = (permit: string) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port,
        path: "/api/voice/live/v1/dictate",
        method: "POST",
        headers: {
          Authorization: `Bearer ${permit}`,
          "Content-Type": "audio/pcm",
          "X-Audio-Sample-Rate": "16000",
          "Content-Length": "3200",
        },
      });
      const responsePromise = new Promise<{ status: number; body: string }>((resolve, reject) => {
        req.once("response", (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        });
        req.once("error", reject);
      });
      req.flushHeaders();
      req.write(Buffer.alloc(1600));
      return { req, responsePromise };
    };

    const holder1 = startStreamingUpload(p1.permit);
    const holder2 = startStreamingUpload(p2.permit);
    // Let both valid uploads pass precheckDictate and acquire the 2 in-flight slots.
    await new Promise((r) => setTimeout(r, 80));

    // 3rd valid permit while 2/2 slots are occupied -> immediate 503 E_BUSY with 0 body bytes read (and permit NOT spent!).
    const overflowValid = await sendHeadersOnlyDictateRequest(port, {
      Authorization: `Bearer ${p3.permit}`,
      "Content-Type": "audio/pcm",
      "X-Audio-Sample-Rate": "16000",
      "Content-Length": "6000000",
    });
    assert.equal(overflowValid.status, 503);
    assert.equal((JSON.parse(overflowValid.body) as { error: { code: string } }).error.code, "E_BUSY");
    assert.ok(overflowValid.elapsedMs < 500, `concurrency overflow waited too long: ${overflowValid.elapsedMs}ms`);

    // Forged Bearer while 2/2 slots are occupied -> still immediate 401 E_PERMIT with 0 body bytes read.
    const forgedBusy = await sendHeadersOnlyDictateRequest(port, {
      Authorization: "Bearer forged_while_busy",
      "Content-Type": "audio/pcm",
      "X-Audio-Sample-Rate": "16000",
      "Content-Length": "6000000",
    });
    assert.equal(forgedBusy.status, 401);
    assert.equal((JSON.parse(forgedBusy.body) as { error: { code: string } }).error.code, "E_PERMIT");
    assert.ok(forgedBusy.elapsedMs < 500, `forged Bearer under load waited too long: ${forgedBusy.elapsedMs}ms`);

    // Finish both in-flight uploads -> 200 OK and slots release cleanly.
    holder1.req.end(Buffer.alloc(1600));
    holder2.req.end(Buffer.alloc(1600));
    const [r1, r2] = await Promise.all([holder1.responsePromise, holder2.responsePromise]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);

    // Retry p3 now that slots are free -> succeeds 200 (proves slots freed AND 503 E_BUSY did not spend p3!).
    const retryP3 = await fetch(`http://127.0.0.1:${port}/api/voice/live/v1/dictate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${p3.permit}`,
        "Content-Type": "audio/pcm",
        "X-Audio-Sample-Rate": "16000",
      },
      body: Buffer.alloc(3200),
    });
    assert.equal(retryP3.status, 200);

    // 3. Chunked upload (no Content-Length) exceeding Opus 2.5 MiB cap aborts mid-stream with 413 E_TOO_LARGE.
    const pChunked = await runtime.core.issuePermit({
      sub: userId,
      scope: serverId,
      mode: "http",
      maxMs: 60_000,
      dailyLimitS: 3_600,
    });
    assert.equal(pChunked.ok, true);
    if (!pChunked.ok) return;
    const chunkedRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port,
        path: "/api/voice/live/v1/dictate",
        method: "POST",
        headers: {
          Authorization: `Bearer ${pChunked.permit}`,
          "Content-Type": OPUS_FRAMES_CONTENT_TYPE,
          "Transfer-Encoding": "chunked",
        },
      });
      let settled = false;
      req.once("response", (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          settled = true;
          req.destroy();
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
      });
      req.once("error", (err) => {
        if (!settled) reject(err);
      });
      // Write ~2.75 MiB in 256 KiB chunks (> 2.5 MiB Opus limit).
      const chunk = Buffer.alloc(256 * 1024);
      for (let i = 0; i < 11; i++) {
        if (!req.destroyed) req.write(chunk);
      }
      if (!req.destroyed) req.end();
    });
    assert.equal(chunkedRes.status, 413);
    assert.equal((JSON.parse(chunkedRes.body) as { error: { code: string } }).error.code, "E_TOO_LARGE");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.destroy();
    await mockSoniox.close();
  }
});

test("POST /api/voice/live/v1/dictate enforces per-permit (1) and per-sub (2) in-flight caps before reading body without starving other users", async ({ db }) => {
  void db;
  __resetDrainStateForTests();
  const { serverId, userId: userA } = await seedServerAndUser();
  const { userId: userB } = await seedServerAndUser();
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

  // Use default production caps: maxInFlight=16, maxInFlightPerPermit=1, maxInFlightPerSub=2.
  const app = createApp({
    voiceLiveCore: () => runtime.core,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  const startStreamingUpload = (permit: string) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/api/voice/live/v1/dictate",
      method: "POST",
      headers: {
        Authorization: `Bearer ${permit}`,
        "Content-Type": "audio/pcm",
        "X-Audio-Sample-Rate": "16000",
        "Content-Length": "3200",
      },
    });
    const responsePromise = new Promise<{ status: number; body: string }>((resolve, reject) => {
      req.once("response", (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.once("error", reject);
    });
    req.flushHeaders();
    req.write(Buffer.alloc(1600));
    return { req, responsePromise };
  };

  try {
    const [pA1, pA2, pA3, pB1] = await Promise.all([
      runtime.core.issuePermit({ sub: userA, scope: serverId, mode: "http", maxMs: 60_000, dailyLimitS: 3_600 }),
      runtime.core.issuePermit({ sub: userA, scope: serverId, mode: "http", maxMs: 60_000, dailyLimitS: 3_600 }),
      runtime.core.issuePermit({ sub: userA, scope: serverId, mode: "http", maxMs: 60_000, dailyLimitS: 3_600 }),
      runtime.core.issuePermit({ sub: userB, scope: serverId, mode: "http", maxMs: 60_000, dailyLimitS: 3_600 }),
    ]);
    assert.ok(pA1.ok && pA2.ok && pA3.ok && pB1.ok);
    if (!pA1.ok || !pA2.ok || !pA3.ok || !pB1.ok) return;

    // 1. Per-permit cap (1): hold pA1 mid-upload -> duplicate concurrent upload with the SAME permit
    //    rejects immediately 503 E_BUSY with 0 body bytes read while global capacity (1/16) is plentiful.
    const holderA1 = startStreamingUpload(pA1.permit);
    await new Promise((r) => setTimeout(r, 80));

    const dupSamePermit = await sendHeadersOnlyDictateRequest(port, {
      Authorization: `Bearer ${pA1.permit}`,
      "Content-Type": "audio/pcm",
      "X-Audio-Sample-Rate": "16000",
      "Content-Length": "6000000",
    });
    assert.equal(dupSamePermit.status, 503);
    assert.equal((JSON.parse(dupSamePermit.body) as { error: { code: string } }).error.code, "E_BUSY");
    assert.ok(dupSamePermit.elapsedMs < 500, `same-permit duplicate waited too long: ${dupSamePermit.elapsedMs}ms`);

    // 2. Per-sub cap (2): a 2nd distinct permit for userA (pA2) is admitted, then a 3rd permit (pA3)
    //    for userA rejects immediately 503 E_BUSY with 0 body bytes read (and does NOT spend pA3).
    const holderA2 = startStreamingUpload(pA2.permit);
    await new Promise((r) => setTimeout(r, 80));

    const thirdSameSub = await sendHeadersOnlyDictateRequest(port, {
      Authorization: `Bearer ${pA3.permit}`,
      "Content-Type": "audio/pcm",
      "X-Audio-Sample-Rate": "16000",
      "Content-Length": "6000000",
    });
    assert.equal(thirdSameSub.status, 503);
    assert.equal((JSON.parse(thirdSameSub.body) as { error: { code: string } }).error.code, "E_BUSY");
    assert.ok(thirdSameSub.elapsedMs < 500, `per-sub overflow waited too long: ${thirdSameSub.elapsedMs}ms`);

    // 3. Cross-user isolation: while userA holds 2/2 of its own slots, userB succeeds immediately 200 OK.
    const userBRes = await fetch(`http://127.0.0.1:${port}/api/voice/live/v1/dictate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pB1.permit}`,
        "Content-Type": "audio/pcm",
        "X-Audio-Sample-Rate": "16000",
      },
      body: Buffer.alloc(3200),
    });
    assert.equal(userBRes.status, 200);

    // 4. Finish userA's two uploads -> 200 OK and per-permit/per-sub slots release cleanly.
    holderA1.req.end(Buffer.alloc(1600));
    holderA2.req.end(Buffer.alloc(1600));
    const [rA1, rA2] = await Promise.all([holderA1.responsePromise, holderA2.responsePromise]);
    assert.equal(rA1.status, 200);
    assert.equal(rA2.status, 200);

    // 5. Retry pA3 now that userA's slots are free -> succeeds 200 OK (proves pA3 was not spent and counters freed).
    const retryA3 = await fetch(`http://127.0.0.1:${port}/api/voice/live/v1/dictate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pA3.permit}`,
        "Content-Type": "audio/pcm",
        "X-Audio-Sample-Rate": "16000",
      },
      body: Buffer.alloc(3200),
    });
    assert.equal(retryA3.status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.destroy();
    await mockSoniox.close();
  }
});

test("reusable session-owner write failures never fail or delay ready frame, log without leaking permits, increment store_error metric, and skip warm/single-use streams", async ({ db }) => {
  void db;
  const { serverId, userId } = await seedServerAndUser();
  const mockSoniox = await startMockSonioxServer();
  const runtime = createRaftVoiceLiveCore({
    env: {
      JWT_SECRET: "test-jwt-secret-at-least-32-chars-long",
      SONIOX_API_KEY: "snx_test_owner_fail_key",
      SONIOX_REGION: "us",
    },
    store: createMemoryVoiceLiveStore({ getDatabase: () => getDb() }),
    dial: redirectDialerTo(mockSoniox.url),
  });
  assert.ok(runtime);

  let mode: "slow_false" | "reject" | "sync_throw" = "slow_false";
  let writeCalls = 0;
  const slowWriteReleasers: Array<() => void> = [];
  const slowWriteDonePromises: Promise<void>[] = [];

  const app = createApp({ voiceLiveCore: () => runtime.core });
  const server = http.createServer(app);
  const wsHandle = setupVoiceLiveStreamWebSocket(server, {
    getCore: () => runtime.core,
    recordSessionOwner: () => {
      writeCalls += 1;
      if (mode === "sync_throw") {
        throw new Error("SYNCHRONOUS_REDIS_SENSITIVE_DETAIL");
      }
      if (mode === "reject") {
        return Promise.reject(new Error("ASYNC_REDIS_SENSITIVE_DETAIL"));
      }
      const p = new Promise<boolean>((resolve) => {
        slowWriteReleasers.push(() => resolve(false));
      });
      slowWriteDonePromises.push(p.then(() => undefined));
      return p;
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const wsUrl = `ws://127.0.0.1:${port}/api/voice/live/v1/stream`;

  const getStoreErrorCount = async (): Promise<number> => {
    const metric = await voiceLiveEventsTotal.get();
    return metric.values.find(
      (v) => v.labels.event === "store_error" && v.labels.reason === "session_owner",
    )?.value ?? 0;
  };

  const warnLogs: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnLogs.push(args.map((a) => String(a)).join(" "));
  };

  try {
    const [ruMinted, oneShotMinted] = await Promise.all([
      runtime.core.issuePermit({
        sub: userId,
        scope: serverId,
        maxMs: 60_000,
        dailyLimitS: 3_600,
        reusable: true,
      }),
      runtime.core.issuePermit({
        sub: userId,
        scope: serverId,
        maxMs: 60_000,
        dailyLimitS: 3_600,
        reusable: false,
      }),
    ]);
    assert.ok(ruMinted.ok && oneShotMinted.ok);
    if (!ruMinted.ok || !oneShotMinted.ok) return;

    const runUtterance = async (permit: string): Promise<{ readyMs: number; closeCode: number }> => {
      const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${permit}` } });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const startedAt = Date.now();
      let readyMs = -1;
      const readyP = new Promise<void>((resolve) => {
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
          if (msg.deck === "ready") {
            readyMs = Date.now() - startedAt;
            resolve();
          }
        });
      });
      const closedP = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
      ws.send(JSON.stringify({ deck: "start", v: 2, sample_rate: 16000, mode: "hold", codec: "opus" }));
      await readyP;
      ws.send(SILENT_OPUS_20MS);
      ws.send(JSON.stringify({ deck: "stop" }));
      return { readyMs, closeCode: await closedP };
    };

    const countBefore = await getStoreErrorCount();

    // 1. Warm reusable connection that never sends `start` -> 0 writes, 0 errors.
    const warmWs = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${ruMinted.permit}` } });
    await new Promise<void>((resolve, reject) => {
      warmWs.once("open", resolve);
      warmWs.once("error", reject);
    });
    const warmClosed = new Promise<void>((resolve) => warmWs.once("close", () => resolve()));
    warmWs.close(1000, "idle");
    await warmClosed;
    assert.equal(writeCalls, 0);

    // 2. Single-use permit stream -> routes/voiceLive.ts does NOT call recordSessionOwner (mint path owns it).
    const oneShotResult = await runUtterance(oneShotMinted.permit);
    assert.equal(oneShotResult.closeCode, 1000);
    assert.equal(writeCalls, 0);

    // 3. Slow write that later resolves `false` -> `ready` arrives immediately WITHOUT waiting, dictation succeeds,
    //    and once the write fails asynchronously, counter increments and warning is logged.
    mode = "slow_false";
    const slowRes = await runUtterance(ruMinted.permit);
    assert.equal(slowRes.closeCode, 1000);
    assert.ok(slowRes.readyMs >= 0 && slowRes.readyMs < 500, `ready waited too long (${slowRes.readyMs}ms)`);
    assert.equal(writeCalls, 1);
    assert.equal(slowWriteReleasers.length, 1, "slow write must still be pending after ready and close completed");
    slowWriteReleasers[0]!();
    await Promise.all(slowWriteDonePromises);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(await getStoreErrorCount(), countBefore + 1);

    // 4. Async rejection -> `ready` still arrives, dictation succeeds, counter increments +1.
    mode = "reject";
    const rejectRes = await runUtterance(ruMinted.permit);
    assert.equal(rejectRes.closeCode, 1000);
    assert.ok(rejectRes.readyMs >= 0 && rejectRes.readyMs < 500);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(await getStoreErrorCount(), countBefore + 2);

    // 5. Synchronous throw -> `ready` still arrives, dictation succeeds, counter increments +1.
    mode = "sync_throw";
    const syncRes = await runUtterance(ruMinted.permit);
    assert.equal(syncRes.closeCode, 1000);
    assert.ok(syncRes.readyMs >= 0 && syncRes.readyMs < 500);
    assert.equal(await getStoreErrorCount(), countBefore + 3);

    // 6. Warning logs recorded all 3 failures without ever leaking the permit string or raw error messages.
    const ownerWarns = warnLogs.filter((line) => line.includes("failed to record reusable dictation session owner"));
    assert.equal(ownerWarns.length, 3);
    const joinedWarns = ownerWarns.join("\n");
    assert.equal(joinedWarns.includes(ruMinted.permit), false);
    assert.equal(joinedWarns.includes("SYNCHRONOUS_REDIS_SENSITIVE_DETAIL"), false);
    assert.equal(joinedWarns.includes("ASYNC_REDIS_SENSITIVE_DETAIL"), false);

    // 7. Structurally valid reusable hv2 permit with invalid Ed25519 signature (tampered claims or bad sig)
    //    in Authorization header OR subprotocol MUST be rejected 401 before upgrade with ZERO owner writes.
    const writesBeforeForgery = writeCalls;
    const [tag, kid, encodedPayload, sig] = ruMinted.permit.split(".");
    assert.equal(tag, "hv2");
    assert.ok(kid && encodedPayload && sig);
    const decodedClaims = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as Record<string, unknown>;
    const forgedPayload = Buffer.from(JSON.stringify({
      ...decodedClaims,
      sub: randomUUID(),
      qsc: randomUUID(),
    })).toString("base64url");
    const tamperedClaimsPermit = `${tag}.${kid}.${forgedPayload}.${sig}`;
    const badSig = `${sig[0] === "A" ? "B" : "A"}${sig.slice(1)}`;
    const badSigPermit = `${tag}.${kid}.${encodedPayload}.${badSig}`;

    const forgedHeaderReject = await connectExpectHttpRejection(wsUrl, {
      headers: { Authorization: `Bearer ${tamperedClaimsPermit}` },
    });
    assert.equal(forgedHeaderReject.status, 401);
    assert.equal((JSON.parse(forgedHeaderReject.body) as { error: { code: string } }).error.code, "E_PERMIT");

    const badSigHeaderReject = await connectExpectHttpRejection(wsUrl, {
      headers: { Authorization: `Bearer ${badSigPermit}` },
    });
    assert.equal(badSigHeaderReject.status, 401);
    assert.equal((JSON.parse(badSigHeaderReject.body) as { error: { code: string } }).error.code, "E_PERMIT");

    const badSigProtoReject = await connectExpectHttpRejection(wsUrl, {
      protocols: [`bearer.${tamperedClaimsPermit}`],
    });
    assert.equal(badSigProtoReject.status, 401);
    assert.equal((JSON.parse(badSigProtoReject.body) as { error: { code: string } }).error.code, "E_PERMIT");
    assert.equal(writeCalls, writesBeforeForgery, "invalid-signature reusable permits must never trigger session-owner writes");

    // 8. Second `start` on the same WS is refused with 4003 protocol_error by @holtjs/live,
    //    AND per-frame registration without a one-shot latch still handles multiple `ready` frames cleanly
    //    (verified via a mock core emitting two distinct `ready` frames on one socket).
    mode = "reject";
    const dupStartWs = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${ruMinted.permit}` } });
    await new Promise<void>((resolve, reject) => {
      dupStartWs.once("open", resolve);
      dupStartWs.once("error", reject);
    });
    const dupStartFrames: Array<Record<string, unknown>> = [];
    const firstReady = new Promise<void>((resolve) => {
      dupStartWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        dupStartFrames.push(msg);
        if (msg.deck === "ready") resolve();
      });
    });
    const dupClosed = new Promise<{ code: number; reason: string }>((resolve) => {
      dupStartWs.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
    });
    dupStartWs.send(JSON.stringify({ deck: "start", v: 2, sample_rate: 16000, mode: "hold", codec: "opus" }));
    await firstReady;
    dupStartWs.send(JSON.stringify({ deck: "start", v: 2, sample_rate: 16000, mode: "hold", codec: "opus" }));
    const dupCloseRes = await dupClosed;
    assert.equal(dupCloseRes.code, 4003);
    assert.ok(dupStartFrames.some((f) => f.deck === "error" && f.code === "protocol_error"));
    await new Promise((r) => setTimeout(r, 10));

    // Verify per-frame registration (no one-shot latch): if a future @holtjs/live emits multiple `ready`
    // frames on one WS, every distinct `ready.session_id` is recorded.
    const multiReadyRecorded: Array<{ sessionId: string; userId: string; serverId: string; traceId: string }> = [];
    const multiReadyServer = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    const fakeMultiReadyCore = {
      async prepareStream(init: Parameters<typeof runtime.core.prepareStream>[0]) {
        return runtime.core.prepareStream(init);
      },
      cancelTicket(ticket: Parameters<typeof runtime.core.cancelTicket>[0]) {
        runtime.core.cancelTicket(ticket);
      },
      async openStream(sock: Parameters<typeof runtime.core.openStream>[0], ticket: Parameters<typeof runtime.core.openStream>[1]) {
        runtime.core.cancelTicket(ticket as Parameters<typeof runtime.core.cancelTicket>[0]);
        sock.send(JSON.stringify({ deck: "ready", session_id: "multi_ready_s1", trace_id: "11111111111111111111111111111111" }));
        sock.send(JSON.stringify({ deck: "text", text: "he said \"ready\"" }));
        sock.send(JSON.stringify({ deck: "ready", session_id: "multi_ready_s2", trace_id: "22222222222222222222222222222222" }));
        sock.close(1000, "done");
      },
    } as unknown as typeof runtime.core;
    const multiReadyHandle = setupVoiceLiveStreamWebSocket(multiReadyServer, {
      getCore: () => fakeMultiReadyCore,
      recordSessionOwner: async (input) => {
        multiReadyRecorded.push({
          sessionId: input.sessionId,
          userId: input.userId,
          serverId: input.serverId,
          traceId: input.traceId,
        });
        return true;
      },
    });
    await new Promise<void>((resolve) => multiReadyServer.listen(0, "127.0.0.1", resolve));
    const multiPort = (multiReadyServer.address() as AddressInfo).port;
    try {
      const multiWs = new WebSocket(`ws://127.0.0.1:${multiPort}/api/voice/live/v1/stream`, {
        headers: { Authorization: `Bearer ${ruMinted.permit}` },
      });
      const multiClosed = new Promise<number>((resolve) => multiWs.once("close", (code) => resolve(code)));
      assert.equal(await multiClosed, 1000);
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(multiReadyRecorded, [
        { sessionId: "multi_ready_s1", userId, serverId, traceId: "11111111111111111111111111111111" },
        { sessionId: "multi_ready_s2", userId, serverId, traceId: "22222222222222222222222222222222" },
      ]);
    } finally {
      multiReadyHandle.close();
      await new Promise<void>((resolve) => multiReadyServer.close(() => resolve()));
    }
  } finally {
    console.warn = origWarn;
    wsHandle.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.destroy();
    await mockSoniox.close();
  }
});

test("WS /api/voice/live/v1/stream rejects odd-byte pcm16 frames locally with 4003 protocol_error without retrying upstream (#wg-live:#73)", async ({ db }) => {
  void db;
  __resetDrainStateForTests();
  const { serverId, userId } = await seedServerAndUser();
  const mockSoniox = await startMockSonioxServer();
  const sink = new MemoryTraceSink();
  const tracer = new BasicTracer({ sink });

  const runtime = createRaftVoiceLiveCore({
    env: {
      JWT_SECRET: "test-jwt-secret-at-least-32-chars-long",
      SONIOX_API_KEY: "snx_test_odd_pcm_guard",
      SONIOX_REGION: "jp",
    },
    store: createMemoryVoiceLiveStore({ getDatabase: () => getDb() }),
    dial: redirectDialerTo(mockSoniox.url),
    tracer,
  });
  assert.ok(runtime);
  const srv = await startVoiceLiveTestServer(() => runtime);
  try {
    const issued = await runtime.core.issuePermit({
      sub: userId,
      scope: serverId,
      mode: "ws",
      reusable: true,
      maxMs: 60_000,
      dailyLimitS: 3_600,
      origins: ["https://raft.example"],
    });
    assert.equal(issued.ok, true);
    if (!issued.ok) return;

    const ws = new WebSocket(`${srv.wsOrigin}/api/voice/live/v1/stream`, {
      headers: { Origin: "https://raft.example", Authorization: `Bearer ${issued.permit}` },
    });
    const frames: Array<Record<string, unknown>> = [];
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.on("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
    });
    const ready = new Promise<void>((resolve, reject) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        frames.push(msg);
        if (msg.deck === "ready") resolve();
      });
      ws.once("error", reject);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.send(JSON.stringify({ deck: "start", v: 2, sample_rate: 16000, mode: "tap", codec: "pcm16" }));
    await ready;
    ws.send(Buffer.alloc(255, 1));

    const closeRes = await closed;
    assert.equal(closeRes.code, 4003);
    assert.ok(frames.some((f) => f.deck === "error" && f.code === "protocol_error"), "expected protocol_error deck frame");
    assert.equal(mockSoniox.receivedPcmBytes, 0, "odd-byte pcm16 frame must never be forwarded to upstream");

    await new Promise((r) => setTimeout(r, 80));
    const summaries = sink.getAllLogEvents().filter((e) => e.name === VOICE_DICTATION_SUMMARY_EVENT);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]!.attrs?.end_reason, "protocol_error");
    assert.equal(summaries[0]!.attrs?.close_code, 4003);
    assert.equal(summaries[0]!.attrs?.retries, 0);
  } finally {
    await srv.close();
    await runtime.destroy();
    await mockSoniox.close();
  }
});
