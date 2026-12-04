import assert from "node:assert/strict";
import { AxiosError, AxiosHeaders } from "axios";
import { vi } from "vitest";
import "../../../../tests/helpers/domSetup";
import { VoiceDictationController } from "../voiceDictationController";
import { isVoiceDictationError, shouldFallbackToV1Permit } from "../voiceDictationDirectPermit";
import {
  buildDictationStreamUrl,
  buildPermitRequestPayload,
  classifyPermitError,
  createDirectVoiceDictationTransport,
  normalizeDictationLanguage,
  parsePermitIssued,
  parseV2PermitIssued,
} from "../voiceDictationDirectTransport";

function makeAxiosHttpError(
  status: number,
  data: Record<string, unknown>,
  headers: Record<string, string> = {},
): AxiosError {
  const code = status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST;
  const config = { headers: new AxiosHeaders() };
  return new AxiosError(
    `Request failed with status code ${status}`,
    code,
    config,
    undefined,
    {
      status,
      statusText: String(status),
      headers,
      config,
      data,
    },
  );
}
import type {
  VoiceDictationPermitIssued,
  VoiceDictationPermitRequest,
  VoiceDictationV2PermitIssued,
  VoiceDictationWebSocketLike,
} from "../voiceDictationDirectTransport";
import type {
  VoiceDictationError,
  VoiceDictationQuota,
  VoiceDictationRefinedEvent,
  VoiceDictationSnapshotEvent,
} from "../voiceDictationTransport";
import { textareaComposerField } from "../composerField";

class FakeWebSocket implements VoiceDictationWebSocketLike {
  readyState = 0;
  binaryType = "blob";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  sent: Array<string | ArrayBuffer> = [];
  closedCodes: number[] = [];

  open() {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }

  receiveJson(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  triggerClose(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }

  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }

  close(code = 1000) {
    this.readyState = 3;
    this.closedCodes.push(code);
  }
}

function makePermit(overrides: Partial<VoiceDictationPermitIssued> = {}): VoiceDictationPermitIssued {
  return {
    permit: "permit-1",
    url: "wss://live.holt.botiverse.build/v1/stream",
    ttlMs: 60_000,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    quota: {
      used: 1,
      limit: 30,
      remaining: 29,
      resetsAt: "2026-11-27T00:00:00Z",
    },
    ...overrides,
  };
}

test("normalizeDictationLanguage and buildPermitRequestPayload enforce strict UUID and language rules", () => {
  assert.equal(normalizeDictationLanguage("zh-CN"), "zh");
  assert.equal(normalizeDictationLanguage("en_US"), "en");
  assert.equal(normalizeDictationLanguage("it-IT"), "it");
  assert.equal(normalizeDictationLanguage("invalid"), undefined);

  // Valid UUID + supported language
  assert.deepEqual(
    buildPermitRequestPayload({
      channelId: "123e4567-e89b-12d3-a456-426614174000",
      language: "zh-CN",
    }),
    {
      channelId: "123e4567-e89b-12d3-a456-426614174000",
      language: "zh",
    },
  );

  // Provisional non-UUID draft key and unsupported permit language are omitted
  assert.deepEqual(
    buildPermitRequestPayload({
      channelId: "new-thread:abc123",
      language: "it-IT",
    }),
    {},
  );
});

test("parsePermitIssued and buildDictationStreamUrl require wss:// and preserve server context verbatim", () => {
  const ctx = {
    general: [{ key: "channel", value: "#raft-feature-flag" }],
    text: "artin: check joint channel",
    terms: ["Raft", "Tenny"],
  };
  const valid = parsePermitIssued(makePermit({ context: ctx }));
  assert.ok(valid);
  assert.deepEqual(valid.context, ctx);

  // Reject non-wss URLs
  assert.equal(parsePermitIssued(makePermit({ url: "ws://live.holt.botiverse.build/v1/stream" })), null);
  assert.equal(parsePermitIssued(makePermit({ url: "https://live.holt.botiverse.build/v1/stream" })), null);
  assert.throws(() => buildDictationStreamUrl("ws://example.com/v1/stream", "tok"));

  assert.equal(
    buildDictationStreamUrl("wss://live.holt.botiverse.build/v1/stream", "tok+1"),
    "wss://live.holt.botiverse.build/v1/stream?permit=tok%2B1",
  );
});

test("classifyPermitError maps all canonical server refusal codes accurately", () => {
  assert.deepEqual(
    classifyPermitError({ response: { status: 404, data: { code: "voice_dictation_disabled" } } }),
    { code: "disabled" },
  );
  assert.deepEqual(
    classifyPermitError({ response: { status: 400, data: { code: "invalid_request" } } }),
    { code: "invalid_request" },
  );
  assert.deepEqual(
    classifyPermitError({
      response: {
        status: 429,
        data: {
          code: "dictation_quota_exceeded",
          retryAfterSeconds: 3600,
          details: { used: 30, limit: 30, resetsAt: "2026-11-27T00:00:00Z" },
        },
      },
    }),
    {
      code: "quota_exceeded",
      retryAfterSeconds: 3600,
      quota: { used: 30, limit: 30, resetsAt: "2026-11-27T00:00:00Z" },
    },
  );
  assert.deepEqual(
    classifyPermitError({
      response: {
        status: 429,
        headers: { "retry-after": "12" },
        data: { code: "dictation_rate_limited" },
      },
    }),
    { code: "rate_limited", retryAfterSeconds: 12 },
  );
  assert.deepEqual(
    classifyPermitError({ response: { status: 503, data: { code: "voice_dictation_unavailable" } } }),
    { code: "unavailable" },
  );
  assert.deepEqual(classifyPermitError(new Error("network down")), { code: "connection_lost" });
});

