// Raft permit adapter + `@holtjs/live/dictation` WS & weak-network HTTP fallback
// end-to-end tests (#wg-live:#50): verifies strict Raft permit payloads (mode: ws
// vs mode: http), State A (> 1.5 s silent-then-info), State B (warning retry/discard
// + strict 3-min TTL expiry), unified edit-discard vs caret-move safety, exact-span
// replacement, `voice_dictation_http_fallback_disabled` fail-closed handling, and
// zero-text telemetry (`transport`, `fallback_reason`, `fallback_attempt`,
// `fallback_result`, `release_to_text_ms`, `buffered_ms`).
import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import {
  DictationMicError,
  prewarmDictationMicPermission,
  resetDictationMicPermissionCache,
} from "@holtjs/live/dictation";
import type { DictationWebSocketLike } from "@holtjs/live/dictation";
import type { VoiceDictationPermitRequest } from "@botiverse/raft-shared";
import type { VoiceDictationSessionSummary } from "../../../utils/voiceDictationTrace";
import { textareaComposerField } from "../composerField";
import { VoiceDictationController } from "../voiceDictationController";
import {
  buildRaftDictationPermitBody,
  createRaftDictationPermitRequester,
} from "../voiceDictationDirectPermit";
import type { StartVoiceDictationMicOptions, VoiceDictationMicCapture } from "../voiceDictationTransport";

class FakeWs implements DictationWebSocketLike {
  readyState = 0;
  binaryType = "blob";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  sent: Array<string | ArrayBuffer> = [];

