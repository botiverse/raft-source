// Dictation v3 reusable 1-hour WebSocket token pool & Web/Desktop lifecycle
// tests (#wg-live:#62, #wg-live:#64):
// - Strict `{ v: 2, reusable: true }` permit payloads & fail-closed parsing.
// - Strictly memory-only storage (0 localStorage/sessionStorage writes, 0 URL
//   token leaks, 0 console token logs, `bearer.<token>` WS subprotocol only).
// - Immediate invalidation on personal-dictionary mutations (`addTerm`,
//   `deleteEntry`, `clearAll`, `updateSettings`), server removal, active-server
//   switch (warm WS close), tab hide (`visibilitychange`), logout, account
//   switch, and 401 session clear.
// - End-to-end `VoiceDictationController` warm-stream hit (`permitMs=0`,
//   `wsOpenMs=0`), v3 `start.context` forwarding (`draft_before`,
//   `draft_after`, `contact_hints`), post-start warm refill, `{deck:"metrics"}`,
//   and smooth `404 voice_dictation_reusable_disabled` fallback.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import "../../../../tests/helpers/domSetup";
import { createDictationReusablePool } from "@holtjs/live/dictation";
import type { DictationPermit, DictationPermitRequestParams, DictationV2Permit, DictationWebSocketLike } from "@holtjs/live/dictation";
import type { VoiceDictationPermitRequest } from "@botiverse/raft-shared";
import api from "../../../api/client";
import { useAuthStore } from "../../../store/authStore";
import {
  resetServerFeatureFlagsForTests,
  setServerFeatureFlagForTests,
  VOICE_DICTATION_FEATURE_FLAG_KEY,
  VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY,
} from "../../../store/serverFeatureFlags";
import {
  notifyVoiceDictationDictionaryChanged,
  notifyVoiceDictationServerRemoved,
  notifyVoiceDictationSessionCleared,
  VOICE_DICTATION_REUSABLE_POOL_BROADCAST_CHANNEL,
} from "../../../store/voiceDictationReusablePoolSignals";
import type { VoiceDictationSessionSummary } from "../../../utils/voiceDictationTrace";
import { textareaComposerField } from "../composerField";
import { VoiceDictationController } from "../voiceDictationController";
import {
  resetVoiceDictationDictionaryStoreForTests,
  seedVoiceDictationDictionaryStoreForTests,
  useVoiceDictationDictionaryStore,
} from "../voiceDictationDictionaryStore";
import {
  buildRaftDictationPermitBody,
  createRaftDictationPermitRequester,
} from "../voiceDictationDirectPermit";
import {
  buildVoiceDictationReusableScopeKey,
  createManagedVoiceDictationReusablePool,
  resetSharedVoiceDictationReusablePoolForTests,
} from "../voiceDictationReusablePool";
import { normalizeUserFacingDictationError } from "../voiceDictationSdkBridge";
import type { StartVoiceDictationMicOptions, VoiceDictationMicCapture } from "../voiceDictationTransport";