test("full streaming flow: requests permit, forwards server context verbatim in start, streams PCM, renews at 30s, and finishes cleanly", async () => {
  vi.useFakeTimers();
  try {
    const serverContext = {
      general: [{ key: "channel", value: "#engineering" }],
      text: "Tenny: ship dictation",
      terms: ["Raft", "Artifact"],
    };
    const permitCalls: Array<{ serverId: string; payload: VoiceDictationPermitRequest }> = [];
    let ws!: FakeWebSocket;
    let connectedUrl = "";

    const transport = createDirectVoiceDictationTransport({
      requestPermit: async (serverId, payload) => {
        permitCalls.push({ serverId, payload });
        const idx = permitCalls.length;
        return makePermit({
          permit: `permit-${idx}`,
          quota: {
            used: idx,
            limit: 30,
            remaining: 30 - idx,
            resetsAt: "2026-11-27T00:00:00Z",
          },
          ...(idx === 1 ? { context: serverContext } : {}),
        });
      },
      createWebSocket: (url) => {
        connectedUrl = url;
        ws = new FakeWebSocket();
        return ws;
      },
    });

    const events: string[] = [];
    const quotas: VoiceDictationQuota[] = [];
    const errors: VoiceDictationError[] = [];
    const abort = new AbortController();

    const session = await transport.connect(
      {
        serverId: "srv-1",
        channelId: "123e4567-e89b-12d3-a456-426614174000",
        sampleRate: 16000,
        language: "it-IT",
        signal: abort.signal,
      },
      {
        onReady: () => events.push("ready"),
        onPartial: (t) => events.push(`partial:${t}`),
        onFinal: (t) => events.push(`final:${t}`),
        onQuota: (q) => quotas.push(q),
        onFinished: () => events.push("finished"),
        onError: (e) => errors.push(e),
      },
    );

    assert.equal(connectedUrl, "wss://live.holt.botiverse.build/v1/stream?permit=permit-1");
    // Permit tries v: 2 first, omitting non-enum "it" and keeping UUID channelId;
    // when the server/mock returns a v1 permit, start frame carries v: 1 + "it" + verbatim context.
    assert.deepEqual(permitCalls[0], {
      serverId: "srv-1",
      payload: { channelId: "123e4567-e89b-12d3-a456-426614174000", v: 2 },
    });
    assert.equal(quotas.length, 1);
    assert.equal(quotas[0]!.remaining, 29);

    ws.open();
    assert.equal(ws.sent.length, 1);
    assert.deepEqual(JSON.parse(ws.sent[0] as string), {
      deck: "start",
      v: 1,
      sample_rate: 16000,
      language: "it",
      context: serverContext,
      refine: "both",
    });

    // Audio before ready is ignored safely.
    session.sendAudio(new ArrayBuffer(320));
    assert.equal(ws.sent.length, 1);

    ws.receiveJson({ deck: "ready" });
    assert.deepEqual(events, ["ready"]);

    const pcm = new ArrayBuffer(3200);
    session.sendAudio(pcm);
    assert.equal(ws.sent.length, 2);
    assert.equal(ws.sent[1], pcm);

    ws.receiveJson({ deck: "partial", text: "你好" });
    ws.receiveJson({ deck: "final", text: "你好 Raft" });
    assert.deepEqual(events, ["ready", "partial:你好", "final:你好 Raft"]);

    // Advance 30 s -> triggers renewal permit + `{ deck: "permit", permit: "permit-2" }`
    await vi.advanceTimersByTimeAsync(30_000);
    assert.equal(permitCalls.length, 2);
    assert.equal(quotas.length, 2);
    assert.equal(quotas[1]!.remaining, 28);
    assert.deepEqual(JSON.parse(ws.sent[2] as string), {
      deck: "permit",
      permit: "permit-2",
    });

    // Graceful finish sends `{ deck: "finish" }` and resolves upon `{ deck: "finished" }`.
    const finishPromise = session.finish();
    assert.deepEqual(JSON.parse(ws.sent[3] as string), { deck: "finish" });
    ws.receiveJson({ deck: "finished" });
    await finishPromise;

    assert.deepEqual(events, ["ready", "partial:你好", "final:你好 Raft", "finished"]);
    assert.deepEqual(errors, []);
    assert.deepEqual(ws.closedCodes, [1000]);

    // No further renewals fire after finish.
    await vi.advanceTimersByTimeAsync(60_000);
    assert.equal(permitCalls.length, 2);
  } finally {
    vi.useRealTimers();
  }
});

test("renewal retries once on transient network failure and fails cleanly on quota_exceeded", async () => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    let ws!: FakeWebSocket;
    const errors: VoiceDictationError[] = [];

    const transport = createDirectVoiceDictationTransport({
      now: () => Date.now(),
      requestPermit: async () => {
        calls += 1;
        if (calls === 1) return makePermit({ permit: "p1", ttlMs: 60_000 });
        if (calls === 2) throw new Error("transient network blip");
        if (calls === 3) return makePermit({ permit: "p2", ttlMs: 60_000 });
        throw makeAxiosHttpError(429, {
          code: "dictation_quota_exceeded",
          retryAfterSeconds: 600,
          details: { used: 30, limit: 30, resetsAt: "2026-11-27T00:00:00Z" },
        });
      },
      createWebSocket: () => {
        ws = new FakeWebSocket();
        return ws;
      },
    });

    await transport.connect(
      { serverId: "srv-1", sampleRate: 16000, signal: new AbortController().signal },
      {
        onReady: () => undefined,
        onPartial: () => undefined,
        onFinal: () => undefined,
        onFinished: () => undefined,
        onError: (e) => errors.push(e),
      },
    );

    ws.open();
    ws.receiveJson({ deck: "ready" });

    // 30 s: transient failure -> schedules 5 s retry (still ~30 s before expiry).
    await vi.advanceTimersByTimeAsync(30_000);
    assert.equal(calls, 2);
    assert.deepEqual(errors, []);

    // +5 s: retry succeeds -> sends p2.
    await vi.advanceTimersByTimeAsync(5_000);
    assert.equal(calls, 3);
    assert.deepEqual(JSON.parse(ws.sent[1] as string), { deck: "permit", permit: "p2" });
    assert.deepEqual(errors, []);

    // +30 s: next renewal hits quota_exceeded -> fails immediately with no retry.
    await vi.advanceTimersByTimeAsync(30_000);
    assert.equal(calls, 4);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.code, "quota_exceeded");
    assert.equal(errors[0]!.quota?.used, 30);
  } finally {
    vi.useRealTimers();
  }
});

