// End-to-end tests for `dictation_internal_v0` cutover, instant rollback,
// internal feedback sink, and `source-available` single-key auto-enable (#wg-live:#67).
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import { OPUS_FRAMES_CONTENT_TYPE, packOpusFrames } from "@holtjs/live/opus";
import { wsDialer } from "@holtjs/live/server/node";
import type { WsDialer } from "@holtjs/live/server/core";
import {
  VOICE_DICTATION_DICTIONARY_FLAG_KEY,
  VOICE_DICTATION_FEATURE_FLAG_KEY,
  VOICE_DICTATION_INTERNAL_FLAG_KEY,
  VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY,
  VOICE_DICTATION_VIA_ACCEL_FLAG_KEY,
} from "@botiverse/raft-shared";
import { eq } from "drizzle-orm";
import { dbTest as test } from "../test/integration/dbTest";
import { tokenForHuman } from "../test/integration/credentials";
import { setEditionForTest } from "../test/edition";
import { getDb } from "../db/index";
import { featureFlagRules, featureFlags, serverMembers, servers, users, voiceDictationQuotaBuckets } from "../db/schema";
import { createApp } from "../app";
import { evaluateFeatureFlag } from "../services/featureFlagService";
import type { HoltLiveDictationClient } from "../services/holtLiveDictationClient";
import {
  resetVoiceDictationRateLimitForTests,
  setHoltLiveDictationClientForTests,
  setVoiceLiveCoreForTests,
} from "../services/voiceDictationService";
import {
  loadDictationSessionOwner,
  recordDictationSessionOwner,
  resetVoiceFeedbackStateForTests,
} from "../services/voiceFeedbackService";
import { createRaftVoiceLiveCore, type RaftVoiceLiveRuntime } from "../services/voiceLive/core";
import { createMemoryVoiceLiveStore } from "../services/voiceLive/store";
import { setupVoiceLiveStreamWebSocket } from "./voiceLive";

const SILENT_OPUS_20MS = Uint8Array.from([0xf8, 0xff, 0xfe]);

async function seedServerMember() {
  const db = getDb();
  const userId = randomUUID();
  const serverId = randomUUID();
  const email = `vlsw-${userId.slice(0, 8)}@example.test`;
  await db.insert(users).values({
    id: userId,
    name: `vlsw-u-${userId.slice(0, 8)}`,
    email,
    passwordHash: "unused",
    emailVerified: true,
  });
  await db.insert(servers).values({
    id: serverId,
    name: "Voice Live Switch Server",
    slug: `vlsw-${serverId.slice(0, 8)}`,
    ownerId: userId,
  });
  await db.insert(serverMembers).values({
    serverId,
    userId,
    role: "owner",
  });
  const token = await tokenForHuman(email);
  return { serverId, userId, token };
}

async function enableServerFlag(flagKey: string, serverId: string, variant?: string) {
  const db = getDb();
  await db
    .insert(featureFlags)
    .values({
      key: flagKey,
      randomizationUnit: "server",
      salt: "test-salt",
      defaultEnabled: false,
      enabled: true,
    })
    .onConflictDoNothing();
  await db.insert(featureFlagRules).values({
    id: randomUUID(),
    flagKey,
    stage: "server",
    priority: 0,
    decision: "allow",
    values: [serverId],
    ...(variant ? { variant } : {}),
  });
}