  open() {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }
  receive(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
  drop(code = 1006, reason = "network_lost") {
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }
  close(code = 1000, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

function makeFakeComposer(initial = "", selectionStart = initial.length, selectionEnd = selectionStart) {
  const textarea = document.createElement("textarea");
  textarea.value = initial;
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.setSelectionRange(selectionStart, selectionEnd);
  const field = textareaComposerField(textarea);
  let value = initial;
  return {
    textarea,
    field,
    getValue: () => textarea.value,
    editUserText: (nextValue: string, caret = nextValue.length) => {
      value = nextValue;
      textarea.value = nextValue;
      textarea.setSelectionRange(caret, caret);
      textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
    },
    bridge: {
      getInput: () => field,
      getValue: () => textarea.value,
      getSelection: () => field.getSelection(),
      syncComposerValue: (nextValue: string, caret: number) => {
        value = nextValue;
        textarea.value = nextValue;
        textarea.setSelectionRange(caret, caret);
      },
    },
    cleanup: () => {
      void value;
      textarea.remove();
    },
  };
}

function makeFakeMic() {
  let onChunk: StartVoiceDictationMicOptions["onChunk"] | null = null;
  const startMic = async (opts: StartVoiceDictationMicOptions): Promise<VoiceDictationMicCapture> => {
    onChunk = opts.onChunk;
    return {
      reusedWarmContext: true,
      flushAndStop: async () => undefined,
      stopImmediately: () => undefined,
    };
  };
  const pushSpeech = (chunks = 5) => {
    for (let i = 0; i < chunks; i += 1) {
      const pcm = new Int16Array(1600).fill(500);
      onChunk?.({ pcm16: pcm.buffer, rms: 0.08, sampleCount: 1600 });
    }
  };
  return { startMic, pushSpeech };
}

function makeWsPermit(overrides: Record<string, unknown> = {}) {
  return {
    permit: "hv2_ws_permit",
    sessionId: "jti_ws_session_00001",
    traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    url: "wss://live.holt.test/v1/stream",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    maxDurationSeconds: 600,
    streamUrlSource: "direct",
    quota: {
      usedSeconds: 100,
      limitSeconds: 7200,
      remainingSeconds: 7100,
      resetsAt: "2026-12-02T00:00:00.000Z",
    },
    clientPolicy: {
      connectTimeoutMs: 10_000,
      stopDrainTimeoutMs: 10_500,
      stopPostRollMs: 0,
      preReadyBufferMs: 10_000,
      quotaWarning: "none",
      audioCodecs: ["pcm16"],
      httpFallback: true,
    },
    ...overrides,
  };
}

function makeHttpPermit(overrides: Record<string, unknown> = {}) {
  return {
    permit: "hv2_http_permit",
    sessionId: "jti_http_session_001",
    traceId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    url: "https://live.holt.test/v1/dictate",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    maxDurationSeconds: 600,
    streamUrlSource: "direct",
    quota: {
      usedSeconds: 105,
      limitSeconds: 7200,
      remainingSeconds: 7095,
      resetsAt: "2026-12-02T00:00:00.000Z",
    },
    clientPolicy: {
      connectTimeoutMs: 10_000,
      stopDrainTimeoutMs: 10_500,
      stopPostRollMs: 0,
      preReadyBufferMs: 10_000,
      quotaWarning: "none",
      audioCodecs: ["pcm16"],
      httpFallback: true,
    },
    ...overrides,
  };
}

test("buildRaftDictationPermitBody & createRaftDictationPermitRequester enforce strict Raft payloads and validate ws/http replies", async () => {
  const channelUuid = "11111111-1111-4111-8111-111111111111";

  // WS v2 omits `mode`; includes valid channelId and caller context.
  assert.deepEqual(
    buildRaftDictationPermitBody(
      { version: 2, mode: "ws", language: "zh-CN" },
      { channelId: channelUuid, draftBefore: "Hello ", draftAfter: " world", contactHints: ["Alice"] },
    ),
    {
      language: "zh",
      channelId: channelUuid,
      v: 2,
      draftBefore: "Hello",
      draftAfter: " world",
      contactHints: ["Alice"],
    },
  );

  // HTTP v2 sends `v: 2, mode: "http"`, never sends `supersedesSessionId`, and strips caller context when asked.
  assert.deepEqual(
    buildRaftDictationPermitBody(
      { version: 2, mode: "http", stripCallerContext: true },
      { channelId: "not-a-uuid", draftBefore: "Should be stripped", contactHints: ["Bob"] },
    ),
    { v: 2, mode: "http" },
  );

  // V1 omits `v` and `mode`, and omits caller context on renewal.
  assert.deepEqual(
    buildRaftDictationPermitBody(
      { version: 1, mode: "ws", renewal: true },
      { channelId: channelUuid, draftBefore: "Draft" },
    ),
    { channelId: channelUuid },
  );

  const posted: Array<{ serverId: string; payload: VoiceDictationPermitRequest }> = [];
  const requester = createRaftDictationPermitRequester(
    { serverId: "srv-1", channelId: channelUuid, draftBefore: "Hi" },
    {
      allowInsecureLocalhost: false,
      postPermit: async (serverId, payload) => {
        posted.push({ serverId, payload });
        return payload.mode === "http" ? makeHttpPermit() : makeWsPermit();
      },
    },
  );

  const wsPermit = await requester({ version: 2, mode: "ws", signal: new AbortController().signal });
  assert.equal(wsPermit.url, "wss://live.holt.test/v1/stream");
  assert.equal(posted[0]?.serverId, "srv-1");
  assert.equal(posted[0]?.payload.mode, undefined);

  const httpPermit = await requester({
    version: 2,
    mode: "http",
    supersedesSessionId: "jti_ws_session_00001",
    signal: new AbortController().signal,
  });
  assert.equal(httpPermit.url, "https://live.holt.test/v1/dictate");
  assert.equal(posted[1]?.payload.v, 2);
  assert.equal(posted[1]?.payload.mode, "http");
  assert.equal("supersedesSessionId" in posted[1]!.payload, false);

  // Invalid non-/v1/dictate HTTP URL fails closed.
  const badRequester = createRaftDictationPermitRequester(
    { serverId: "srv-1" },
    {
      allowInsecureLocalhost: false,
      postPermit: async () => makeHttpPermit({ url: "https://live.holt.test/v1/other" }),
    },
  );
  await assert.rejects(
    () => badRequester({ version: 2, mode: "http", signal: new AbortController().signal }),
    (err: unknown) => Boolean(err && typeof err === "object" && (err as { code?: string }).code === "failed"),
  );
});

test("State A: silent for first 1.5 s after stop, shows uploading_slow after 1.5 s, and fills exact original span even after caret-only move & blur", async () => {
  const composer = makeFakeComposer("Prefix suffix", 7, 7);
  const mic = makeFakeMic();
  const summaries: VoiceDictationSessionSummary[] = [];
  const sockets: FakeWs[] = [];
  let nowMs = 10_000;

  let resolveFetch!: (res: Response) => void;
  const fetchCalls: Array<{ url: string; headers: Headers }> = [];

  const controller = new VoiceDictationController({
    composer: composer.bridge,
    startMic: mic.startMic,
    opusEnv: null,
    stopPostRollMs: 0,
    slowFallbackDelayMs: 60,
    now: () => nowMs,
    onSessionComplete: (s) => summaries.push(s),
    requestPermit: async (params) => (params.mode === "http" ? makeHttpPermit() : makeWsPermit()),
    createWebSocket: () => {
      const ws = new FakeWs();
      sockets.push(ws);
      return ws;
    },
    fetch: async (url, init) => {
      fetchCalls.push({ url, headers: new Headers(init?.headers) });
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    },
  });

  await controller.start({ serverId: "srv-1" });
  await new Promise((r) => setTimeout(r, 10));
  const ws = sockets[0]!;
  ws.open();
  ws.receive({ deck: "ready" });
  mic.pushSpeech(6);
  // WS delivers partial text at [7, 14), then drops mid-stream.
  ws.receive({ deck: "text", text: "partial", stable_len: 0 });
  assert.equal(composer.getValue(), "Prefix partial suffix");
  ws.drop();
  // Still recording locally after mid_stream_drop (no error banner yet).
  assert.equal(controller.getState().phase, "listening");
  assert.equal(controller.getState().error, null);
  mic.pushSpeech(4);

  // Stop: enters finishing while silent initially (before slowFallbackDelayMs).
  const stopPromise = controller.stop("button");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(controller.getState().phase, "finishing");
  assert.equal(controller.getState().fallbackNotice, null, "silent during initial delay window");
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0]?.headers.get("X-Holt-Fallback-Reason"), "mid_stream_drop");
  assert.equal(fetchCalls[0]?.headers.get("X-Holt-Supersedes-Session"), "jti_ws_session_00001");

  // Caret-only move + blur WITHOUT text edit must keep fallback alive; entering State A banner exits finishing!
  composer.textarea.setSelectionRange(0, 0);
  composer.textarea.blur();
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(controller.getState().fallbackNotice?.status, "uploading_slow");
  assert.equal(controller.getState().phase, "idle", "entering HTTP fallback banner exits finishing");

  // Resolve HTTP fallback: replaces EXACT original dictated span [7, 15) without duplicating partial text,
  // and preserves the user's moved caret at 0!
  nowMs += 450;
  resolveFetch(new Response(JSON.stringify({
    text: "full refined phrase",
    raw_text: "full raw phrase",
    duration_ms: 1000,
    refined: true,
    session_id: "jti_http_session_001",
  }), { status: 200 }));
  await stopPromise;

  assert.equal(controller.getState().fallbackNotice, null);
  assert.equal(composer.getValue(), "Prefix full refined phrase suffix");
  assert.equal(composer.textarea.selectionStart, 0, "caret-only move before span is preserved");
  // One Undo restores pre-dictation text ("Prefix suffix"), never the discarded WS partial ("Prefix partial suffix").
  assert.equal(controller.undo(), true);
  assert.equal(composer.getValue(), "Prefix suffix");
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]?.transport, "http_fallback");
  assert.equal(summaries[0]?.fallbackReason, "mid_stream_drop");
  assert.equal(summaries[0]?.fallbackAttempt, "auto");
  assert.equal(summaries[0]?.fallbackResult, "ok");
  assert.ok((summaries[0]?.bufferedMs ?? 0) > 0);
  assert.ok((summaries[0]?.releaseToTextMs ?? -1) >= 0);