test("unexpected close mid-stream reports connection_lost, while close during finish settles cleanly", async () => {
  let ws1!: FakeWebSocket;
  const errors1: VoiceDictationError[] = [];
  const transport1 = createDirectVoiceDictationTransport({
    requestPermit: async () => makePermit(),
    createWebSocket: () => {
      ws1 = new FakeWebSocket();
      return ws1;
    },
  });

  await transport1.connect(
    { serverId: "srv-1", sampleRate: 16000, signal: new AbortController().signal },
    {
      onReady: () => undefined,
      onPartial: () => undefined,
      onFinal: () => undefined,
      onFinished: () => undefined,
      onError: (e) => errors1.push(e),
    },
  );
  ws1.open();
  ws1.receiveJson({ deck: "ready" });
  ws1.triggerClose(1006);
  assert.deepEqual(errors1, [{ code: "connection_lost" }]);

  // Close during finish() resolves cleanly without error.
  let ws2!: FakeWebSocket;
  const errors2: VoiceDictationError[] = [];
  let finishedCount = 0;
  const transport2 = createDirectVoiceDictationTransport({
    requestPermit: async () => makePermit(),
    createWebSocket: () => {
      ws2 = new FakeWebSocket();
      return ws2;
    },
  });

  const session2 = await transport2.connect(
    { serverId: "srv-1", sampleRate: 16000, signal: new AbortController().signal },
    {
      onReady: () => undefined,
      onPartial: () => undefined,
      onFinal: () => undefined,
      onFinished: () => { finishedCount += 1; },
      onError: (e) => errors2.push(e),
    },
  );
  ws2.open();
  ws2.receiveJson({ deck: "ready" });
  const finishing = session2.finish();
  ws2.triggerClose(1000);
  await finishing;
  assert.equal(finishedCount, 1);
  assert.deepEqual(errors2, []);
});

test("handshake timeout fails with connection_lost and abort suppresses error callbacks", async () => {
  vi.useFakeTimers();
  try {
    let ws!: FakeWebSocket;
    const errors: VoiceDictationError[] = [];
    const transport = createDirectVoiceDictationTransport({
      handshakeTimeoutMs: 2_000,
      requestPermit: async () => makePermit(),
      createWebSocket: () => {
        ws = new FakeWebSocket();
        return ws;
      },
    });

    await transport.connect(
      { serverId: "srv-1", sampleRate: 16000, signal: new AbortController().signal },
      {
        onReady: () => undefined,
        onPartial: () => undefined,
        onFinal: () => undefined,
        onFinished: () => undefined,
        onError: (e) => errors.push(e),
      },
    );
    ws.open();
    // Never receives `ready` -> times out.
    await vi.advanceTimersByTimeAsync(2_000);
    assert.deepEqual(errors, [{ code: "connection_lost" }]);
    assert.deepEqual(ws.closedCodes, [1000]);
  } finally {
    vi.useRealTimers();
  }
});

test("end-to-end integration: VoiceDictationController + DirectVoiceDictationTransport streams into textarea and finishes cleanly", async () => {
  const textarea = document.createElement("textarea");
  textarea.value = "Draft: ";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.setSelectionRange(7, 7);
  let syncedValue = textarea.value;

  let ws!: FakeWebSocket;
  const serverContext = {
    general: [{ key: "channel", value: "#raft-feature-flag" }],
    terms: ["Raft", "joint channel"],
  };
  const transport = createDirectVoiceDictationTransport({
    requestPermit: async () => makePermit({ context: serverContext }),
    createWebSocket: () => {
      ws = new FakeWebSocket();
      return ws;
    },
  });

  const controller = new VoiceDictationController({
    transport,
    composer: {
      getInput: () => textareaComposerField(textarea),
      getValue: () => syncedValue,
      getSelection: () => ({ start: textarea.selectionStart, end: textarea.selectionEnd }),
      syncComposerValue: (next) => { syncedValue = next; },
    },
    stopPostRollMs: 0,
    acquireReloadHold: () => () => undefined,
    startMic: async (opts) => {
      opts.onChunk({ pcm16: new ArrayBuffer(3200), rms: 0.5, sampleCount: 1600 });
      return {
        flushAndStop: async () => {
          opts.onChunk({ pcm16: new ArrayBuffer(640), rms: 0.2, sampleCount: 320 });
        },
        stopImmediately: () => undefined,
      };
    },
  });

  await controller.start({
    serverId: "srv-1",
    channelId: "123e4567-e89b-12d3-a456-426614174000",
    language: "zh-CN",
  });
  // Zero-wait start enters listening as soon as mic is live; settle microtasks
  // so the background permit + WebSocket connect binds its session handle.
  assert.equal(controller.getState().phase, "listening");
  await Promise.resolve();
  await Promise.resolve();
  ws.open();
  assert.deepEqual(JSON.parse(ws.sent[0] as string), {
    deck: "start",
    v: 1,
    sample_rate: 16000,
    language: "zh",
    context: serverContext,
    refine: "both",
  });

  ws.receiveJson({ deck: "ready" });
  assert.equal(controller.getState().phase, "listening");
  // Pre-ready PCM chunk flushed on ready.
  assert.equal((ws.sent[1] as ArrayBuffer).byteLength, 3200);

  ws.receiveJson({ deck: "partial", text: "呃联合频" });
  assert.equal(textarea.value, "Draft: 呃联合频");
  ws.receiveJson({ deck: "final", id: 1, text: "呃联合频道正常" });
  assert.equal(textarea.value, "Draft: 呃联合频道正常");
  ws.receiveJson({
    deck: "refined",
    scope: "utterance",
    id: 1,
    text: "联合频道正常。",
    raw: "呃联合频道正常",
  });
  assert.equal(textarea.value, "Draft: 联合频道正常。");

  const stopping = controller.stop();
  await Promise.resolve();
  // Tail audio flushed (sent[2]) and finish frame sent (sent[3]).
  assert.equal((ws.sent[2] as ArrayBuffer).byteLength, 640);
  assert.deepEqual(JSON.parse(ws.sent[3] as string), { deck: "finish" });

  ws.receiveJson({
    deck: "refined",
    scope: "session",
    text: "联合频道正常。",
    raw: "呃联合频道正常",
  });
  ws.receiveJson({ deck: "finished" });
  await stopping;
  assert.equal(controller.getState().phase, "idle");
  assert.equal(syncedValue, "Draft: 联合频道正常。");

  // One Undo takes back the whole session, refinements included.
  assert.equal(controller.undo(), true);
  assert.equal(textarea.value, "Draft: ");
  assert.equal(controller.undo(), false);

  textarea.remove();
});