class FakeWs implements DictationWebSocketLike {
  readonly url: string;
  readonly protocols: string | string[] | undefined;
  readyState = 0;
  binaryType = "blob";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly sent: Array<string | ArrayBuffer> = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
  }

  open() {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }
  receive(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }
  close(code = 1000, reason = "") {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
  sentJson(): Array<Record<string, unknown>> {
    return this.sent
      .filter((item): item is string => typeof item === "string")
      .map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

function makeReusablePermit(overrides: Partial<DictationV2Permit> = {}, nowMs = Date.now()): DictationV2Permit {
  const ttlMs = overrides.ttlMs ?? 3_600_000;
  return {
    version: 2,
    mode: "ws",
    reusable: true,
    ttlMs,
    permit: "hv2.k1.reusable_web_secret_tok.sig",
    url: "wss://live.holt.test/v1/stream",
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
    maxDurationSeconds: 600,
    traceId: "11112222333344445555666677778888",
    streamUrlSource: "direct",
    quota: {
      usedSeconds: 100,
      limitSeconds: 7200,
      remainingSeconds: 7100,
      resetsAt: "2026-12-07T00:00:00.000Z",
    },
    clientPolicy: {
      connectTimeoutMs: 10_000,
      stopDrainTimeoutMs: 10_500,
      stopPostRollMs: 0,
      preReadyBufferMs: 10_000,
      quotaWarning: "none",
      audioCodecs: ["pcm16"],
      httpFallback: true,
      reusablePermit: true,
    },
    ...overrides,
  };
}

function makeSingleUsePermit(overrides: Partial<DictationV2Permit> = {}, nowMs = Date.now()): DictationV2Permit {
  return {
    version: 2,
    mode: "ws",
    permit: "hv2.k1.single_use_tok.sig",
    url: "wss://live.holt.test/v1/stream",
    expiresAt: new Date(nowMs + 60_000).toISOString(),
    maxDurationSeconds: 600,
    sessionId: "once_session_00001",
    traceId: "aaaabbbbccccddddeeeeffff00001111",
    streamUrlSource: "direct",
    clientPolicy: {
      connectTimeoutMs: 10_000,
      stopDrainTimeoutMs: 10_500,
      stopPostRollMs: 0,
      preReadyBufferMs: 10_000,
      quotaWarning: "none",
      audioCodecs: ["pcm16"],
      httpFallback: false,
      reusablePermit: false,
    },
    ...overrides,
  };
}

function makeFakeComposer(initial = "", selectionStart = initial.length, selectionEnd = selectionStart) {
  const textarea = document.createElement("textarea");
  textarea.value = initial;
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.setSelectionRange(selectionStart, selectionEnd);
  const field = textareaComposerField(textarea);
  return {
    textarea,
    getValue: () => textarea.value,
    bridge: {
      getInput: () => field,
      getValue: () => textarea.value,
      getSelection: () => field.getSelection(),
      syncComposerValue: (nextValue: string, caret: number) => {
        textarea.value = nextValue;
        textarea.setSelectionRange(caret, caret);
      },
    },
    cleanup: () => {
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
  const pushSpeech = (chunks = 4) => {
    for (let i = 0; i < chunks; i += 1) {
      const pcm = new Int16Array(1600).fill(500);
      onChunk?.({ pcm16: pcm.buffer, rms: 0.08, sampleCount: 1600 });
    }
  };
  return { startMic, pushSpeech };
}

test("buildRaftDictationPermitBody & createRaftDictationPermitRequester enforce strict v3 reusable payloads and fail-closed parsing", async () => {
  const channelUuid = "11111111-1111-4111-8111-111111111111";

  // v3 reusable permit MUST omit channelId, language, draftBefore, draftAfter, contactHints, and mode.
  assert.deepEqual(
    buildRaftDictationPermitBody(
      { version: 2, mode: "ws", reusable: true, language: "zh-CN" },
      { channelId: channelUuid, draftBefore: "Hello ", draftAfter: " world", contactHints: ["Tenny"] },
    ),
    { v: 2, reusable: true },
  );

  const posted: Array<{ serverId: string; payload: VoiceDictationPermitRequest }> = [];
  const requester = createRaftDictationPermitRequester(
    { serverId: "srv-1", channelId: channelUuid, draftBefore: "Secret draft" },
    {
      allowInsecureLocalhost: false,
      postPermit: async (serverId, payload) => {
        posted.push({ serverId, payload });
        return makeReusablePermit();
      },
    },
  );

  const permit = await requester({ version: 2, mode: "ws", reusable: true, signal: new AbortController().signal });
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0], { serverId: "srv-1", payload: { v: 2, reusable: true } });
  assert.equal(permit.version === 2 && permit.reusable, true);

  // Fail-closed: if server returns a single-use permit omitting `reusable: true`, requester MUST reject.
  const staleServerRequester = createRaftDictationPermitRequester(
    { serverId: "srv-1" },
    {
      allowInsecureLocalhost: false,
      postPermit: async () => makeSingleUsePermit(),
    },
  );
  await assert.rejects(
    () => staleServerRequester({ version: 2, mode: "ws", reusable: true, signal: new AbortController().signal }),
    (err: unknown) => Boolean(err && typeof err === "object" && (err as { code?: string }).code === "failed"),
  );
});

test("personal dictionary edits (addTerm, deleteEntry, clearAll, updateSettings) immediately invalidate cached reusable tokens for that user across all servers (Tenny #wg-live:#62)", async () => {
  const origPost = api.post;
  const origDelete = api.delete;
  const origPatch = api.patch;
  const origAuthUser = useAuthStore.getState().user;
  const sockets: FakeWs[] = [];
  const clock = 1_700_000_000_000;

  let authListener: ((s: { user: { id: string } | null }) => void) | null = null;
  const managed = createManagedVoiceDictationReusablePool({
    poolDeps: {
      now: () => clock,
      createWebSocket: (url, protocols) => {
        const ws = new FakeWs(url, protocols);
        sockets.push(ws);
        return ws;
      },
    },
    getAuthSnapshot: () => ({ user: { id: "u1" } }),
    subscribeAuth: (l) => { authListener = l; return () => { authListener = null; }; },
    getServerSnapshot: () => ({ current: { id: "srv-1" }, servers: [{ id: "srv-1" }, { id: "srv-2" }] }),
    subscribeServers: () => () => {},
    visibilityDocument: null,
  });

  const s1u1 = buildVoiceDictationReusableScopeKey("srv-1", "u1");
  const s2u1 = buildVoiceDictationReusableScopeKey("srv-2", "u1");
  const s1u2 = buildVoiceDictationReusableScopeKey("srv-1", "u2");

  const warmAll = async () => {
    await managed.prewarm({ serverId: "srv-1", userId: "u1", requestPermit: async () => makeReusablePermit({ permit: "hv2.k1.s1u1.sig" }, clock) });
    await managed.prewarm({ serverId: "srv-2", userId: "u1", requestPermit: async () => makeReusablePermit({ permit: "hv2.k1.s2u1.sig" }, clock) });
    await managed.prewarm({ serverId: "srv-1", userId: "u2", requestPermit: async () => makeReusablePermit({ permit: "hv2.k1.s1u2.sig" }, clock) });
    assert.equal(managed.pool.hasCachedPermit(s1u1), true);
    assert.equal(managed.pool.hasCachedPermit(s2u1), true);
    assert.equal(managed.pool.hasCachedPermit(s1u2), true);
  };

  try {
    useAuthStore.setState({ user: { id: "u1" } as NonNullable<typeof origAuthUser> });
    seedVoiceDictationDictionaryStoreForTests({ userId: "u1", status: "ready", entries: [] });

    // 1. addTerm -> immediately invalidates u1 across BOTH srv-1 and srv-2, leaves u2 untouched
    await warmAll();
    (api as unknown as { post: typeof api.post }).post = (async () => ({
      data: {
        created: true,
        entry: { id: "entry-1", term: "Soniox", source: "manual", createdAt: "2026-12-06T16:00:00.000Z", updatedAt: "2026-12-06T16:00:00.000Z" },
      },
    })) as unknown as typeof api.post;
    const addRes = await useVoiceDictationDictionaryStore.getState().addTerm("Soniox");
    assert.equal(addRes.ok, true);
    assert.equal(managed.pool.hasCachedPermit(s1u1), false, "addTerm must evict srv-1:u1 token");
    assert.equal(managed.pool.hasWarmStream(s1u1), false, "addTerm must close srv-1:u1 warm WS");
    assert.equal(managed.pool.hasCachedPermit(s2u1), false, "addTerm must evict srv-2:u1 token (personal dict is user-scoped)");
    assert.equal(managed.pool.hasCachedPermit(s1u2), true, "addTerm for u1 must not evict u2");

    // 2. deleteEntry -> immediately invalidates u1 across all servers
    await warmAll();
    (api as unknown as { delete: typeof api.delete }).delete = (async () => ({ data: {} })) as unknown as typeof api.delete;
    const delRes = await useVoiceDictationDictionaryStore.getState().deleteEntry("entry-1");
    assert.equal(delRes.ok, true);
    assert.equal(managed.pool.hasCachedPermit(s1u1), false, "deleteEntry must evict srv-1:u1 token");
    assert.equal(managed.pool.hasCachedPermit(s2u1), false, "deleteEntry must evict srv-2:u1 token");
    assert.equal(managed.pool.hasCachedPermit(s1u2), true);

    // 3. clearAll -> immediately invalidates u1 across all servers
    await warmAll();
    (api as unknown as { delete: typeof api.delete }).delete = (async () => ({ data: { deletedCount: 1 } })) as unknown as typeof api.delete;
    const clearRes = await useVoiceDictationDictionaryStore.getState().clearAll();
    assert.equal(clearRes.ok, true);
    assert.equal(managed.pool.hasCachedPermit(s1u1), false, "clearAll must evict srv-1:u1 token");
    assert.equal(managed.pool.hasCachedPermit(s2u1), false, "clearAll must evict srv-2:u1 token");
    assert.equal(managed.pool.hasCachedPermit(s1u2), true);

    // 4. updateSettings (toggling personal dictionary enabled off/on) -> immediately invalidates u1
    await warmAll();
    (api as unknown as { patch: typeof api.patch }).patch = (async () => ({
      data: { settings: { enabled: false, autoLearnEnabled: true } },
    })) as unknown as typeof api.patch;
    const settingsRes = await useVoiceDictationDictionaryStore.getState().updateSettings({ enabled: false });
    assert.equal(settingsRes.ok, true);
    assert.equal(managed.pool.hasCachedPermit(s1u1), false, "updateSettings must evict srv-1:u1 token");
    assert.equal(managed.pool.hasCachedPermit(s2u1), false, "updateSettings must evict srv-2:u1 token");
    assert.equal(managed.pool.hasCachedPermit(s1u2), true);

    void authListener;
  } finally {
    managed.dispose();
    (api as unknown as { post: typeof api.post }).post = origPost;
    (api as unknown as { delete: typeof api.delete }).delete = origDelete;
    (api as unknown as { patch: typeof api.patch }).patch = origPatch;
    useAuthStore.setState({ user: origAuthUser });
    resetVoiceDictationDictionaryStoreForTests();
    resetSharedVoiceDictationReusablePoolForTests();
  }
});

test("memory-only pool enforces zero persistence/logging, tab-hide warm close, server switch/removal eviction, and logout/account-switch full wipe", async () => {
  const sockets: FakeWs[] = [];
  const clock = 1_700_000_000_000;
  const secretToken = "hv2.k1.TOP_SECRET_DO_NOT_PERSIST_OR_LOG.sig";

  localStorage.clear();
  sessionStorage.clear();

  const loggedMessages: string[] = [];
  const origConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };
  const captureLog = (...args: unknown[]) => {
    loggedMessages.push(args.map((a) => String(a)).join(" "));
  };
  console.log = captureLog;
  console.info = captureLog;
  console.warn = captureLog;
  console.error = captureLog;
  console.debug = captureLog;

  let authListener: ((s: { user: { id: string } | null }) => void) | null = null;
  let serverListener: ((s: { current: { id: string } | null; servers: Array<{ id: string }> }) => void) | null = null;
  let visibilityState = "visible";
  const visListeners = new Set<() => void>();

  const managed = createManagedVoiceDictationReusablePool({
    poolDeps: {
      now: () => clock,
      createWebSocket: (url, protocols) => {
        const ws = new FakeWs(url, protocols);
        sockets.push(ws);
        return ws;
      },
    },
    getAuthSnapshot: () => ({ user: { id: "u1" } }),
    subscribeAuth: (l) => { authListener = l; return () => { authListener = null; }; },
    getServerSnapshot: () => ({ current: { id: "srv-1" }, servers: [{ id: "srv-1" }, { id: "srv-2" }] }),
    subscribeServers: (l) => { serverListener = l; return () => { serverListener = null; }; },
    visibilityDocument: {
      get visibilityState() { return visibilityState; },
      addEventListener: (_type, l) => { visListeners.add(l); },
      removeEventListener: (_type, l) => { visListeners.delete(l); },
    },
  });

  const s1 = buildVoiceDictationReusableScopeKey("srv-1", "u1");
  const s2 = buildVoiceDictationReusableScopeKey("srv-2", "u1");

  try {
    await managed.prewarm({ serverId: "srv-1", userId: "u1", requestPermit: async () => makeReusablePermit({ permit: secretToken }, clock) });
    await managed.prewarm({ serverId: "srv-2", userId: "u1", requestPermit: async () => makeReusablePermit({ permit: "hv2.k1.other_tok.sig" }, clock) });

    // Security invariants: 0 localStorage/sessionStorage writes, 0 URL ?permit=, bearer subprotocol only, 0 console logs
    assert.equal(localStorage.length, 0, "reusable token must never be written to localStorage");
    assert.equal(sessionStorage.length, 0, "reusable token must never be written to sessionStorage");
    assert.equal(sockets[0]!.url.includes("permit"), false, "reusable token must never appear in WS URL");
    assert.equal(sockets[0]!.url.includes(secretToken), false);
    assert.deepEqual(sockets[0]!.protocols, [`bearer.${secretToken}`]);

    // 1. Tab hidden -> closes warm streams, preserves cached 1-hour tokens, refuses new warm stream while hidden
    visibilityState = "hidden";
    for (const l of visListeners) l();
    assert.equal(managed.pool.hasWarmStream(s1), false);
    assert.equal(managed.pool.hasWarmStream(s2), false);
    assert.equal(managed.pool.hasCachedPermit(s1), true);
    assert.equal(managed.pool.hasCachedPermit(s2), true);
    assert.equal(await managed.prewarm({ serverId: "srv-1", userId: "u1" }), false, "must not open warm WS while tab hidden");

    // Visible again -> re-warm reuses cached 1h token (0 extra mints)
    visibilityState = "visible";
    let extraMints = 0;
    assert.equal(
      await managed.prewarm({
        serverId: "srv-1",
        userId: "u1",
        requestPermit: async () => { extraMints += 1; return makeReusablePermit({}, clock); },
      }),
      true,
    );
    assert.equal(extraMints, 0);
    assert.equal(managed.pool.hasWarmStream(s1), true);

    // 2. Active server switch (srv-1 -> srv-2) -> closes idle warm WS while preserving joined servers' 1h tokens
    serverListener?.({ current: { id: "srv-2" }, servers: [{ id: "srv-1" }, { id: "srv-2" }] });
    assert.equal(managed.pool.hasWarmStream(s1), false, "server switch closes old warm WS");
    assert.equal(managed.pool.hasCachedPermit(s1), true, "joined server 1h token stays in memory");

    // 3. Server removal (store removes srv-1 OR explicit signal) -> evicts srv-1 token, keeps srv-2
    serverListener?.({ current: { id: "srv-2" }, servers: [{ id: "srv-2" }] });
    assert.equal(managed.pool.hasCachedPermit(s1), false, "removed server token must be evicted immediately");
    assert.equal(managed.pool.hasCachedPermit(s2), true);
    notifyVoiceDictationServerRemoved("srv-2", "server_left");
    assert.equal(managed.pool.hasCachedPermit(s2), false, "leaveServer signal must evict srv-2 token immediately");

    // 4. Logout / account switch / 401 session clear -> wipes everything immediately
    await managed.prewarm({ serverId: "srv-2", userId: "u1", requestPermit: async () => makeReusablePermit({ permit: secretToken }, clock) });
    assert.equal(managed.pool.hasCachedPermit(s2), true);
    authListener?.({ user: { id: "u2" } });
    assert.equal(managed.pool.hasCachedPermit(s2), false, "account switch must wipe all cached tokens");
    assert.equal(managed.pool.hasWarmStream(s2), false);

    await managed.prewarm({ serverId: "srv-2", userId: "u2", requestPermit: async () => makeReusablePermit({ permit: secretToken }, clock) });
    notifyVoiceDictationSessionCleared("session_cleared");
    assert.equal(managed.pool.hasCachedPermit(buildVoiceDictationReusableScopeKey("srv-2", "u2")), false);

    assert.equal(
      loggedMessages.some((msg) => msg.includes(secretToken)),
      false,
      "reusable token must never be logged to console",
    );
  } finally {
    managed.dispose();
    console.log = origConsole.log;
    console.info = origConsole.info;
    console.warn = origConsole.warn;
    console.error = origConsole.error;
    console.debug = origConsole.debug;
  }
});

test("VoiceDictationController v3 reusable flow: warm stream hit (0ms permit/wsOpen), start.context, post-start refill, metrics, and smooth reusable_disabled fallback", async () => {
  const composer = makeFakeComposer("Hello  world", 6, 6);
  const mic = makeFakeMic();
  const sockets: FakeWs[] = [];
  const summaries: VoiceDictationSessionSummary[] = [];
  let clock = 1_700_000_000_000;
  let permitCalls = 0;

  const pool = createDictationReusablePool({
    now: () => clock,
    createWebSocket: (url, protocols) => {
      const ws = new FakeWs(url, protocols);
      sockets.push(ws);
      return ws;
    },
  });

  const requestPermit = async (params: DictationPermitRequestParams): Promise<DictationPermit> => {
    permitCalls += 1;
    assert.equal(params.reusable, true);
    return makeReusablePermit({ permit: "hv2.k1.ctrl_warm.sig" }, clock);
  };

  try {
    // 1. Prewarm before press
    const scopeKey = buildVoiceDictationReusableScopeKey("srv-1", "u1");
    assert.equal(await pool.prewarm(scopeKey, requestPermit), true);
    assert.equal(permitCalls, 1);
    assert.equal(sockets.length, 1);
    sockets[0]!.open();

    // 2. Press mic: consumes sockets[0] with 0ms permitMs & wsOpenMs, forwards draft_before/draft_after/contact_hints in start.context
    const controller = new VoiceDictationController({
      composer: composer.bridge,
      startMic: mic.startMic,
      reusablePool: pool,
      opusEnv: null,
      stopPostRollMs: 0,
      minRecordingMs: 0,
      now: () => clock,
      onSessionComplete: (s) => summaries.push(s),
      requestPermit: (params) => requestPermit(params),
      createWebSocket: (url, protocols) => {
        const ws = new FakeWs(url, protocols);
        sockets.push(ws);
        return ws;
      },
    });

    clock += 1_500;
    await controller.start({
      serverId: "srv-1",
      userId: "u1",
      reusablePermitEnabled: true,
      language: "zh-CN",
      contactHints: ["Tenny", "Gogo"],
      mode: "tap",
    });
    await new Promise((r) => setTimeout(r, 15));

    // Must consume sockets[0] and immediately refill sockets[1] with 0 extra permit mints
    assert.equal(permitCalls, 1, "post-start warm refill must reuse cached 1-hour permit");
    assert.equal(sockets.length, 2);
    assert.deepEqual(sockets[1]!.protocols, ["bearer.hv2.k1.ctrl_warm.sig"]);

    const startFrame = sockets[0]!.sentJson()[0]!;
    assert.deepEqual(startFrame, {
      deck: "start",
      v: 2,
      sample_rate: 16000,
      mode: "tap",
      language: "zh",
      context: {
        draft_before: "Hello",
        draft_after: " world",
        contact_hints: ["Tenny", "Gogo"],
      },
    });

    clock += 25;
    sockets[0]!.receive({ deck: "ready", session_id: "stream_v3_0001", trace_id: "fedcba9876543210fedcba9876543210" });
    mic.pushSpeech(3);
    clock += 120;
    sockets[0]!.receive({ deck: "text", text: "Raft", stable_len: 4 });
    assert.equal(composer.getValue(), "Hello Raft world");

    const metricsFrames = sockets[0]!.sentJson().filter((f) => f.deck === "metrics");
    assert.equal(metricsFrames.length, 1);
    assert.equal(metricsFrames[0]!.client_permit_ms, 0);

    const stopP = controller.stop("button");
    await new Promise((r) => setTimeout(r, 10));
    sockets[0]!.receive({ deck: "done" });
    await stopP;

    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]?.permitMs, 0);
    assert.equal(summaries[0]?.wsOpenMs, 0);
    assert.equal(summaries[0]?.readyWaitMs, 25);
    assert.equal(summaries[0]?.transport, "ws");

    // 3. 404 voice_dictation_reusable_disabled falls back smoothly to single-use v2 without showing error or hiding mic
    const fallbackPool = createDictationReusablePool({ now: () => clock });
    const fbSockets: FakeWs[] = [];
    const fbRequests: DictationPermitRequestParams[] = [];
    const fbController = new VoiceDictationController({
      composer: composer.bridge,
      startMic: mic.startMic,
      reusablePool: fallbackPool,
      opusEnv: null,
      stopPostRollMs: 0,
      minRecordingMs: 0,
      now: () => clock,
      requestPermit: async (params) => {
        fbRequests.push(params);
        if (params.reusable) {
          throw Object.assign(new Error("reusable off"), {
            response: { status: 404, data: { code: "voice_dictation_reusable_disabled" } },
          });
        }
        return makeSingleUsePermit({}, clock);
      },
      createWebSocket: (url, protocols) => {
        const ws = new FakeWs(url, protocols);
        fbSockets.push(ws);
        return ws;
      },
    });

    await fbController.start({ serverId: "srv-off", userId: "u1", reusablePermitEnabled: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(fbRequests.length, 2);
    assert.equal(fbRequests[0]!.reusable, true);
    assert.equal(fbRequests[1]!.reusable, undefined);
    assert.equal(fbController.getState().phase, "listening");
    assert.equal(fbController.getState().error, null);
    fbSockets[0]!.open();
    fbSockets[0]!.receive({ deck: "ready" });
    fbController.dispose("reset");
    fallbackPool.clearAll();

    // Normalization defense-in-depth: reusable_disabled never maps to disabled
    assert.deepEqual(normalizeUserFacingDictationError({ code: "reusable_disabled" }), { code: "connection_lost" });
  } finally {
    pool.clearAll();
    composer.cleanup();
  }
});

test("flag-disable immediate clearance: turning dictation_reusable_permit_v0 or voice_dictation_v1 OFF immediately evicts tokens & closes warm WebSockets (Tenny #wg-live:#62 msg=7a71977b)", async () => {
  resetServerFeatureFlagsForTests();
  const sockets: FakeWs[] = [];
  let seq = 0;
  const requester = async (): Promise<DictationPermit> => {
    seq += 1;
    return makeReusablePermit({ permit: `hv2_flag_tok_${seq}` }, 50_000);
  };
  const managed = createManagedVoiceDictationReusablePool({
    poolDeps: {
      createWebSocket: (url, protocols) => {
        const ws = new FakeWs(url, protocols);
        sockets.push(ws);
        return ws;
      },
      now: () => 50_000,
    },
    getAuthSnapshot: () => ({ user: { id: "user-flag" } }),
    subscribeAuth: () => () => {},
    getServerSnapshot: () => ({ current: { id: "srv-a" }, servers: [{ id: "srv-a" }, { id: "srv-b" }] }),
    subscribeServers: () => () => {},
    visibilityDocument: null,
  });

  try {
    setServerFeatureFlagForTests("srv-a", VOICE_DICTATION_FEATURE_FLAG_KEY, true);
    setServerFeatureFlagForTests("srv-a", VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY, true);
    setServerFeatureFlagForTests("srv-b", VOICE_DICTATION_FEATURE_FLAG_KEY, true);
    setServerFeatureFlagForTests("srv-b", VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY, true);

    assert.equal(await managed.prewarm({ serverId: "srv-a", userId: "user-flag", requestPermit: requester }), true);
    assert.equal(await managed.prewarm({ serverId: "srv-b", userId: "user-flag", requestPermit: requester }), true);
    sockets[0]!.open();
    sockets[1]!.open();
    assert.equal(sockets.length, 2);
    assert.equal(sockets[0]!.readyState, 1);
    assert.equal(sockets[1]!.readyState, 1);

    // Turning dictation_reusable_permit_v0 OFF on srv-a immediately closes srv-a's warm WS and evicts its cached token,
    // while leaving srv-b completely intact.
    setServerFeatureFlagForTests("srv-a", VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY, false);
    assert.equal(sockets[0]!.readyState, 3, "srv-a warm WS must close immediately when dictation_reusable_permit_v0 flips OFF");
    assert.equal(sockets[1]!.readyState, 1, "srv-b warm WS must remain open");

    // Re-enabling srv-a and prewarming must mint a fresh permit (proving old token was evicted, not just warm WS closed).
    setServerFeatureFlagForTests("srv-a", VOICE_DICTATION_REUSABLE_PERMIT_FLAG_KEY, true);
    assert.equal(await managed.prewarm({ serverId: "srv-a", userId: "user-flag", requestPermit: requester }), true);
    assert.equal(seq, 3, "srv-a must mint a fresh token after flag-off eviction");
    sockets[2]!.open();

    // Turning voice_dictation_v1 OFF on srv-b also immediately clears srv-b's reusable pool.
    setServerFeatureFlagForTests("srv-b", VOICE_DICTATION_FEATURE_FLAG_KEY, false);
    assert.equal(sockets[1]!.readyState, 3, "srv-b warm WS must close immediately when voice_dictation_v1 flips OFF");
    assert.equal(sockets[2]!.readyState, 1, "srv-a warm WS must remain open");

    // Session feature-flag reset clears remaining cached tokens & warm sockets immediately.
    resetServerFeatureFlagsForTests();
    assert.equal(sockets[2]!.readyState, 3, "resetServerFeatureFlagsForTests must close remaining warm WS");
  } finally {
    managed.dispose();
    resetServerFeatureFlagsForTests();
  }
});

test("cross-tab personal dictionary invalidation: BroadcastChannel evicts cached reusable tokens for userId across tabs without carrying term text (Tenny #wg-live:#62 msg=7a71977b)", async () => {
  if (typeof BroadcastChannel !== "function") return;
  const sockets: FakeWs[] = [];
  let seq = 0;
  const requester = async (): Promise<DictationPermit> => {
    seq += 1;
    return makeReusablePermit({ permit: `hv2_xtab_tok_${seq}` }, 60_000);
  };
  const managed = createManagedVoiceDictationReusablePool({
    poolDeps: {
      createWebSocket: (url, protocols) => {
        const ws = new FakeWs(url, protocols);
        sockets.push(ws);
        return ws;
      },
      now: () => 60_000,
    },
    getAuthSnapshot: () => ({ user: { id: "user-1" } }),
    subscribeAuth: () => () => {},
    getServerSnapshot: () => ({ current: { id: "srv-1" }, servers: [{ id: "srv-1" }, { id: "srv-2" }] }),
    subscribeServers: () => () => {},
    subscribeFeatureFlags: () => () => {},
    visibilityDocument: null,
  });

  const peerTabChannel = new BroadcastChannel(VOICE_DICTATION_REUSABLE_POOL_BROADCAST_CHANNEL);
  const peerReceived: unknown[] = [];
  peerTabChannel.onmessage = (event) => {
    peerReceived.push(event.data);
  };

  try {
    assert.equal(await managed.prewarm({ serverId: "srv-1", userId: "user-1", requestPermit: requester }), true);
    assert.equal(await managed.prewarm({ serverId: "srv-2", userId: "user-1", requestPermit: requester }), true);
    assert.equal(await managed.prewarm({ serverId: "srv-1", userId: "user-2", requestPermit: requester }), true);
    sockets[0]!.open();
    sockets[1]!.open();
    sockets[2]!.open();
    assert.equal(seq, 3);

    // Another tab broadcasts a personal-dictionary change for user-1 -> this tab immediately evicts
    // all servers for user-1 while leaving user-2's token & warm WS intact.
    peerTabChannel.postMessage({
      type: "dictionary_changed",
      userId: "user-1",
      reason: "dictionary_term_deleted",
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    assert.equal(sockets[0]!.readyState, 3, "srv-1:user-1 warm WS must close on cross-tab dictionary edit");
    assert.equal(sockets[1]!.readyState, 3, "srv-2:user-1 warm WS must close on cross-tab dictionary edit");
    assert.equal(sockets[2]!.readyState, 1, "srv-1:user-2 warm WS must remain untouched");

    // Re-prewarming srv-1:user-1 mints a fresh permit (old token was evicted), while srv-1:user-2 hits cache.
    assert.equal(await managed.prewarm({ serverId: "srv-1", userId: "user-1", requestPermit: requester }), true);
    assert.equal(seq, 4, "user-1 must mint a fresh permit after cross-tab invalidation");
    assert.equal(await managed.prewarm({ serverId: "srv-1", userId: "user-2", requestPermit: requester }), true);
    assert.equal(seq, 4, "user-2 must still reuse its cached permit");

    // Local notification broadcasts only { type, userId, reason } to peer tabs (never term text).
    notifyVoiceDictationDictionaryChanged("user-1", "dictionary_term_added");
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(peerReceived, [{
      type: "dictionary_changed",
      userId: "user-1",
      reason: "dictionary_term_added",
    }]);
  } finally {
    peerTabChannel.close();
    managed.dispose();
  }
});

test("cold-boot isolation: reusable pool lifecycle signals and composer/store shells never import @holtjs/live eagerly", () => {
  const webSrcRoot = path.resolve(import.meta.dirname, "../../..");
  const eagerImportRe = /(?:from|import\s*\()\s*["']@holtjs\/live(?:\/[^"']*)?["']/;
  for (const relPath of [
    "store/voiceDictationReusablePoolSignals.ts",
    "store/authStore.ts",
    "store/authCrossTabSync.ts",
    "store/serverStore.ts",
    "store/serverFeatureFlags.ts",
    "api/client.ts",
    "features/composer/voiceDictationDictionaryStore.ts",
    "features/composer/voiceDictationLazyHost.ts",
    "features/composer/voiceDictationUsageMarker.ts",
    "features/composer/useComposerVoiceDictation.ts",
  ]) {
    const code = fs.readFileSync(path.join(webSrcRoot, relPath), "utf8");
    assert.equal(
      eagerImportRe.test(code),
      false,
      `${relPath} must NOT import @holtjs/live eagerly (0 KB cold boot)`,
    );
  }
});