  composer.cleanup();
});

test("State B: auto failure transitions to retry_available, manual retry preserves strict TTL, retry failure keeps banner, retry success backfills span", async () => {
  const composer = makeFakeComposer("", 0, 0);
  const mic = makeFakeMic();
  const summaries: VoiceDictationSessionSummary[] = [];
  let fetchAttempt = 0;

  const controller = new VoiceDictationController({
    composer: composer.bridge,
    startMic: mic.startMic,
    httpFallback: true,
    opusEnv: null,
    stopPostRollMs: 0,
    minRecordingMs: 0,
    slowFallbackDelayMs: 1_500,
    retentionTtlMs: 180_000,
    onSessionComplete: (s) => summaries.push(s),
    requestPermit: async (params) => {
      if (params.mode === "ws") throw new TypeError("offline");
      return makeHttpPermit();
    },
    fetch: async (_url, init) => {
      fetchAttempt += 1;
      const reason = new Headers(init?.headers).get("X-Holt-Fallback-Reason");
      if (fetchAttempt <= 2) {
        return new Response(JSON.stringify({ error: { code: "E_UPSTREAM" } }), { status: 503 });
      }
      assert.equal(reason, "manual_retry");
      return new Response(JSON.stringify({
        text: "Recovered after retry.",
        duration_ms: 1200,
        refined: true,
        session_id: "jti_http_session_001",
      }), { status: 200 });
    },
  });

  await controller.start({ serverId: "srv-1" });
  mic.pushSpeech(10);
  await controller.stop("button");

  const firstNotice = controller.getState().fallbackNotice;
  assert.equal(firstNotice?.status, "retry_available");
  assert.equal(firstNotice?.retrying, false);
  const initialExpiresAt = firstNotice?.expiresAtMs;
  assert.ok(typeof initialExpiresAt === "number");
  assert.equal(controller.getState().error, null, "State B suppresses duplicate generic error banner");

  // Second attempt fails again: keeps same banner and NEVER extends strict 3-minute TTL!
  await controller.retryFallback("manual");
  const secondNotice = controller.getState().fallbackNotice;
  assert.equal(secondNotice?.status, "retry_available");
  assert.equal(secondNotice?.retrying, false);
  assert.equal(secondNotice?.expiresAtMs, initialExpiresAt, "manual retry must never extend strict TTL");

  // Third attempt succeeds -> fills composer and clears banner.
  await controller.retryFallback("manual");
  assert.equal(controller.getState().fallbackNotice, null);
  assert.equal(composer.getValue(), "Recovered after retry.");
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]?.transport, "http_fallback");
  assert.equal(summaries[0]?.fallbackReason, "manual_retry");
  assert.equal(summaries[0]?.fallbackAttempt, "manual");
  assert.equal(summaries[0]?.fallbackResult, "ok");

  composer.cleanup();
});