test("direct transport parses final.id and refined frames, drops malformed refined frames, handles failed during finish, and extends finish deadline for refine", async () => {
  vi.useFakeTimers();
  try {
    let ws!: FakeWebSocket;
    const finals: Array<{ text: string; id: number | undefined }> = [];
    const refined: VoiceDictationRefinedEvent[] = [];
    const errors: VoiceDictationError[] = [];
    let finished = 0;

    const transport = createDirectVoiceDictationTransport({
      requestPermit: async () => makePermit(),
      createWebSocket: () => {
        ws = new FakeWebSocket();
        return ws;
      },
    });

    const session = await transport.connect(
      { serverId: "srv-1", sampleRate: 16000, signal: new AbortController().signal },
      {
        onReady: () => undefined,
        onPartial: () => undefined,
        onFinal: (text, id) => finals.push({ text, id }),
        onRefined: (event) => refined.push(event),
        onFinished: () => { finished += 1; },
        onError: (e) => errors.push(e),
      },
    );

    ws.open();
    assert.equal((JSON.parse(ws.sent[0] as string) as { refine?: unknown }).refine, "both");
    ws.receiveJson({ deck: "ready" });

    ws.receiveJson({ deck: "final", id: 1, text: "呃你好" });
    ws.receiveJson({ deck: "final", id: 0, text: "bad id" });
    ws.receiveJson({ deck: "refined", scope: "utterance", id: 1, text: "你好。", raw: "呃你好" });
    // Malformed refined frames must be ignored safely.
    ws.receiveJson({ deck: "refined", scope: "utterance", text: "missing id", raw: "x" });
    ws.receiveJson({ deck: "refined", scope: "utterance", id: -1, text: "neg id", raw: "x" });
    ws.receiveJson({ deck: "refined", scope: "session", id: 1, text: "session with id", raw: "x" });
    ws.receiveJson({ deck: "refined", scope: "bogus", text: "bad scope", raw: "x" });

    assert.deepEqual(finals, [
      { text: "呃你好", id: 1 },
      { text: "bad id", id: undefined },
    ]);
    assert.deepEqual(refined, [
      { scope: "utterance", id: 1, text: "你好。", raw: "呃你好" },
    ]);

    // Finish stays open past 3 s so post-finish utterance drain + session refine can arrive.
    const finishPromise = session.finish();
    await vi.advanceTimersByTimeAsync(4_500);
    assert.equal(finished, 0, "refine-enabled finish must not prematurely time out at 3 s");

    ws.receiveJson({ deck: "refined", scope: "session", text: "你好世界。", raw: "呃你好" });
    ws.receiveJson({ deck: "finished" });
    await finishPromise;
    assert.equal(finished, 1);
    assert.deepEqual(errors, []);
    assert.deepEqual(refined[1], { scope: "session", text: "你好世界。", raw: "呃你好" });

    // refine: false omits `refine` from start frame and settles cleanly on timeout without error.
    let ws2!: FakeWebSocket;
    const errors2: VoiceDictationError[] = [];
    let finished2 = 0;
    const transport2 = createDirectVoiceDictationTransport({
      requestPermit: async () => makePermit(),
      createWebSocket: () => {
        ws2 = new FakeWebSocket();
        return ws2;
      },
    });
    const session2 = await transport2.connect(
      { serverId: "srv-1", sampleRate: 16000, refine: false, signal: new AbortController().signal },
      {
        onReady: () => undefined,
        onPartial: () => undefined,
        onFinal: () => undefined,
        onFinished: () => { finished2 += 1; },
        onError: (e) => errors2.push(e),
      },
    );
    ws2.open();
    assert.equal("refine" in (JSON.parse(ws2.sent[0] as string) as Record<string, unknown>), false);
    ws2.receiveJson({ deck: "ready" });
    const f2 = session2.finish();
    await vi.advanceTimersByTimeAsync(3_000);
    await f2;
    assert.equal(finished2, 1);
    assert.deepEqual(errors2, []);

    // Upstream `failed` frame mid-stream fails cleanly; during finish it settles cleanly without error.
    let ws3!: FakeWebSocket;
    const errors3: VoiceDictationError[] = [];
    const transport3 = createDirectVoiceDictationTransport({
      requestPermit: async () => makePermit(),
      createWebSocket: () => {
        ws3 = new FakeWebSocket();
        return ws3;
      },
    });
    await transport3.connect(
      { serverId: "srv-1", sampleRate: 16000, signal: new AbortController().signal },
      {
        onReady: () => undefined,
        onPartial: () => undefined,
        onFinal: () => undefined,
        onFinished: () => undefined,
        onError: (e) => errors3.push(e),
      },
    );
    ws3.open();
    ws3.receiveJson({ deck: "ready" });
    ws3.receiveJson({ deck: "failed", code: "E_UPSTREAM", message: "asr down" });
    assert.deepEqual(errors3, [{ code: "unavailable" }]);
  } finally {
    vi.useRealTimers();
  }
});

function makeV2Permit(overrides: Partial<VoiceDictationV2PermitIssued> = {}): VoiceDictationV2PermitIssued {
  return {
    permit: "hv2.kid.body.sig",
    url: "wss://live.holt.botiverse.build/v1/stream",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    maxDurationSeconds: 600,
    quota: {
      usedSeconds: 120,
      limitSeconds: 7200,
      remainingSeconds: 7080,
      resetsAt: "2026-11-27T00:00:00Z",
    },
    ...overrides,
  };
}