async function startMockSoniox(): Promise<{ url: string; close(): Promise<void> }> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const { port } = wss.address() as AddressInfo;
  wss.on("connection", (ws) => {
    let sawConfig = false;
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
      if (!sawConfig) {
        sawConfig = true;
        ws.send(JSON.stringify({ tokens: [] }));
      } else if (text === "") {
        ws.send(JSON.stringify({ tokens: [{ text: "内置听写测试成功", is_final: true }], finished: true }));
        ws.close(1000, "done");
      }
    });
  });
  return {
    url: `ws://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => {
      for (const c of wss.clients) c.terminate();
      wss.close(() => resolve());
    }),
  };
}

function redirectDialerTo(localUrl: string): WsDialer {
  const realDial = wsDialer(WebSocket as unknown as Parameters<typeof wsDialer>[0]);
  return (_u, headers, opts) => realDial(localUrl, headers, opts);
}

test("dictation_internal_v0 routes v2 WS/HTTP/reusable permits & feedback to Raft's built-in engine, ignores holt accel, enforces PG quota, and rolls back cleanly on flag-off", async ({ db }) => {
  void db;
  resetVoiceDictationRateLimitForTests();
  const { serverId, userId, token } = await seedServerMember();
  const mockSoniox = await startMockSoniox();

  let externalPermitCalls = 0;
  let externalFeedbackCalls = 0;
  const fakeExternalClient: HoltLiveDictationClient = {
    async issueDictationPermit() {
      throw new Error("v1 unused");
    },
    async issueDictationPermitV2() {
      externalPermitCalls++;
      return {
        permit: "hv2.ext.dummy",
        url: "wss://live.external.test/v1/stream",
        ttlMs: 60_000,
        maxDurationMs: 600_000,
        jti: `ext_${randomUUID().slice(0, 8)}`,
        quota: {
          usedSeconds: 0,
          limitSeconds: 7200,
          remainingSeconds: 7200,
          resetsAt: "2026-12-07T00:00:00.000Z",
        },
      };
    },
    async submitFeedback() {
      externalFeedbackCalls++;
    },
  };

  let runtime: RaftVoiceLiveRuntime | null = createRaftVoiceLiveCore({
    env: {
      JWT_SECRET: "test-jwt-secret-at-least-32-chars-long",
      SONIOX_API_KEY: "snx_test_internal_switch_key",
      SONIOX_REGION: "jp",
    },
    store: createMemoryVoiceLiveStore({ getDatabase: () => getDb() }),
    dial: redirectDialerTo(mockSoniox.url),
  });
  assert.ok(runtime);

  const app = createApp({ voiceLiveCore: () => runtime?.core ?? null });
  const server = http.createServer(app);
  const wsHandle = setupVoiceLiveStreamWebSocket(server, { getCore: () => runtime?.core ?? null });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const prevPublicUrl = process.env.VOICE_DICTATION_PUBLIC_URL;
  process.env.VOICE_DICTATION_PUBLIC_URL = baseUrl;

  setHoltLiveDictationClientForTests(fakeExternalClient);
  setVoiceLiveCoreForTests(runtime.core);

  try {
    await enableServerFlag(VOICE_DICTATION_FEATURE_FLAG_KEY, serverId);
    await enableServerFlag(VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY, serverId);
    // Even with dictation_via_accel_v0 enabled, internal mode MUST stay on Raft's own URL.
    await enableServerFlag(VOICE_DICTATION_VIA_ACCEL_FLAG_KEY, serverId, "wss://accel.external.test/v1/stream");

    const postPermit = (body: Record<string, unknown>) =>
      fetch(`${baseUrl}/api/voice/dictation/permits`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Server-Id": serverId,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

    // 1. With dictation_internal_v0 OFF (cloud default): routes to external holt-live (accel).
    const offRes = await postPermit({ v: 2 });
    assert.equal(offRes.status, 201);
    const offBody = (await offRes.json()) as { url: string; streamUrlSource: string };
    assert.equal(offBody.url, "wss://accel.external.test/v1/stream");
    assert.equal(offBody.streamUrlSource, "accel");
    assert.equal(externalPermitCalls, 1);

    // 2. Turn dictation_internal_v0 ON for this server.
    await enableServerFlag(VOICE_DICTATION_INTERNAL_FLAG_KEY, serverId);

    // 2a. Single-use WS permit -> Raft's own /api/voice/live/v1/stream, connects & transcribes end-to-end!
    const wsPermitRes = await postPermit({ v: 2, language: "zh" });
    assert.equal(wsPermitRes.status, 201);
    const wsPermit = (await wsPermitRes.json()) as {
      permit: string;
      url: string;
      fallbackUrl?: string;
      sessionId: string;
      streamUrlSource: string;
      clientPolicy: { audioCodecs: string[]; httpFallback: boolean; reusablePermit: boolean };
    };
    assert.equal(wsPermit.url, `ws://127.0.0.1:${port}/api/voice/live/v1/stream`);
    assert.equal(wsPermit.fallbackUrl, undefined);
    assert.equal(wsPermit.streamUrlSource, "internal");
    assert.deepEqual(wsPermit.clientPolicy.audioCodecs, ["opus", "pcm16"]);
    assert.equal(wsPermit.clientPolicy.httpFallback, true);
    assert.equal(wsPermit.clientPolicy.reusablePermit, true);
    assert.equal(externalPermitCalls, 1, "external holt-live must NOT be called when dictation_internal_v0 is ON");

    const clientWs = new WebSocket(wsPermit.url, [`bearer.${wsPermit.permit}`]);
    const frames: Array<Record<string, unknown>> = [];
    const wsClosed = new Promise<number>((resolve) => clientWs.once("close", (c) => resolve(c)));
    await new Promise<void>((resolve, reject) => {
      clientWs.once("open", resolve);
      clientWs.once("error", reject);
    });
    const readyP = new Promise<void>((resolve) => {
      clientWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        frames.push(msg);
        if (msg.deck === "ready") resolve();
      });
    });
    clientWs.send(JSON.stringify({ deck: "start", v: 2, sample_rate: 16000, mode: "hold", codec: "opus" }));
    await readyP;
    clientWs.send(SILENT_OPUS_20MS);
    clientWs.send(JSON.stringify({ deck: "stop" }));
    assert.equal(await wsClosed, 1000);
    assert.ok(frames.some((f) => f.deck === "text" && f.text === "内置听写测试成功"));

    // 2b. Feedback for internal session succeeds 204 WITHOUT calling external holt-live (even with client=null!).
    setHoltLiveDictationClientForTests(null);
    const fbRes = await fetch(`${baseUrl}/api/voice/dictation/feedback`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Server-Id": serverId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: wsPermit.sessionId,
        rating: "good",
        tags: ["wrong_word"],
        note: "PRIVATE_NOTE_NEVER_FORWARDED_TO_EXTERNAL",
      }),
    });
    assert.equal(fbRes.status, 204);
    assert.equal(externalFeedbackCalls, 0);

    // 2c. HTTP fallback permit (`mode: "http"`) -> Raft's own /api/voice/live/v1/dictate and transcribes!
    const httpPermitRes = await postPermit({ v: 2, mode: "http" });
    assert.equal(httpPermitRes.status, 201);
    const httpPermit = (await httpPermitRes.json()) as { permit: string; url: string; streamUrlSource: string };
    assert.equal(httpPermit.url, `http://127.0.0.1:${port}/api/voice/live/v1/dictate`);
    assert.equal(httpPermit.streamUrlSource, "internal");

    const dictateRes = await fetch(httpPermit.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${httpPermit.permit}`,
        "Content-Type": OPUS_FRAMES_CONTENT_TYPE,
      },
      body: Buffer.from(packOpusFrames([SILENT_OPUS_20MS])),
    });
    assert.equal(dictateRes.status, 200);
    assert.equal(((await dictateRes.json()) as { text: string }).text, "内置听写测试成功");

    // 2d. Reusable v3 permit -> returns ttlMs + reusable:true + internal WS URL.
    const ruRes = await postPermit({ v: 2, reusable: true });
    assert.equal(ruRes.status, 201);
    const ruBody = (await ruRes.json()) as { url: string; reusable?: boolean; ttlMs?: number; streamUrlSource: string };
    assert.equal(ruBody.url, `ws://127.0.0.1:${port}/api/voice/live/v1/stream`);
    assert.equal(ruBody.reusable, true);
    assert.ok((ruBody.ttlMs ?? 0) >= 3_000_000);
    assert.equal(ruBody.streamUrlSource, "internal");

    // 2e. Forged Origin + Host headers MUST NOT inject attacker origin into permit when VOICE_DICTATION_PUBLIC_URL is set.
    const forgedPermitRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const payload = JSON.stringify({ v: 2, mode: "http" });
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/api/voice/dictation/permits",
          headers: {
            Host: "evil.example",
            Origin: "https://evil.example",
            Authorization: `Bearer ${token}`,
            "X-Server-Id": serverId,
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        },
      );
      req.on("error", reject);
      req.end(payload);
    });
    assert.equal(forgedPermitRes.status, 201);
    const forgedPermit = (JSON.parse(forgedPermitRes.body) as { permit: string; url: string });
    const evilDictateRes = await fetch(forgedPermit.url, {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        Authorization: `Bearer ${forgedPermit.permit}`,
        "Content-Type": OPUS_FRAMES_CONTENT_TYPE,
      },
      body: Buffer.from(packOpusFrames([SILENT_OPUS_20MS])),
    });
    assert.equal(evilDictateRes.status, 403);
    assert.equal(((await evilDictateRes.json()) as { error: { code: string } }).error.code, "E_ORIGIN");

    // 3. Fail-closed when internal engine is unconfigured (never silently falls back to external holt-live!).
    setHoltLiveDictationClientForTests(fakeExternalClient);
    setVoiceLiveCoreForTests(null);
    const unconfRes = await postPermit({ v: 2 });
    assert.equal(unconfRes.status, 503);
    assert.equal(externalPermitCalls, 1);

    // 4. Quota exceeded in PG returns 429 dictation_quota_exceeded.
    setVoiceLiveCoreForTests(runtime.core);
    const today = new Date().toISOString().slice(0, 10);
    await getDb()
      .insert(voiceDictationQuotaBuckets)
      .values({
        id: randomUUID(),
        serverId,
        userId,
        bucketDate: today,
        permitCount: 0,
        meteredSeconds: 0,
        v2CommittedSeconds: 7200,
      })
      .onConflictDoUpdate({
        target: [
          voiceDictationQuotaBuckets.serverId,
          voiceDictationQuotaBuckets.userId,
          voiceDictationQuotaBuckets.bucketDate,
        ],
        set: { v2CommittedSeconds: 7200 },
      });
    const quotaRes = await postPermit({ v: 2 });
    assert.equal(quotaRes.status, 429);
    assert.equal(((await quotaRes.json()) as { code: string }).code, "dictation_quota_exceeded");

    // 5. Instant rollback: flipping dictation_internal_v0 OFF routes immediately back to external holt-live!
    await getDb()
      .update(featureFlags)
      .set({ enabled: false })
      .where(eq(featureFlags.key, VOICE_DICTATION_INTERNAL_FLAG_KEY));
    const rolledBack = await postPermit({ v: 2 });
    assert.equal(rolledBack.status, 201);
    assert.equal(externalPermitCalls, 2);
  } finally {
    if (prevPublicUrl === undefined) delete process.env.VOICE_DICTATION_PUBLIC_URL;
    else process.env.VOICE_DICTATION_PUBLIC_URL = prevPublicUrl;
    setHoltLiveDictationClientForTests(undefined);
    setVoiceLiveCoreForTests(undefined);
    wsHandle.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime?.destroy();
    await mockSoniox.close();
  }
});