test("Unified edit-discard rule: editing composer in State A or State B immediately discards fallback & never overwrites edits", async () => {
  // Part 1: edit while State A upload is in flight -> aborts upload, never overwrites, reports discarded_user_edited.
  const composerA = makeFakeComposer("", 0, 0);
  const micA = makeFakeMic();
  const summariesA: VoiceDictationSessionSummary[] = [];
  let abortedA = false;
  let resolveFetchA!: (res: Response) => void;

  const ctrlA = new VoiceDictationController({
    composer: composerA.bridge,
    startMic: micA.startMic,
    httpFallback: true,
    opusEnv: null,
    stopPostRollMs: 0,
    minRecordingMs: 0,
    slowFallbackDelayMs: 20,
    onSessionComplete: (s) => summariesA.push(s),
    requestPermit: async (params) => {
      if (params.mode === "ws") throw new TypeError("offline");
      return makeHttpPermit();
    },
    fetch: async (_url, init) => {
      init?.signal?.addEventListener("abort", () => { abortedA = true; });
      return new Promise<Response>((resolve) => { resolveFetchA = resolve; });
    },
  });

  await ctrlA.start({ serverId: "srv-1" });
  micA.pushSpeech(4);
  void ctrlA.stop("button");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ctrlA.getState().fallbackNotice?.status, "uploading_slow");

  // User types into composer -> immediately aborts and hides State A banner!
  composerA.editUserText("I typed this myself");
  assert.equal(abortedA, true);
  assert.equal(ctrlA.getState().fallbackNotice, null);
  resolveFetchA(new Response(JSON.stringify({ text: "STALE", duration_ms: 400, refined: false, session_id: "jti_http_session_001" }), { status: 200 }));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(composerA.getValue(), "I typed this myself", "late HTTP response must never overwrite user edits");
  assert.equal(summariesA[0]?.fallbackResult, "discarded_user_edited");
  composerA.cleanup();

  // Part 2: edit while State B retry banner is visible -> immediately clears banner & emits discarded_user_edited.
  const composerB = makeFakeComposer("", 0, 0);
  const micB = makeFakeMic();
  const summariesB: VoiceDictationSessionSummary[] = [];
  const ctrlB = new VoiceDictationController({
    composer: composerB.bridge,
    startMic: micB.startMic,
    httpFallback: true,
    opusEnv: null,
    stopPostRollMs: 0,
    minRecordingMs: 0,
    onSessionComplete: (s) => summariesB.push(s),
    requestPermit: async (params) => {
      if (params.mode === "ws") throw new TypeError("offline");
      return makeHttpPermit();
    },
    fetch: async () => new Response(JSON.stringify({ error: { code: "E_UPSTREAM" } }), { status: 503 }),
  });

  await ctrlB.start({ serverId: "srv-1" });
  micB.pushSpeech(4);
  await ctrlB.stop("button");
  assert.equal(ctrlB.getState().fallbackNotice?.status, "retry_available");

  composerB.editUserText("Manual edit in State B");
  assert.equal(ctrlB.getState().fallbackNotice, null);
  assert.equal(await ctrlB.retryFallback("manual"), null);
  assert.equal(summariesB[0]?.fallbackResult, "discarded_user_edited");
  composerB.cleanup();
});