test("v2 thin-client primary path: requests v:2 permit, sends minimal start, streams text snapshots with zero renewals, and sends stop/done", async () => {
  vi.useFakeTimers();
  try {
    const parsedV2 = parseV2PermitIssued(makeV2Permit());
    assert.ok(parsedV2);
    assert.equal(parsedV2.maxDurationSeconds, 600);
    assert.equal(parseV2PermitIssued(makeV2Permit({ url: "ws://insecure.example/v1/stream" })), null);

    // v2 429 quota refusal preserves resetsAt from usedSeconds/limitSeconds.
    assert.deepEqual(
      classifyPermitError({
        response: {
          status: 429,
          data: {
            code: "dictation_quota_exceeded",
            retryAfterSeconds: 3600,
            details: { usedSeconds: 7200, limitSeconds: 7200, resetsAt: "2026-11-27T00:00:00Z" },
          },
        },
      }),
      {
        code: "quota_exceeded",
        retryAfterSeconds: 3600,
        quota: { used: 7200, limit: 7200, resetsAt: "2026-11-27T00:00:00Z", unit: "seconds" },
      },
    );

    const permitCalls: VoiceDictationPermitRequest[] = [];
    let ws!: FakeWebSocket;
    const snapshots: VoiceDictationSnapshotEvent[] = [];
    const quotas: VoiceDictationQuota[] = [];
    const errors: VoiceDictationError[] = [];
    let readyCount = 0;
    let finishedCount = 0;

    const transport = createDirectVoiceDictationTransport({
      requestPermit: async (_serverId, payload) => {
        permitCalls.push(payload);
        return makeV2Permit();
      },
      createWebSocket: () => {
        ws = new FakeWebSocket();
        return ws;
      },
    });

    const session = await transport.connect(
      {
        serverId: "srv-1",
        channelId: "123e4567-e89b-12d3-a456-426614174000",
        sampleRate: 16000,
        language: "zh-CN",
        signal: new AbortController().signal,
      },
      {
        onReady: () => { readyCount += 1; },
        onPartial: () => undefined,
        onFinal: () => undefined,
        onSnapshot: (s) => snapshots.push(s),
        onQuota: (q) => quotas.push(q),
        onFinished: () => { finishedCount += 1; },
        onError: (e) => errors.push(e),
      },
    );

    assert.deepEqual(permitCalls, [{
      channelId: "123e4567-e89b-12d3-a456-426614174000",
      language: "zh",
      v: 2,
    }]);
    assert.deepEqual(quotas, [{
      used: 120,
      limit: 7200,
      remaining: 7080,
      resetsAt: "2026-11-27T00:00:00Z",
      unit: "seconds",
    }]);

    ws.open();
    // Strict closed v2 start frame: no language, context, hotwords, or refine; defaults synchronously to mode: "tap".
    assert.deepEqual(JSON.parse(ws.sent[0] as string), {
      deck: "start",
      v: 2,
      sample_rate: 16000,
      mode: "tap",
    });
    ws.receiveJson({ deck: "ready" });
    assert.equal(readyCount, 1);

    // No 30 s permit renewals on v2 even past 120 s.
    await vi.advanceTimersByTimeAsync(120_000);
    assert.equal(permitCalls.length, 1);

    ws.receiveJson({ deck: "text", text: "Please ship", stable_len: 0 });
    ws.receiveJson({ deck: "text", text: "Please ship it on Friday.", stable_len: 25 });
    ws.receiveJson({ deck: "text", text: "Please ship it on Friday!", refined: true });
    assert.deepEqual(snapshots, [
      { text: "Please ship", stableLen: 0 },
      { text: "Please ship it on Friday.", stableLen: 25 },
      { text: "Please ship it on Friday!", stableLen: 25, refined: true },
    ]);

    const stopping = session.finish();
    assert.deepEqual(JSON.parse(ws.sent[1] as string), { deck: "stop" });
    ws.receiveJson({ deck: "done" });
    await stopping;
    assert.equal(finishedCount, 1);
    assert.deepEqual(errors, []);
  } finally {
    vi.useRealTimers();
  }
});