test("source-available edition auto-enables built-in voice dictation with ONLY SONIOX_API_KEY (zero DB flags, zero holt-live config), while cloud stays off", async ({ db }) => {
  void db;
  resetVoiceDictationRateLimitForTests();
  const { serverId, userId, token } = await seedServerMember();

  const prevSoniox = process.env.SONIOX_API_KEY;
  const prevHoltUrl = process.env.HOLT_LIVE_URL;
  const prevHoltToken = process.env.HOLT_LIVE_DICTATION_API_TOKEN;
  const prevPublicUrl = process.env.VOICE_DICTATION_PUBLIC_URL;

  process.env.SONIOX_API_KEY = "snx_self_hosted_single_key";
  delete process.env.HOLT_LIVE_URL;
  delete process.env.HOLT_LIVE_DICTATION_API_TOKEN;
  delete process.env.VOICE_DICTATION_PUBLIC_URL;

  const runtime = createRaftVoiceLiveCore({
    env: {
      JWT_SECRET: "test-jwt-secret-at-least-32-chars-long",
      SONIOX_API_KEY: "snx_self_hosted_single_key",
    },
    store: createMemoryVoiceLiveStore({ getDatabase: () => getDb() }),
  });
  assert.ok(runtime);
  setHoltLiveDictationClientForTests(null);
  setVoiceLiveCoreForTests(runtime.core);

  const app = createApp({ voiceLiveCore: runtime.core });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. On cloud edition (default): zero DB flags -> voice_dictation_v1 & dictation_internal_v0 stay OFF (and absent from /api/client-config).
    const cloudVoice = await evaluateFeatureFlag({ key: VOICE_DICTATION_FEATURE_FLAG_KEY, serverId, userId });
    const cloudInternal = await evaluateFeatureFlag({ key: VOICE_DICTATION_INTERNAL_FLAG_KEY, serverId, userId });
    assert.equal(cloudVoice.enabled, false);
    assert.equal(cloudInternal.enabled, false);
    const cloudClientConfig = await fetch(`${baseUrl}/api/client-config?platform=mobile&serverId=${serverId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(cloudClientConfig.status, 200);
    assert.equal(((await cloudClientConfig.json()) as { flags: Record<string, boolean> }).flags[VOICE_DICTATION_FEATURE_FLAG_KEY], undefined);

    // 2. On source-available edition: ONLY SONIOX_API_KEY -> auto-enabled out of the box (both evaluate AND /api/client-config for web/mobile)!
    setEditionForTest("source-available");
    const shVoice = await evaluateFeatureFlag({ key: VOICE_DICTATION_FEATURE_FLAG_KEY, serverId, userId });
    const shInternal = await evaluateFeatureFlag({ key: VOICE_DICTATION_INTERNAL_FLAG_KEY, serverId, userId });
    assert.equal(shVoice.enabled, true);
    assert.equal(shInternal.enabled, true);
    for (const platform of ["web", "mobile"] as const) {
      const ccRes = await fetch(`${baseUrl}/api/client-config?platform=${platform}&serverId=${serverId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(ccRes.status, 200);
      const ccBody = (await ccRes.json()) as { flags: Record<string, boolean> };
      assert.equal(ccBody.flags[VOICE_DICTATION_FEATURE_FLAG_KEY], true, `client-config (${platform}) must auto-enable voice_dictation_v1`);
      assert.equal(ccBody.flags[VOICE_DICTATION_INTERNAL_FLAG_KEY], undefined, "server-only dictation_internal_v0 must not leak into client-config");
      // Retired voice_dictation_dictionary_v0 still reaches old clients that read it (deployment answer: always on).
      assert.equal(ccBody.flags[VOICE_DICTATION_DICTIONARY_FLAG_KEY], true, `client-config (${platform}) must keep answering voice_dictation_dictionary_v0`);
    }

    // Mint permit directly using request origin fallback (no VOICE_DICTATION_PUBLIC_URL or SERVER_URL!).
    const permitRes = await fetch(`${baseUrl}/api/voice/dictation/permits`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Server-Id": serverId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ v: 2 }),
    });
    assert.equal(permitRes.status, 201);
    const body = (await permitRes.json()) as {
      url: string;
      streamUrlSource: string;
      clientPolicy: { audioCodecs: string[]; httpFallback: boolean; reusablePermit: boolean };
    };
    assert.equal(body.url, `ws://127.0.0.1:${port}/api/voice/live/v1/stream`);
    assert.equal(body.streamUrlSource, "internal");
    assert.deepEqual(body.clientPolicy.audioCodecs, ["opus", "pcm16"]);
    assert.equal(body.clientPolicy.httpFallback, true);
    assert.equal(body.clientPolicy.reusablePermit, true);

    // 3. Explicit DB kill switch STILL overrides self-hosted auto-enable, AND a DB row scoped
    //    to `clientPlatforms: ["web"]` must NOT leak into `platform=mobile` client-config.
    await getDb().insert(featureFlags).values([
      {
        key: VOICE_DICTATION_FEATURE_FLAG_KEY,
        randomizationUnit: "server",
        salt: "test",
        defaultEnabled: false,
        enabled: true,
        killSwitch: true,
      },
      {
        key: VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY,
        randomizationUnit: "server",
        salt: "test",
        defaultEnabled: true,
        enabled: true,
        clientPlatforms: ["web"],
      },
    ]);
    const killed = await evaluateFeatureFlag({ key: VOICE_DICTATION_FEATURE_FLAG_KEY, serverId, userId });
    assert.equal(killed.enabled, false);
    assert.equal(killed.reason, "kill_switch");
    const mobileAfterOverride = await fetch(`${baseUrl}/api/client-config?platform=mobile&serverId=${serverId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(mobileAfterOverride.status, 200);
    const mobileFlags = ((await mobileAfterOverride.json()) as { flags: Record<string, boolean> }).flags;
    assert.equal(mobileFlags[VOICE_DICTATION_FEATURE_FLAG_KEY], undefined);
    assert.equal(mobileFlags[VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY], undefined);
  } finally {
    setEditionForTest("cloud");
    if (prevSoniox === undefined) delete process.env.SONIOX_API_KEY;
    else process.env.SONIOX_API_KEY = prevSoniox;
    if (prevHoltUrl === undefined) delete process.env.HOLT_LIVE_URL;
    else process.env.HOLT_LIVE_URL = prevHoltUrl;
    if (prevHoltToken === undefined) delete process.env.HOLT_LIVE_DICTATION_API_TOKEN;
    else process.env.HOLT_LIVE_DICTATION_API_TOKEN = prevHoltToken;
    if (prevPublicUrl === undefined) delete process.env.VOICE_DICTATION_PUBLIC_URL;
    else process.env.VOICE_DICTATION_PUBLIC_URL = prevPublicUrl;
    setHoltLiveDictationClientForTests(undefined);
    setVoiceLiveCoreForTests(undefined);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.destroy();
  }
});

test("reusable internal dictation registers per-utterance ready.session_id ownership for /feedback, skips idle warm sockets, and rejects cross-user/cross-server/permit-jti feedback with 404", async ({ db }) => {
  void db;
  resetVoiceDictationRateLimitForTests();
  resetVoiceFeedbackStateForTests();
  const { serverId, userId, token } = await seedServerMember();

  // Seed a second member in the SAME server (for cross-user 404 check) and a second server
  // for the SAME user (for cross-server 404 check).
  const otherUserId = randomUUID();
  const otherUserEmail = `vlsw-other-${otherUserId.slice(0, 8)}@example.test`;
  const otherServerId = randomUUID();
  await getDb().insert(users).values({
    id: otherUserId,
    name: `vlsw-u-${otherUserId.slice(0, 8)}`,
    email: otherUserEmail,
    passwordHash: "unused",
    emailVerified: true,
  });
  await getDb().insert(serverMembers).values({
    serverId,
    userId: otherUserId,
    role: "member",
  });
  await getDb().insert(servers).values({
    id: otherServerId,
    name: "Other Voice Live Server",
    slug: `vlsw-other-${otherServerId.slice(0, 8)}`,
    ownerId: userId,
  });
  await getDb().insert(serverMembers).values({
    serverId: otherServerId,
    userId,
    role: "owner",
  });
  const otherUserToken = await tokenForHuman(otherUserEmail);

  const mockSoniox = await startMockSoniox();
  const recordedOwners: Array<Parameters<typeof recordDictationSessionOwner>[0]> = [];

  const runtime = createRaftVoiceLiveCore({
    env: {
      JWT_SECRET: "test-jwt-secret-at-least-32-chars-long",
      SONIOX_API_KEY: "snx_test_reusable_feedback_key",
      SONIOX_REGION: "jp",
    },
    store: createMemoryVoiceLiveStore({ getDatabase: () => getDb() }),
    dial: redirectDialerTo(mockSoniox.url),
  });
  assert.ok(runtime);

  const app = createApp({ voiceLiveCore: () => runtime.core });
  const server = http.createServer(app);
  const wsHandle = setupVoiceLiveStreamWebSocket(server, {
    getCore: () => runtime.core,
    recordSessionOwner: async (input) => {
      recordedOwners.push(input);
      return recordDictationSessionOwner(input);
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const prevPublicUrl = process.env.VOICE_DICTATION_PUBLIC_URL;
  process.env.VOICE_DICTATION_PUBLIC_URL = baseUrl;

  setHoltLiveDictationClientForTests(null);
  setVoiceLiveCoreForTests(runtime.core);

  try {
    await enableServerFlag(VOICE_DICTATION_FEATURE_FLAG_KEY, serverId);
    await enableServerFlag(VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY, serverId);
    await enableServerFlag(VOICE_DICTATION_INTERNAL_FLAG_KEY, serverId);
    await enableServerFlag(VOICE_DICTATION_FEATURE_FLAG_KEY, otherServerId);
    await enableServerFlag(VOICE_DICTATION_INTERNAL_FLAG_KEY, otherServerId);

    const postFeedback = (authToken: string, targetServerId: string, body: Record<string, unknown>) =>
      fetch(`${baseUrl}/api/voice/dictation/feedback`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authToken}`,
          "X-Server-Id": targetServerId,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

    // 1. Mint a 1-hour reusable permit: minting MUST NOT register permit.jti as a feedback session.
    const permitRes = await fetch(`${baseUrl}/api/voice/dictation/permits`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Server-Id": serverId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ v: 2, reusable: true }),
    });
    assert.equal(permitRes.status, 201);
    const ruPermit = (await permitRes.json()) as {
      permit: string;
      url: string;
      sessionId: string;
      reusable: boolean;
      streamUrlSource: string;
    };
    assert.equal(ruPermit.reusable, true);
    assert.equal(ruPermit.streamUrlSource, "internal");
    assert.equal(await loadDictationSessionOwner(ruPermit.sessionId), null);
    assert.equal(recordedOwners.length, 0);

    const mintJtiFb = await postFeedback(token, serverId, {
      sessionId: ruPermit.sessionId,
      clientMetrics: { dictatedChars: 5, sentChars: 5, editDistance: 0, editRatio: 0, sentAsIs: true, clientPlatform: "mobile" },
    });
    assert.equal(mintJtiFb.status, 404);
    assert.equal(((await mintJtiFb.json()) as { code?: string }).code, "voice_session_not_found");

    // 2. Warm preconnected WS that closes without sending `{ deck: "start" }` MUST produce ZERO writes.
    const warmWs = new WebSocket(ruPermit.url, [`bearer.${ruPermit.permit}`]);
    await new Promise<void>((resolve, reject) => {
      warmWs.once("open", resolve);
      warmWs.once("error", reject);
    });
    const warmClosed = new Promise<void>((resolve) => warmWs.once("close", () => resolve()));
    await new Promise((r) => setTimeout(r, 30));
    warmWs.close(1000, "idle_recycle");
    await warmClosed;
    assert.equal(recordedOwners.length, 0, "idle warm reusable connection must never write session ownership");

    // Helper to run one complete reusable dictation utterance via Bearer header (Mobile) or subprotocol (Web).
    const runReusableUtterance = async (authMode: "bearer_header" | "subprotocol"): Promise<{ sessionId: string; traceId: string }> => {
      const ws = authMode === "bearer_header"
        ? new WebSocket(ruPermit.url, { headers: { Authorization: `Bearer ${ruPermit.permit}` } })
        : new WebSocket(ruPermit.url, [`bearer.${ruPermit.permit}`]);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const readyP = new Promise<{ sessionId: string; traceId: string }>((resolve) => {
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
          if (msg.deck === "ready") {
            resolve({
              sessionId: String(msg.session_id ?? ""),
              traceId: String(msg.trace_id ?? ""),
            });
          }
        });
      });
      const closedP = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
      ws.send(JSON.stringify({ deck: "start", v: 2, sample_rate: 16000, mode: "hold", codec: "opus" }));
      const readyMeta = await readyP;
      ws.send(SILENT_OPUS_20MS);
      ws.send(JSON.stringify({ deck: "stop" }));
      assert.equal(await closedP, 1000);
      assert.ok(readyMeta.sessionId.length > 0);
      return readyMeta;
    };

    // 3. Utterance 1 via Authorization: Bearer (Mobile 1.37.0 path): feedback with clientMetrics returns 204!
    const u1 = await runReusableUtterance("bearer_header");
    assert.notEqual(u1.sessionId, ruPermit.sessionId, "utterance session_id must be distinct from reusable permit jti");
    assert.equal(recordedOwners.length, 1);
    const owner1 = await loadDictationSessionOwner(u1.sessionId);
    assert.ok(owner1);
    assert.equal(owner1.userId, userId);
    assert.equal(owner1.serverId, serverId);
    assert.equal(owner1.streamUrlSource, "internal");
    assert.equal(owner1.traceId, u1.traceId);

    const fb1 = await postFeedback(token, serverId, {
      sessionId: u1.sessionId,
      clientMetrics: {
        dictatedChars: 18,
        sentChars: 18,
        editDistance: 0,
        editRatio: 0,
        sentAsIs: true,
        clientPlatform: "mobile",
      },
    });
    assert.equal(fb1.status, 204);

    // 4. Utterance 2 on the SAME reusable permit via Sec-WebSocket-Protocol (Web/Desktop path): distinct session_id also returns 204!
    const u2 = await runReusableUtterance("subprotocol");
    assert.notEqual(u2.sessionId, u1.sessionId);
    assert.notEqual(u2.sessionId, ruPermit.sessionId);
    assert.equal(recordedOwners.length, 2);

    const fb2 = await postFeedback(token, serverId, {
      sessionId: u2.sessionId,
      rating: "good",
      clientMetrics: {
        dictatedChars: 10,
        sentChars: 10,
        editDistance: 0,
        editRatio: 0,
        sentAsIs: true,
        clientPlatform: "web",
      },
    });
    assert.equal(fb2.status, 204);

    // 5. Cross-user isolation: another member in the SAME server submitting u1.sessionId MUST still get 404.
    const crossUserFb = await postFeedback(otherUserToken, serverId, {
      sessionId: u1.sessionId,
      rating: "bad",
      tags: ["wrong_word"],
    });
    assert.equal(crossUserFb.status, 404);
    assert.equal(((await crossUserFb.json()) as { code?: string }).code, "voice_session_not_found");

    // 6. Cross-server isolation: the SAME user submitting u1.sessionId against a DIFFERENT server MUST still get 404.
    const crossServerFb = await postFeedback(token, otherServerId, {
      sessionId: u1.sessionId,
      clientMetrics: { sentAsIs: true, clientPlatform: "mobile" },
    });
    assert.equal(crossServerFb.status, 404);
    assert.equal(((await crossServerFb.json()) as { code?: string }).code, "voice_session_not_found");

    // 7. Reusable permit jti itself remains rejected with 404 even after utterances ran on it.
    const mintJtiAfterFb = await postFeedback(token, serverId, {
      sessionId: ruPermit.sessionId,
      rating: "good",
    });
    assert.equal(mintJtiAfterFb.status, 404);
  } finally {
    if (prevPublicUrl === undefined) delete process.env.VOICE_DICTATION_PUBLIC_URL;
    else process.env.VOICE_DICTATION_PUBLIC_URL = prevPublicUrl;
    setHoltLiveDictationClientForTests(undefined);
    setVoiceLiveCoreForTests(undefined);
    wsHandle.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.destroy();
    await mockSoniox.close();
  }
});