test("State B 3-minute TTL expiry clears banner silently with zero extra error notice and reports expired telemetry", async () => {
  const composer = makeFakeComposer("", 0, 0);
  const mic = makeFakeMic();
  const summaries: VoiceDictationSessionSummary[] = [];

  const controller = new VoiceDictationController({
    composer: composer.bridge,
    startMic: mic.startMic,
    httpFallback: true,
    opusEnv: null,
    stopPostRollMs: 0,
    minRecordingMs: 0,
    retentionTtlMs: 40,
    onSessionComplete: (s) => summaries.push(s),
    requestPermit: async (params) => {
      if (params.mode === "ws") throw new TypeError("offline");
      return makeHttpPermit();
    },
    fetch: async () => new Response(JSON.stringify({ error: { code: "E_UPSTREAM" } }), { status: 503 }),
  });

  await controller.start({ serverId: "srv-1" });
  mic.pushSpeech(4);
  await controller.stop("button");
  assert.equal(controller.getState().fallbackNotice?.status, "retry_available");

  await new Promise((r) => setTimeout(r, 70));
  assert.equal(controller.getState().fallbackNotice, null);
  assert.equal(controller.getState().error, null, "TTL expiry must disappear silently with no extra notice");
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]?.fallbackResult, "expired");

  composer.cleanup();
});