test("v2 permit silently falls back once to v1 (omitting v) on real AxiosError 400 or 503, never loops, classifies 429/403/network errors, and maps v2 WS error codes", async () => {
  // Real AxiosError instances carry string `code` ("ERR_BAD_REQUEST" / "ERR_BAD_RESPONSE" / "ERR_NETWORK")
  // and must NEVER be mistaken for already-classified VoiceDictationError objects.
  const axios400 = makeAxiosHttpError(400, { code: "invalid_request" });
  const axios503 = makeAxiosHttpError(503, { code: "voice_dictation_unavailable" });
  const axios429 = makeAxiosHttpError(429, {
    code: "dictation_quota_exceeded",
    details: { usedSeconds: 7200, limitSeconds: 7200, resetsAt: "2026-11-27T00:00:00Z" },
  });
  const axiosNetwork = new AxiosError("Network Error", AxiosError.ERR_NETWORK);
  assert.equal(isVoiceDictationError(axios400), false);
  assert.equal(isVoiceDictationError(axios503), false);
  assert.equal(isVoiceDictationError(axios429), false);
  assert.equal(isVoiceDictationError(axiosNetwork), false);
  assert.equal(isVoiceDictationError({ code: "ERR_BAD_REQUEST" }), false);
  assert.equal(isVoiceDictationError({ code: "quota_exceeded" }), true);
  assert.equal(shouldFallbackToV1Permit(axios400), true);
  assert.equal(shouldFallbackToV1Permit(axios503), true);
  assert.equal(shouldFallbackToV1Permit(axios429), false);
  assert.equal(shouldFallbackToV1Permit(axiosNetwork), false);

  for (const status of [400, 503] as const) {
    const permitCalls: VoiceDictationPermitRequest[] = [];
    let ws!: FakeWebSocket;
    const errors: VoiceDictationError[] = [];
    const transport = createDirectVoiceDictationTransport({
      requestPermit: async (_serverId, payload) => {
        permitCalls.push(payload);
        if (payload.v === 2) {
          throw makeAxiosHttpError(status, {
            code: status === 400 ? "invalid_request" : "voice_dictation_unavailable",
          });
        }
        return makePermit({ permit: `v1-fallback-${status}` });
      },
      createWebSocket: () => {
        ws = new FakeWebSocket();
        return ws;
      },
    });
    await transport.connect(
      { serverId: "srv-1", channelId: "123e4567-e89b-12d3-a456-426614174000", sampleRate: 16000, signal: new AbortController().signal },
      {
        onReady: () => undefined,
        onPartial: () => undefined,
        onFinal: () => undefined,
        onFinished: () => undefined,
        onError: (e) => errors.push(e),
      },
    );
    // Retried silently once WITHOUT `v` (compatible with pre-#17150 rolled-back strict schemas).
    assert.deepEqual(permitCalls, [
      { channelId: "123e4567-e89b-12d3-a456-426614174000", v: 2 },
      { channelId: "123e4567-e89b-12d3-a456-426614174000" },
    ]);
    assert.equal("v" in permitCalls[1]!, false);
    assert.deepEqual(errors, []);
    ws.open();
    assert.equal((JSON.parse(ws.sent[0] as string) as { v: number }).v, 1);
    ws.close();
  }

  // Double real AxiosError 503 stops after 1 retry (2 calls total) and surfaces unavailable.
  let doubleCalls = 0;
  const doubleFail = createDirectVoiceDictationTransport({
    requestPermit: async () => {
      doubleCalls += 1;
      throw makeAxiosHttpError(503, { code: "voice_dictation_unavailable" });
    },
  });
  await assert.rejects(
    doubleFail.connect(
      { serverId: "srv-1", sampleRate: 16000, signal: new AbortController().signal },
      { onReady: () => undefined, onPartial: () => undefined, onFinal: () => undefined, onFinished: () => undefined, onError: () => undefined },
    ),
    (err: VoiceDictationError) => err.code === "unavailable",
  );
  assert.equal(doubleCalls, 2);

  // Real AxiosError 429 quota_exceeded on v2 does NOT retry with v1 and preserves quota metadata.
  let quotaCalls = 0;
  const quotaFail = createDirectVoiceDictationTransport({
    requestPermit: async () => {
      quotaCalls += 1;
      throw makeAxiosHttpError(429, {
        code: "dictation_quota_exceeded",
        details: { usedSeconds: 7200, limitSeconds: 7200, resetsAt: "2026-11-27T00:00:00Z" },
      });
    },
  });
  await assert.rejects(
    quotaFail.connect(
      { serverId: "srv-1", sampleRate: 16000, signal: new AbortController().signal },
      { onReady: () => undefined, onPartial: () => undefined, onFinal: () => undefined, onFinished: () => undefined, onError: () => undefined },
    ),
    (err: VoiceDictationError) =>
      err.code === "quota_exceeded"
      && err.quota?.used === 7200
      && err.quota?.limit === 7200
      && err.quota?.unit === "seconds"
      && err.quota?.resetsAt === "2026-11-27T00:00:00Z",
  );
  assert.equal(quotaCalls, 1);

  // Real AxiosError 403 disabled does NOT retry with v1 and classifies as disabled.
  let disabledCalls = 0;
  const disabledFail = createDirectVoiceDictationTransport({
    requestPermit: async () => {
      disabledCalls += 1;
      throw makeAxiosHttpError(403, { code: "voice_dictation_disabled" });
    },
  });
  await assert.rejects(
    disabledFail.connect(
      { serverId: "srv-1", sampleRate: 16000, signal: new AbortController().signal },
      { onReady: () => undefined, onPartial: () => undefined, onFinal: () => undefined, onFinished: () => undefined, onError: () => undefined },
    ),
    (err: VoiceDictationError) => err.code === "disabled",
  );
  assert.equal(disabledCalls, 1);

  // Closed v2 WS error codes map to exact client error codes.
  const wsCodePairs: Array<[string, VoiceDictationError["code"]]> = [
    ["session_limit_reached", "session_limit_reached"],
    ["quota_exceeded", "quota_exceeded"],
    ["busy", "busy"],
    ["unavailable", "unavailable"],
    ["invalid_permit", "connection_lost"],
    ["protocol_error", "connection_lost"],
  ];
  for (const [wireCode, expectedCode] of wsCodePairs) {
    let ws!: FakeWebSocket;
    const errors: VoiceDictationError[] = [];
    const t = createDirectVoiceDictationTransport({
      requestPermit: async () => makeV2Permit(),
      createWebSocket: () => {
        ws = new FakeWebSocket();
        return ws;
      },
    });
    await t.connect(
      { serverId: "srv-1", sampleRate: 16000, signal: new AbortController().signal },
      { onReady: () => undefined, onPartial: () => undefined, onFinal: () => undefined, onFinished: () => undefined, onError: (e) => errors.push(e) },
    );
    ws.open();
    ws.receiveJson({ deck: "ready" });
    ws.receiveJson({ deck: "error", code: wireCode, message: "test" });
    assert.deepEqual(errors, [{ code: expectedCode }], `expected ${wireCode} -> ${expectedCode}`);
  }
});