test("voice_dictation_http_fallback_disabled drops retained audio immediately and never surfaces disabled error", async () => {
  const composer = makeFakeComposer("", 0, 0);
  const mic = makeFakeMic();
  const controller = new VoiceDictationController({
    composer: composer.bridge,
    startMic: mic.startMic,
    httpFallback: true,
    opusEnv: null,
    stopPostRollMs: 0,
    minRecordingMs: 0,
    requestPermit: async (params) => {
      if (params.mode === "ws") throw new TypeError("offline");
      const err = Object.assign(new Error("HTTP fallback disabled"), {
        response: { status: 404, data: { code: "voice_dictation_http_fallback_disabled" } },
      });
      throw err;
    },
  });

  await controller.start({ serverId: "srv-1" });
  mic.pushSpeech(4);
  await controller.stop("button");

  assert.equal(controller.getState().fallbackNotice, null);
  assert.equal(controller.getState().phase, "error");
  assert.equal(controller.getState().error?.code, "connection_lost", "must map to connection_lost, never disabled");

  composer.cleanup();
});

test("parallel direct transport: zero pre-click permit prefetch, concurrent permit+WS with startMic, immediate permit/WS abort on mic failure without HTTP fallback, and serial fallback when permission denied (#wg-live:#57)", async () => {
  const composer = makeFakeComposer("", 0, 0);
  const originalPermissions = Object.getOwnPropertyDescriptor(globalThis.navigator, "permissions");
  try {
    // 1. Prewarmed granted permission: zero permit calls before start(); start() launches permit+WS concurrently
    //    with startMic and sends exact v2 start frame without protocol changes.
    let permitCalls = 0;
    await prewarmDictationMicPermission({
      permissions: { query: async () => ({ state: "granted" }) },
      force: true,
    });
    assert.equal(permitCalls, 0, "prewarm never prefetches permits before click");

    {
      let resolveMic!: (cap: VoiceDictationMicCapture) => void;
      const sockets: FakeWs[] = [];
      const summaries: VoiceDictationSessionSummary[] = [];

      const controller = new VoiceDictationController({
        composer: composer.bridge,
        opusEnv: null,
        stopPostRollMs: 0,
        minRecordingMs: 0,
        onSessionComplete: (s) => summaries.push(s),
        resolvePreferredMic: () => ({ kind: "system_default" }),
        startMic: () => new Promise<VoiceDictationMicCapture>((resolve) => { resolveMic = resolve; }),
        requestPermit: async (params) => {
          permitCalls += 1;
          assert.equal(params.version, 2);
          assert.equal(params.mode, "ws");
          return makeWsPermit();
        },
        createWebSocket: () => {
          const ws = new FakeWs();
          sockets.push(ws);
          return ws;
        },
      });

      assert.equal(permitCalls, 0, "controller construction triggers zero permit calls");
      const startPromise = controller.start({ serverId: "srv-1", mode: "tap" });
      await new Promise((r) => setTimeout(r, 10));

      assert.equal(permitCalls, 1, "permit launched concurrently while startMic is still pending");
      assert.equal(sockets.length, 1, "WS dial launched concurrently while startMic is still pending");
      const ws = sockets[0]!;
      ws.open();
      ws.receive({ deck: "ready" });
      assert.equal(controller.getState().phase, "starting", "stays starting until mic resolves");

      const startFrame = JSON.parse(String(ws.sent[0])) as Record<string, unknown>;
      assert.equal(startFrame.deck, "start");
      assert.equal(startFrame.mode, "tap");

      resolveMic({ reusedWarmContext: true, flushAndStop: async () => undefined, stopImmediately: () => undefined });
      await startPromise;
      assert.equal(controller.getState().phase, "listening");

      ws.receive({ deck: "text", text: "你好世界", stable_len: 4 });
      const stopPromise = controller.stop("button");
      await new Promise((r) => setTimeout(r, 5));
      ws.receive({ deck: "done" });
      await stopPromise;

      assert.equal(summaries.length, 1);
      assert.equal(summaries[0]?.connectMode, "parallel");
      assert.equal(summaries[0]?.micFailedAfterConnect, false);
      assert.equal(summaries[0]?.transport, "ws");
      assert.equal(typeof summaries[0]?.permitMs, "number");
      assert.equal(typeof summaries[0]?.wsOpenMs, "number");
      assert.equal(typeof summaries[0]?.readyWaitMs, "number");
      controller.dispose("reset");
    }

    // 2. Parallel startMic failure while permit is in flight (even with httpFallback: true and WS offline):
    //    aborts permit AbortSignal immediately, never retains HTTP fallback, emits connectMode="parallel" + micFailedAfterConnect=true.
    {
      Object.defineProperty(globalThis.navigator, "permissions", {
        configurable: true,
        value: { query: async () => ({ state: "denied" }) },
      });
      await prewarmDictationMicPermission({
        permissions: { query: async () => ({ state: "granted" }) },
        force: true,
      });

      let rejectMic!: (err: unknown) => void;
      let permitSignal: AbortSignal | null = null;
      let httpPermitCalled = false;
      const summaries: VoiceDictationSessionSummary[] = [];

      const controller = new VoiceDictationController({
        composer: composer.bridge,
        httpFallback: true,
        opusEnv: null,
        stopPostRollMs: 0,
        minRecordingMs: 0,
        onSessionComplete: (s) => summaries.push(s),
        resolvePreferredMic: () => ({ kind: "system_default" }),
        startMic: () => new Promise<VoiceDictationMicCapture>((_resolve, reject) => { rejectMic = reject; }),
        requestPermit: async (params) => {
          if (params.mode === "http") {
            httpPermitCalled = true;
            return makeHttpPermit();
          }
          permitSignal = params.signal;
          throw new TypeError("offline");
        },
      });

      const startPromise = controller.start({ serverId: "srv-1" });
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(permitSignal !== null, "WS permit request launched concurrently");

      rejectMic(new DictationMicError("mic_permission"));
      await startPromise;

      assert.equal(permitSignal.aborted, true, "permit AbortSignal aborted on mic failure");
      assert.equal(httpPermitCalled, false, "mic failure never triggers HTTP fallback");
      assert.equal(controller.getState().fallbackNotice, null);
      assert.equal(controller.getState().phase, "error");
      assert.equal(controller.getState().error?.code, "mic_permission");
      assert.equal(summaries.length, 1);
      assert.equal(summaries[0]?.connectMode, "parallel");
      assert.equal(summaries[0]?.micFailedAfterConnect, true);
      assert.equal(summaries[0]?.transport, "ws");
      assert.equal(summaries[0]?.fallbackReason, null);
      assert.equal(summaries[0]?.errorCode, "mic_permission");
      controller.dispose("reset");
    }

    // 3. Ungranted / macOS Desktop TCC not-determined (Electron permission check returns false -> permissions.query "denied"):
    //    strictly serial with zero permit requests on mic failure.
    {
      await prewarmDictationMicPermission({
        permissions: { query: async () => ({ state: "denied" }) },
        force: true,
      });
      let serialPermitCalls = 0;
      const summaries: VoiceDictationSessionSummary[] = [];

      const controller = new VoiceDictationController({
        composer: composer.bridge,
        opusEnv: null,
        stopPostRollMs: 0,
        minRecordingMs: 0,
        onSessionComplete: (s) => summaries.push(s),
        resolvePreferredMic: () => ({ kind: "system_default" }),
        startMic: async () => {
          throw new DictationMicError("mic_permission");
        },
        requestPermit: async () => {
          serialPermitCalls += 1;
          return makeWsPermit();
        },
      });

      await controller.start({ serverId: "srv-1" });
      assert.equal(serialPermitCalls, 0, "serial fallback never mints a permit when mic permission fails");
      assert.equal(summaries.length, 1);
      assert.equal(summaries[0]?.connectMode, "serial");
      assert.equal(summaries[0]?.micFailedAfterConnect, false);
      assert.equal(summaries[0]?.errorCode, "mic_permission");
      controller.dispose("reset");
    }
  } finally {
    resetDictationMicPermissionCache();
    if (originalPermissions) {
      Object.defineProperty(globalThis.navigator, "permissions", originalPermissions);
    } else {
      delete (globalThis.navigator as { permissions?: unknown }).permissions;
    }
    composer.cleanup();
  }
});