test("permit payload includes normalized draftBefore/draftAfter/contactHints, retries once stripped on 400 invalid_request, coexists with v2->v1 fallback, and omits them on v1 renewals (#wg-call:#9, #wg-call:#19)", async () => {
  // 1. buildPermitRequestPayload normalizes draftBefore, draftAfter & contactHints and omits empty values.
  assert.deepEqual(
    buildPermitRequestPayload({
      channelId: "123e4567-e89b-12d3-a456-426614174000",
      language: "zh-CN",
      v: 2,
      draftBefore: "  Hello\u0000\nWorld  ",
      draftAfter: "\r\nNext\u0000\tLine  ",
      contactHints: ["Alice\nChen", "alice chen", "x".repeat(65)],
    }),
    {
      channelId: "123e4567-e89b-12d3-a456-426614174000",
      language: "zh",
      v: 2,
      draftBefore: "Hello\nWorld",
      draftAfter: "\nNext\tLine",
      contactHints: ["Alice Chen"],
    },
  );
  assert.deepEqual(
    buildPermitRequestPayload({
      v: 2,
      draftBefore: "   \u200B  ",
      draftAfter: "  \n\t  ",
      contactHints: ["", "   "],
    }),
    { v: 2 },
  );

  // 2. Rolled-back v2 server (accepts v: 2 + draftBefore/contactHints, rejects unknown draftAfter with 400):
  //    silently retries ONCE without caller context fields while STAYING on v: 2.
  {
    const calls: VoiceDictationPermitRequest[] = [];
    let ws!: FakeWebSocket;
    const transport = createDirectVoiceDictationTransport({
      requestPermit: async (_serverId, payload) => {
        calls.push(payload);
        if (payload.draftAfter !== undefined) {
          throw makeAxiosHttpError(400, { code: "invalid_request" });
        }
        return makeV2Permit();
      },
      createWebSocket: () => {
        ws = new FakeWebSocket();
        return ws;
      },
    });
    const session = await transport.connect(
      {
        serverId: "srv-1",
        channelId: "123e4567-e89b-12d3-a456-426614174000",
        sampleRate: 16000,
        draftBefore: "Prior draft",
        draftAfter: "方案有没有问题",
        contactHints: ["Tenny"],
        signal: new AbortController().signal,
      },
      { onReady: () => undefined, onPartial: () => undefined, onFinal: () => undefined, onFinished: () => undefined, onError: () => undefined },
    );
    assert.deepEqual(calls, [
      {
        channelId: "123e4567-e89b-12d3-a456-426614174000",
        v: 2,
        draftBefore: "Prior draft",
        draftAfter: "方案有没有问题",
        contactHints: ["Tenny"],
      },
      {
        channelId: "123e4567-e89b-12d3-a456-426614174000",
        v: 2,
      },
    ]);
    ws.open();
    assert.equal((JSON.parse(ws.sent[0] as string) as { v: number }).v, 2);
    session.abort();
  }

  // 2b. Rolled-back v2 server rejecting ONLY draftAfter when no draftBefore/contactHints were present.
  {
    const calls: VoiceDictationPermitRequest[] = [];
    let ws!: FakeWebSocket;
    const transport = createDirectVoiceDictationTransport({
      requestPermit: async (_serverId, payload) => {
        calls.push(payload);
        if (payload.draftAfter !== undefined) {
          throw makeAxiosHttpError(400, { code: "invalid_request" });
        }
        return makeV2Permit();
      },
      createWebSocket: () => {
        ws = new FakeWebSocket();
        return ws;
      },
    });
    const session = await transport.connect(
      {
        serverId: "srv-1",
        channelId: "123e4567-e89b-12d3-a456-426614174000",
        sampleRate: 16000,
        draftAfter: "suffix only",
        signal: new AbortController().signal,
      },
      { onReady: () => undefined, onPartial: () => undefined, onFinal: () => undefined, onFinished: () => undefined, onError: () => undefined },
    );
    assert.deepEqual(calls, [
      { channelId: "123e4567-e89b-12d3-a456-426614174000", v: 2, draftAfter: "suffix only" },
      { channelId: "123e4567-e89b-12d3-a456-426614174000", v: 2 },
    ]);
    ws.open();
    assert.equal((JSON.parse(ws.sent[0] as string) as { v: number }).v, 2);
    session.abort();
  }

  // 3. Pre-#17150 rolled-back server (rejects both hints AND v: 2 with 400):
  //    strips hints once on v: 2, then falls back cleanly to bare v1 without hints.
  {
    const calls: VoiceDictationPermitRequest[] = [];
    let ws!: FakeWebSocket;
    const transport = createDirectVoiceDictationTransport({
      requestPermit: async (_serverId, payload) => {
        calls.push(payload);
        if (payload.v !== undefined || payload.draftBefore !== undefined || payload.draftAfter !== undefined || payload.contactHints !== undefined) {
          throw makeAxiosHttpError(400, { code: "invalid_request" });
        }
        return makePermit({ permit: "v1-ancient-fallback" });
      },
      createWebSocket: () => {
        ws = new FakeWebSocket();
        return ws;
      },
    });
    const session = await transport.connect(
      {
        serverId: "srv-1",
        channelId: "123e4567-e89b-12d3-a456-426614174000",
        sampleRate: 16000,
        draftBefore: "Prior draft",
        draftAfter: "After draft",
        contactHints: ["Tenny"],
        signal: new AbortController().signal,
      },
      { onReady: () => undefined, onPartial: () => undefined, onFinal: () => undefined, onFinished: () => undefined, onError: () => undefined },
    );
    assert.deepEqual(calls, [
      { channelId: "123e4567-e89b-12d3-a456-426614174000", v: 2, draftBefore: "Prior draft", draftAfter: "After draft", contactHints: ["Tenny"] },
      { channelId: "123e4567-e89b-12d3-a456-426614174000", v: 2 },
      { channelId: "123e4567-e89b-12d3-a456-426614174000" },
    ]);
    ws.open();
    assert.equal((JSON.parse(ws.sent[0] as string) as { v: number }).v, 1);
    session.abort();
  }

  // 4. Modern server with holt-live v2 503: falls back to v1 KEEPING draftBefore/draftAfter/contactHints,
  //    while subsequent 30 s v1 renewals omit draftBefore/draftAfter/contactHints.
  vi.useFakeTimers();
  try {
    const calls: VoiceDictationPermitRequest[] = [];
    let ws!: FakeWebSocket;
    const transport = createDirectVoiceDictationTransport({
      requestPermit: async (_serverId, payload) => {
        calls.push(payload);
        if (payload.v === 2) {
          throw makeAxiosHttpError(503, { code: "voice_dictation_unavailable" });
        }
        return makePermit({ permit: `v1-${calls.length}`, ttlMs: 60_000 });
      },
      createWebSocket: () => {
        ws = new FakeWebSocket();
        return ws;
      },
    });
    const session = await transport.connect(
      {
        serverId: "srv-1",
        channelId: "123e4567-e89b-12d3-a456-426614174000",
        sampleRate: 16000,
        draftBefore: "Keep on v1 fallback",
        draftAfter: "\nKeep suffix on v1 fallback",
        contactHints: ["Kate"],
        signal: new AbortController().signal,
      },
      { onReady: () => undefined, onPartial: () => undefined, onFinal: () => undefined, onFinished: () => undefined, onError: () => undefined },
    );
    ws.open();
    ws.receiveJson({ deck: "ready" });
    await vi.advanceTimersByTimeAsync(30_000);
    assert.deepEqual(calls, [
      { channelId: "123e4567-e89b-12d3-a456-426614174000", v: 2, draftBefore: "Keep on v1 fallback", draftAfter: "\nKeep suffix on v1 fallback", contactHints: ["Kate"] },
      { channelId: "123e4567-e89b-12d3-a456-426614174000", draftBefore: "Keep on v1 fallback", draftAfter: "\nKeep suffix on v1 fallback", contactHints: ["Kate"] },
      { channelId: "123e4567-e89b-12d3-a456-426614174000" },
    ]);
    session.abort();
  } finally {
    vi.useRealTimers();
  }

  // 5. Persistent 400 stops cleanly (never loops) and surfaces invalid_request.
  {
    let count = 0;
    const transport = createDirectVoiceDictationTransport({
      requestPermit: async () => {
        count += 1;
        throw makeAxiosHttpError(400, { code: "invalid_request" });
      },
    });
    await assert.rejects(
      transport.connect(
        {
          serverId: "srv-1",
          sampleRate: 16000,
          draftBefore: "Draft",
          draftAfter: "After",
          contactHints: ["Kate"],
          signal: new AbortController().signal,
        },
        { onReady: () => undefined, onPartial: () => undefined, onFinal: () => undefined, onFinished: () => undefined, onError: () => undefined },
      ),
      (err: VoiceDictationError) => err.code === "invalid_request",
    );
    assert.equal(count, 3);
  }
});

test("v2 start frame carries mode ('hold' | 'tap'), waits only for Option A deferred mode settlement, aborts cleanly without sending start, and omits mode on v1 fallback", async () => {
  // 1. Synchronous mode: "hold" sends immediately inside ws.open().
  {
    let ws!: FakeWebSocket;
    const transport = createDirectVoiceDictationTransport({
      requestPermit: async () => makeV2Permit(),
      createWebSocket: () => {
        ws = new FakeWebSocket();
        return ws;
      },
    });
    const session = await transport.connect(
      { serverId: "srv-1", sampleRate: 16000, mode: "hold", signal: new AbortController().signal },
      { onReady: () => undefined, onPartial: () => undefined, onFinal: () => undefined, onFinished: () => undefined, onError: () => undefined },
    );
    ws.open();
    assert.deepEqual(JSON.parse(ws.sent[0] as string), {
      deck: "start",
      v: 2,
      sample_rate: 16000,
      mode: "hold",
    });
    session.abort();
  }

  // 2. Option A deferred mode Promise resolving AFTER ws.open() holds ONLY the v2 start frame.
  {
    let ws!: FakeWebSocket;
    let resolveMode!: (mode: "tap" | "hold") => void;
    const modePromise = new Promise<"tap" | "hold">((resolve) => { resolveMode = resolve; });
    const transport = createDirectVoiceDictationTransport({
      requestPermit: async () => makeV2Permit(),
      createWebSocket: () => {
        ws = new FakeWebSocket();
        return ws;
      },
    });
    const session = await transport.connect(
      { serverId: "srv-1", sampleRate: 16000, mode: modePromise, signal: new AbortController().signal },
      { onReady: () => undefined, onPartial: () => undefined, onFinal: () => undefined, onFinished: () => undefined, onError: () => undefined },
    );
    ws.open();
    assert.equal(ws.sent.length, 0, "v2 start must wait until gesture mode settles");

    resolveMode("hold");
    await Promise.resolve();
    assert.equal(ws.sent.length, 1);
    assert.deepEqual(JSON.parse(ws.sent[0] as string), {
      deck: "start",
      v: 2,
      sample_rate: 16000,
      mode: "hold",
    });
    session.abort();
  }

  // 3. Option A deferred mode Promise resolving BEFORE ws.open() sends synchronously inside ws.open().
  {
    let ws!: FakeWebSocket;
    let resolveMode!: (mode: "tap" | "hold") => void;
    const modePromise = new Promise<"tap" | "hold">((resolve) => { resolveMode = resolve; });
    const transport = createDirectVoiceDictationTransport({
      requestPermit: async () => makeV2Permit(),
      createWebSocket: () => {
        ws = new FakeWebSocket();
        return ws;
      },
    });
    const session = await transport.connect(
      { serverId: "srv-1", sampleRate: 16000, mode: modePromise, signal: new AbortController().signal },
      { onReady: () => undefined, onPartial: () => undefined, onFinal: () => undefined, onFinished: () => undefined, onError: () => undefined },
    );
    resolveMode("tap");
    await Promise.resolve();
    ws.open();
    assert.equal(ws.sent.length, 1);
    assert.deepEqual(JSON.parse(ws.sent[0] as string), {
      deck: "start",
      v: 2,
      sample_rate: 16000,
      mode: "tap",
    });
    session.abort();
  }

  // 4. Aborting while mode Promise is unsettled closes cleanly and NEVER sends start even if mode resolves later.
  {
    let ws!: FakeWebSocket;
    let resolveMode!: (mode: "tap" | "hold") => void;
    const modePromise = new Promise<"tap" | "hold">((resolve) => { resolveMode = resolve; });
    const errors: VoiceDictationError[] = [];
    const abort = new AbortController();
    const transport = createDirectVoiceDictationTransport({
      requestPermit: async () => makeV2Permit(),
      createWebSocket: () => {
        ws = new FakeWebSocket();
        return ws;
      },
    });
    await transport.connect(
      { serverId: "srv-1", sampleRate: 16000, mode: modePromise, signal: abort.signal },
      { onReady: () => undefined, onPartial: () => undefined, onFinal: () => undefined, onFinished: () => undefined, onError: (e) => errors.push(e) },
    );
    ws.open();
    assert.equal(ws.sent.length, 0);
    abort.abort();
    assert.deepEqual(ws.closedCodes, [1000]);
    resolveMode("hold");
    await Promise.resolve();
    assert.equal(ws.sent.length, 0, "aborted stream must never send start");
    assert.deepEqual(errors, []);
  }

  // 5. v1 fallback NEVER sends mode and NEVER waits for an unsettled mode Promise.
  {
    let ws!: FakeWebSocket;
    const neverSettledMode = new Promise<"tap" | "hold">(() => undefined);
    const transport = createDirectVoiceDictationTransport({
      requestPermit: async (_serverId, payload) => {
        if (payload.v === 2) throw makeAxiosHttpError(503, { code: "voice_dictation_unavailable" });
        return makePermit({ permit: "v1-no-mode" });
      },
      createWebSocket: () => {
        ws = new FakeWebSocket();
        return ws;
      },
    });
    const session = await transport.connect(
      { serverId: "srv-1", sampleRate: 16000, mode: neverSettledMode, signal: new AbortController().signal },
      { onReady: () => undefined, onPartial: () => undefined, onFinal: () => undefined, onFinished: () => undefined, onError: () => undefined },
    );
    ws.open();
    assert.equal(ws.sent.length, 1);
    const startFrame = JSON.parse(ws.sent[0] as string) as Record<string, unknown>;
    assert.equal(startFrame.v, 1);
    assert.equal("mode" in startFrame, false, "v1 start frame must never include mode");
    session.abort();
  }
});
