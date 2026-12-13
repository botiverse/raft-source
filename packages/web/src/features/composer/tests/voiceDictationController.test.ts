import assert from "node:assert/strict";
import { vi } from "vitest";
import {
  DictationMicError,
  prewarmDictationMicPermission,
  resetDictationMicPermissionCache,
} from "@holtjs/live/dictation";
import "../../../../tests/helpers/domSetup";
import { __resetVoiceDictationSessionSeqForTest } from "../../../utils/voiceDictationTrace";
import type { VoiceDictationSessionSummary } from "../../../utils/voiceDictationTrace";
import {
  MAX_PRE_READY_CHUNKS,
  STOP_POST_ROLL_MS,
  SUBMIT_FLUSH_MAX_WAIT_MS,
  VoiceDictationController,
} from "../voiceDictationController";
import { VOICE_DICTATION_HOLD_THRESHOLD_MS } from "../voiceDictationGesture";
import { ComposerVoiceDictationRuntime } from "../voiceDictationRuntime";
import {
  createDictationSessionHandle,
  settleDictationSessionStartMode,
  teardownDictationSessionResources,
  VOICE_DICTATION_START_MODE_SETTLE_TIMEOUT_MS,
} from "../voiceDictationSessionHandle";
import type { VoiceDictationOutcomeReport } from "../voiceDictationOutcome";
import type {
  StartVoiceDictationMicOptions,
  VoiceDictationMicCapture,
  VoiceDictationStartParams,
  VoiceDictationTransport,
  VoiceDictationTransportCallbacks,
} from "../voiceDictationTransport";
import { textareaComposerField } from "../composerField";
import type { ComposerField } from "../composerField";
import { createLiveMarkdownEditor } from "../liveMarkdownEditor";

function createTestComposer(initial = "") {
  const textarea = document.createElement("textarea");
  textarea.value = initial;
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.setSelectionRange(initial.length, initial.length);
  let value = initial;
  return {
    textarea,
    bridge: {
      getInput: () => textareaComposerField(textarea),
      getValue: () => value,
      getSelection: () => ({ start: textarea.selectionStart, end: textarea.selectionEnd }),
      syncComposerValue: (nextValue: string) => {
        value = nextValue;
      },
    },
    getValue: () => value,
    setValue: (next: string) => {
      value = next;
      textarea.value = next;
    },
    cleanup: () => textarea.remove(),
  };
}

/** The live Markdown editor's field (the expanded composer), with the same bridge the composer gives dictation. */
function createLiveEditorComposer(initial = "") {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  let value = initial;
  const editor = createLiveMarkdownEditor({
    parent,
    value: initial,
    selection: { start: initial.length, end: initial.length },
    placeholder: "Message",
    maxLength: -1,
    contentAttributes: {},
    className: "",
    onChange: (next) => { value = next; },
    onKeyDown: () => undefined,
    onPaste: () => false,
    onCompositionStart: () => undefined,
    onCompositionEnd: () => undefined,
  });
  const field: ComposerField = editor.field;
  field.focus();
  return {
    bridge: {
      getInput: () => field,
      getValue: () => value,
      getSelection: () => field.getSelection(),
      syncComposerValue: (nextValue: string) => { value = nextValue; },
    },
    field,
    cleanup: () => { editor.destroy(); parent.remove(); },
  };
}

for (const [name, make] of [
  ["textarea", () => { const c = createTestComposer("Before. "); return { ...c, field: c.bridge.getInput() }; }],
  ["live Markdown editor", () => createLiveEditorComposer("Before. ")],
] as const) {
  test(`one dictation session with a pause between two utterances is one Undo in the ${name}`, async () => {
    const composer = make();
    let callbacks: VoiceDictationTransportCallbacks | null = null;
    const controller = new VoiceDictationController({
      transport: {
        connect: async (_params, cbs) => {
          callbacks = cbs;
          return { sendAudio: () => undefined, finish: async () => { cbs.onFinished(); }, abort: () => undefined };
        },
      },
      composer: composer.bridge,
      startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
    });

    await controller.start({ serverId: "srv-1", channelId: "ch-1" });
    callbacks!.onReady();
    callbacks!.onPartial("Hello");
    callbacks!.onFinal("Hello team.", 1);
    // A pause, then the second utterance.
    callbacks!.onPartial("Please");
    callbacks!.onFinal("Please review the report today.", 2);
    await controller.stop("button");
    assert.equal(composer.field.getValue(), "Before. Hello team. Please review the report today.");

    assert.equal(controller.undo(), true);
    assert.equal(composer.field.getValue(), "Before. ");
    assert.equal(composer.bridge.getValue(), "Before. ");
    assert.deepEqual(composer.field.getSelection(), { start: 8, end: 8 });
    assert.equal(controller.undo(), false, "nothing of the session is left to take back");

    controller.dispose();
    composer.cleanup();
  });
}

test("controller enters listening as soon as mic is live, buffers pre-ready PCM without drops, smooths RMS, and stops non-blockingly", async () => {
  const composer = createTestComposer("Prefix ");
  const summaries: VoiceDictationSessionSummary[] = [];
  let holdCount = 0;
  let micCallbacks: StartVoiceDictationMicOptions | null = null;
  let micFlushed = false;
  let capturedParams: VoiceDictationStartParams | null = null;
  let transportCallbacks: VoiceDictationTransportCallbacks | null = null;
  const sentAudioSizes: number[] = [];
  let finishCalled = false;

  const transport: VoiceDictationTransport = {
    connect: async (params, callbacks) => {
      capturedParams = params;
      transportCallbacks = callbacks;
      return {
        sendAudio: (buf) => sentAudioSizes.push(buf.byteLength),
        finish: async () => {
          finishCalled = true;
          callbacks.onFinal("done");
          callbacks.onFinished();
        },
        abort: () => undefined,
      };
    },
  };

  const controller = new VoiceDictationController({
    transport,
    composer: composer.bridge,
    stopPostRollMs: 0,
    minRecordingMs: 0,
    onSessionComplete: (summary) => summaries.push(summary),
    acquireReloadHold: () => {
      holdCount += 1;
      return () => { holdCount -= 1; };
    },
    startMic: async (opts): Promise<VoiceDictationMicCapture> => {
      micCallbacks = opts;
      opts.onChunk({ pcm16: new ArrayBuffer(3200), rms: 0.08, sampleCount: 1600 });
      return {
        flushAndStop: async () => {
          micFlushed = true;
          opts.onChunk({ pcm16: new ArrayBuffer(640), rms: 0.05, sampleCount: 320 });
        },
        stopImmediately: () => undefined,
      };
    },
  });

  await controller.start({ serverId: "srv-1", channelId: "ch-42", language: "zh" });
  // Zero-wait start: already listening before transport onReady fires.
  assert.equal(controller.getState().phase, "listening");
  assert.ok(controller.getState().audioLevel > 0.3, "speech RMS drives visible audioLevel immediately");
  assert.equal(holdCount, 1);
  assert.equal(capturedParams?.serverId, "srv-1");
  assert.equal(capturedParams?.channelId, "ch-42");
  assert.equal(capturedParams?.language, "zh");
  assert.equal(capturedParams?.sampleRate, 16000);
  assert.deepEqual(sentAudioSizes, [], "audio stays buffered before onReady");

  transportCallbacks!.onQuota?.({
    used: 28,
    limit: 30,
    remaining: 2,
    resetsAt: "2026-11-27T00:00:00Z",
  });
  transportCallbacks!.onReady();

  assert.equal(controller.getState().phase, "listening");
  assert.equal(controller.getState().quota?.remaining, 2);
  assert.deepEqual(sentAudioSizes, [3200], "pre-ready chunk flushed on onReady");

  micCallbacks!.onChunk({ pcm16: new ArrayBuffer(1600), rms: 0.14, sampleCount: 800 });
  assert.deepEqual(sentAudioSizes, [3200, 1600]);

  transportCallbacks!.onPartial("hello");
  assert.equal(composer.getValue(), "Prefix hello");
  assert.deepEqual(controller.getState().provisionalRange, { start: 7, end: 12 });

  transportCallbacks!.onFinal("hello world");
  assert.equal(composer.getValue(), "Prefix hello world");
  assert.equal(controller.getState().provisionalRange, null);

  const stopPromise = controller.stop("button");
  // Non-blocking stop: foreground enters finishing synchronously while awaiting background refinement.
  assert.equal(controller.getState().phase, "finishing");
  assert.equal(controller.getState().audioLevel, 0);

  await stopPromise;
  assert.equal(controller.getState().phase, "idle");
  assert.equal(micFlushed, true);
  assert.equal(finishCalled, true);
  assert.deepEqual(sentAudioSizes, [3200, 1600, 640], "mic tail flushed before transport.finish()");
  assert.equal(composer.getValue(), "Prefix hello world done");
  assert.equal(holdCount, 0);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]!.preReadyChunksQueued, 1);
  assert.equal(summaries[0]!.preReadyChunksSent, 1);
  assert.equal(summaries[0]!.stoppedBy, "button");

  // One Undo takes back the whole session: both utterances and the late "done".
  assert.equal(controller.undo(), true);
  assert.equal(composer.getValue(), "Prefix ");
  assert.equal(controller.undo(), false);

  composer.cleanup();
});

test("pre-ready queue holds up to 100 chunks (10 s) with zero drops and fails closed on overflow", async () => {
  const composer = createTestComposer("");
  const summaries: VoiceDictationSessionSummary[] = [];
  let micCallbacks: StartVoiceDictationMicOptions | null = null;
  let transportCallbacks: VoiceDictationTransportCallbacks | null = null;
  const sent: number[] = [];

  const controller = new VoiceDictationController({
    transport: {
      connect: async (_params, callbacks) => {
        transportCallbacks = callbacks;
        return {
          sendAudio: (buf) => sent.push(buf.byteLength),
          finish: async () => callbacks.onFinished(),
          abort: () => undefined,
        };
      },
    },
    composer: composer.bridge,
    stopPostRollMs: 0,
    minRecordingMs: 0,
    onSessionComplete: (summary) => summaries.push(summary),
    acquireReloadHold: () => () => undefined,
    startMic: async (opts) => {
      micCallbacks = opts;
      return {
        flushAndStop: async () => undefined,
        stopImmediately: () => undefined,
      };
    },
  });

  // Exact cap (100 chunks): all 100 are preserved in order and flushed on ready.
  await controller.start({ serverId: "srv-1" });
  for (let i = 0; i < MAX_PRE_READY_CHUNKS; i += 1) {
    micCallbacks!.onChunk({ pcm16: new ArrayBuffer(100 + i), rms: 0.05, sampleCount: 1600 });
  }
  assert.equal(controller.getState().phase, "listening");
  transportCallbacks!.onReady();
  assert.equal(sent.length, MAX_PRE_READY_CHUNKS);
  assert.equal(sent[0], 100, "first chunk preserved — never dropped from head");
  assert.equal(sent[MAX_PRE_READY_CHUNKS - 1], 100 + MAX_PRE_READY_CHUNKS - 1);
  await controller.stop("button");
  assert.equal(summaries[0]!.preReadyChunksQueued, MAX_PRE_READY_CHUNKS);
  assert.equal(summaries[0]!.preReadyChunksSent, MAX_PRE_READY_CHUNKS);

  // Overflow (> 100 chunks before ready): `@holtjs/live/dictation` keeps the buffer
  // strictly bounded at `MAX_PRE_READY_CHUNKS` by evicting oldest chunks instead of
  // tearing down the mic (preserving long offline/slow-connect recordings for HTTP fallback).
  sent.length = 0;
  await controller.start({ serverId: "srv-1" });
  for (let i = 0; i < MAX_PRE_READY_CHUNKS + 2; i += 1) {
    micCallbacks!.onChunk({ pcm16: new ArrayBuffer(100 + i), rms: 0.05, sampleCount: 1600 });
  }
  assert.equal(controller.getState().phase, "listening");
  transportCallbacks!.onReady();
  assert.equal(sent.length, MAX_PRE_READY_CHUNKS);
  assert.equal(sent[0], 102, "evicts oldest 2 chunks to stay strictly bounded");
  assert.equal(sent[MAX_PRE_READY_CHUNKS - 1], 100 + MAX_PRE_READY_CHUNKS + 1);
  await controller.stop("button");
  assert.equal(summaries[1]!.preReadyChunksQueued, MAX_PRE_READY_CHUNKS + 2);
  assert.equal(summaries[1]!.preReadyChunksSent, MAX_PRE_READY_CHUNKS);

  composer.cleanup();
});

test("stopping before transport onReady still flushes buffered audio and finishes in background, and surfaces connect errors", async () => {
  const composer = createTestComposer("");
  const summaries: VoiceDictationSessionSummary[] = [];
  const sent: number[] = [];
  let resolveConnect: ((session: {
    sendAudio: (buf: ArrayBuffer) => void;
    finish: () => Promise<void>;
    abort: () => void;
  }) => void) | null = null;
  let rejectConnect: ((err: unknown) => void) | null = null;
  let transportCallbacks: VoiceDictationTransportCallbacks | null = null;
  let finishCalled = false;

  const controller = new VoiceDictationController({
    transport: {
      connect: (_params, callbacks) => {
        transportCallbacks = callbacks;
        return new Promise((resolve, reject) => {
          resolveConnect = resolve;
          rejectConnect = reject;
        });
      },
    },
    composer: composer.bridge,
    stopPostRollMs: 0,
    minRecordingMs: 0,
    onSessionComplete: (summary) => summaries.push(summary),
    acquireReloadHold: () => () => undefined,
    startMic: async (opts) => {
      opts.onChunk({ pcm16: new ArrayBuffer(3200), rms: 0.06, sampleCount: 1600 });
      return {
        flushAndStop: async () => {
          opts.onChunk({ pcm16: new ArrayBuffer(1600), rms: 0.04, sampleCount: 800 });
        },
        stopImmediately: () => undefined,
      };
    },
  });

  // Case 1: user speaks quickly and clicks Stop before permit/WS returns ready.
  await controller.start({ serverId: "srv-1" });
  assert.equal(controller.getState().phase, "listening");

  const stopPromise = controller.stop("button");
  assert.equal(controller.getState().phase, "finishing", "button enters non-blocking finishing while waiting for transport/final");

  // Flush finishes while transport is still connecting.
  await Promise.resolve();
  assert.deepEqual(sent, []);

  // Connect resolves and signals ready -> all pre-ready chunks + mic tail flush, then finish runs.
  resolveConnect!({
    sendAudio: (buf) => sent.push(buf.byteLength),
    finish: async () => {
      finishCalled = true;
      transportCallbacks!.onFinal("Quick sentence", 1);
      transportCallbacks!.onRefined?.({ scope: "session", text: "Quick sentence.", raw: "Quick sentence" });
      transportCallbacks!.onFinished();
    },
    abort: () => undefined,
  });
  await Promise.resolve();
  transportCallbacks!.onReady();
  await stopPromise;

  assert.deepEqual(sent, [3200, 1600]);
  assert.equal(finishCalled, true);
  assert.equal(composer.getValue(), "Quick sentence.");
  assert.equal(summaries[0]!.preReadyChunksQueued, 2);
  assert.equal(summaries[0]!.preReadyChunksSent, 2);

  // Case 2: connect fails after user spoke & clicked Stop -> surface error banner cleanly.
  composer.setValue("");
  await controller.start({ serverId: "srv-1" });
  const stopPromise2 = controller.stop("button");
  assert.equal(controller.getState().phase, "finishing");
  rejectConnect!({ code: "unavailable" });
  await stopPromise2;

  assert.equal(controller.getState().phase, "error");
  assert.deepEqual(controller.getState().error, { code: "unavailable" });
  assert.equal(composer.getValue(), "");
  assert.equal(summaries[1]!.stoppedBy, "error");
  assert.equal(summaries[1]!.errorCode, "unavailable");

  composer.cleanup();
});

test("non-blocking stop applies silent session refine if untouched, drops refine on manual edit, submit, or new dictation", async () => {
  const composer = createTestComposer("Notes: ");
  let capturedParams: VoiceDictationStartParams | null = null;
  let callbacksRef: VoiceDictationTransportCallbacks | null = null;
  let resolveFinish: (() => void) | null = null;
  let abortCount = 0;

  const controller = new VoiceDictationController({
    transport: {
      connect: async (params, callbacks) => {
        capturedParams = params;
        callbacksRef = callbacks;
        return {
          sendAudio: () => undefined,
          finish: () => new Promise<void>((resolve) => {
            resolveFinish = resolve;
          }),
          abort: () => { abortCount += 1; },
        };
      },
    },
    composer: composer.bridge,
    onSessionComplete: () => undefined,
    acquireReloadHold: () => () => undefined,
    startMic: async () => ({
      flushAndStop: async () => undefined,
      stopImmediately: () => undefined,
    }),
  });

  // Run 1: untouched -> silent refine applies in background, one Cmd+Z takes back the whole session.
  await controller.start({ serverId: "srv-1", channelId: "ch-1" });
  assert.equal(capturedParams?.refine, "both");
  callbacksRef!.onReady();
  callbacksRef!.onFinal("呃三点开会", 1);
  callbacksRef!.onRefined?.({ scope: "utterance", id: 1, text: "三点开会。", raw: "呃三点开会" });
  callbacksRef!.onFinal("不对改四点", 2);
  assert.equal(composer.getValue(), "Notes: 三点开会。不对改四点");

  const stopPromise = controller.stop("button");
  assert.equal(controller.getState().phase, "finishing", "non-blocking finishing phase while awaiting session refine");
  await Promise.resolve();

  callbacksRef!.onRefined?.({ scope: "utterance", id: 2, text: "不对，改四点。", raw: "不对改四点" });
  assert.equal(composer.getValue(), "Notes: 三点开会。不对，改四点。");
  callbacksRef!.onRefined?.({ scope: "session", text: "四点开会。", raw: "呃三点开会不对改四点" });
  assert.equal(composer.getValue(), "Notes: 四点开会。");
  assert.equal(composer.textarea.selectionEnd, "Notes: 四点开会。".length);
  assert.equal(controller.getState().phase, "idle", "session refine exits finishing immediately");

  callbacksRef!.onFinished();
  resolveFinish?.();
  await stopPromise;

  assert.equal(controller.undo(), true);
  assert.equal(composer.getValue(), "Notes: ");
  assert.equal(controller.undo(), false);

  // Run 2a: user appends text after the dictated range post-stop -> late final inserts
  // ahead of the appended text with caret shifted, while session refine stays dropped.
  await controller.start({ serverId: "srv-1", channelId: "ch-1" });
  callbacksRef!.onReady();
  callbacksRef!.onFinal("呃原稿", 1);
  const stopPromise2 = controller.stop("button");
  await Promise.resolve();

  composer.setValue("Notes: 呃原稿（手补）");
  composer.textarea.setSelectionRange("Notes: 呃原稿（手补）".length, "Notes: 呃原稿（手补）".length);
  composer.textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  callbacksRef!.onFinal("迟到的句子", 2);
  callbacksRef!.onRefined?.({ scope: "session", text: "精修稿。", raw: "呃原稿迟到的句子" });
  assert.equal(composer.getValue(), "Notes: 呃原稿迟到的句子（手补）");
  assert.equal(composer.textarea.selectionStart, "Notes: 呃原稿迟到的句子（手补）".length);
  assert.equal(composer.textarea.selectionEnd, "Notes: 呃原稿迟到的句子（手补）".length);

  callbacksRef!.onFinished();
  resolveFinish?.();
  await stopPromise2;

  // Run 2b: user edits inside the dictated range post-stop -> both late final and refine are dropped.
  composer.setValue("Notes: ");
  await controller.start({ serverId: "srv-1", channelId: "ch-1" });
  callbacksRef!.onReady();
  callbacksRef!.onFinal("呃原稿", 1);
  const stopPromise2b = controller.stop("button");
  await Promise.resolve();

  composer.setValue("Notes: 呃改稿");
  composer.textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  callbacksRef!.onFinal("迟到的句子", 2);
  callbacksRef!.onRefined?.({ scope: "session", text: "精修稿。", raw: "呃原稿" });
  assert.equal(composer.getValue(), "Notes: 呃改稿");

  callbacksRef!.onFinished();
  resolveFinish?.();
  await stopPromise2b;

  // Run 2c: user clicks caret inside dictated span post-stop without editing -> late final still applies,
  // caret stays at the clicked offset, and session refine is dropped.
  composer.setValue("");
  await controller.start({ serverId: "srv-1", channelId: "ch-1" });
  callbacksRef!.onReady();
  callbacksRef!.onPartial("Hello team, testing composer.");
  const stopPromise2c = controller.stop("button");
  await Promise.resolve();

  composer.textarea.setSelectionRange(10, 10);
  callbacksRef!.onFinal("Hello team, testing composer. Please ship it.", 1);
  callbacksRef!.onRefined?.({ scope: "session", text: "Hello team, refined.", raw: "Hello team, testing composer. Please ship it." });
  assert.equal(composer.getValue(), "Hello team, testing composer. Please ship it.");
  assert.equal(composer.textarea.selectionStart, 10);
  assert.equal(composer.textarea.selectionEnd, 10);

  callbacksRef!.onFinished();
  resolveFinish?.();
  await stopPromise2c;

  // Run 3: user submits (discardBackgroundFinish) right after stop -> old refine never touches cleared box.
  composer.setValue("");
  await controller.start({ serverId: "srv-1", channelId: "ch-1" });
  callbacksRef!.onReady();
  callbacksRef!.onFinal("立刻发送", 1);
  const stopPromise3 = controller.stop("button");
  const staleCallbacks = callbacksRef!;
  await Promise.resolve();

  composer.setValue("");
  controller.discardBackgroundFinish();
  await stopPromise3;
  staleCallbacks.onRefined?.({ scope: "session", text: "立刻发送。", raw: "立刻发送" });
  assert.equal(composer.getValue(), "", "late refine after submit must never write into empty composer");
  assert.ok(abortCount >= 1);

  // Run 4: user immediately clicks Mic again -> previous background finish is aborted cleanly.
  await controller.start({ serverId: "srv-1", channelId: "ch-1" });
  callbacksRef!.onReady();
  callbacksRef!.onFinal("第一段", 1);
  const stopPromise4 = controller.stop("button");
  const prevCallbacks = callbacksRef!;
  await Promise.resolve();

  await controller.start({ serverId: "srv-1", channelId: "ch-1" });
  await stopPromise4;
  prevCallbacks.onRefined?.({ scope: "session", text: "覆盖旧稿。", raw: "第一段" });
  assert.equal(composer.getValue(), "第一段", "stale refine from previous session must be ignored");

  controller.dispose();
  composer.cleanup();
});

test("controller records pause/timing telemetry accurately across utterances without any transcript text", async () => {
  const composer = createTestComposer("");
  const summaries: VoiceDictationSessionSummary[] = [];
  let clock = 10_000;
  let callbacksRef: VoiceDictationTransportCallbacks | null = null;

  const controller = new VoiceDictationController({
    transport: {
      connect: async (_params, callbacks) => {
        callbacksRef = callbacks;
        return {
          sendAudio: () => undefined,
          finish: async () => {
            clock += 900;
            callbacks.onFinished();
          },
          abort: () => undefined,
        };
      },
    },
    composer: composer.bridge,
    now: () => clock,
    onSessionComplete: (summary) => summaries.push(summary),
    acquireReloadHold: () => () => undefined,
    startMic: async () => {
      clock += 120;
      return {
        flushAndStop: async () => {
          clock += 50;
        },
        stopImmediately: () => undefined,
      };
    },
  });

  __resetVoiceDictationSessionSeqForTest();
  await controller.start({ serverId: "srv-1", mode: "tap" });
  clock += 480;
  callbacksRef!.onReady(); // connectMs = 600

  clock += 500;
  callbacksRef!.onPartial("Please move"); // t = 11_100
  clock += 800;
  callbacksRef!.onPartial("Please move the release to"); // t = 11_900 -> midsentence gap 800
  clock += 1_200;
  callbacksRef!.onFinal("Please move the release to.", 1); // t = 13_100

  clock += 2_600;
  callbacksRef!.onPartial("next Thursday"); // t = 15_700 -> gap between finals = 2_600
  clock += 400;
  callbacksRef!.onPartial("next Thursday morning"); // t = 16_100 -> midsentence gap 400 (max stays 800)
  clock += 600;
  callbacksRef!.onFinal("Next Thursday morning.", 2); // t = 16_700

  clock += 3_300; // user waits 3.3 s after final before stopping (t = 20_000)
  await controller.stop("button");

  assert.equal(summaries.length, 1);
  assert.deepEqual(summaries[0], {
    mode: "tap",
    stoppedBy: "button",
    durationMs: 10_000,
    utterances: 2,
    finalsCount: 2,
    stopAfterFinalMs: 3_300,
    stopAfterLastPartialMs: 3_300,
    maxMidSentenceGapMs: 800,
    maxGapBetweenFinalsMs: 2_600,
    preReadyChunksQueued: 0,
    preReadyChunksSent: 0,
    sessionSeq: 1,
    enginePreloaded: true,
    engineLoadMs: 0,
    micWarmed: null,
    micStartMs: 120,
    connectMode: "serial",
    micFailedAfterConnect: false,
    permitMs: null,
    wsOpenMs: null,
    readyWaitMs: null,
    connectMs: 600,
    firstPartialMs: 1_100,
    finishingMs: 950,
    streamUrlSource: null,
    usedFallback: false,
    audioCodec: "pcm16",
    wireAudioBytes: 0,
    transport: "ws",
    fallbackReason: null,
    fallbackAttempt: null,
    fallbackResult: null,
    releaseToTextMs: null,
    bufferedMs: null,
    errorCode: null,
    micFailureStep: null,
    rawErrorName: null,
  });

  composer.cleanup();
});

test("cancel discards uncommitted partial text, aborts transport, and releases reload hold", async () => {
  const composer = createTestComposer("Keep me");
  const summaries: VoiceDictationSessionSummary[] = [];
  let aborted = false;
  let holdCount = 0;
  let callbacksRef: VoiceDictationTransportCallbacks | null = null;

  const controller = new VoiceDictationController({
    transport: {
      connect: async (_params, callbacks) => {
        callbacksRef = callbacks;
        return {
          sendAudio: () => undefined,
          finish: async () => undefined,
          abort: () => { aborted = true; },
        };
      },
    },
    composer: composer.bridge,
    stopPostRollMs: 0,
    minRecordingMs: 0,
    onSessionComplete: (summary) => summaries.push(summary),
    acquireReloadHold: () => {
      holdCount += 1;
      return () => { holdCount -= 1; };
    },
    startMic: async () => ({
      flushAndStop: async () => undefined,
      stopImmediately: () => undefined,
    }),
  });

  await controller.start({ serverId: "srv-1", channelId: "ch-1" });
  callbacksRef!.onReady();
  callbacksRef!.onPartial(" temporary");
  assert.equal(composer.getValue(), "Keep me temporary");

  controller.cancel();
  assert.equal(aborted, true);
  assert.equal(holdCount, 0);
  assert.equal(composer.getValue(), "Keep me");
  assert.equal(controller.getState().phase, "idle");
  assert.equal(summaries[0]!.stoppedBy, "esc");

  composer.cleanup();
});

test("mic error surfaces immediately without calling transport.connect or leaking reload hold", async () => {
  const composer = createTestComposer("");
  const summaries: VoiceDictationSessionSummary[] = [];
  let transportCalled = false;
  let holdCount = 0;

  const { DictationMicError } = await import("@holtjs/live/dictation");
  const controller = new VoiceDictationController({
    transport: {
      connect: async () => {
        transportCalled = true;
        throw new Error("should not be called");
      },
    },
    composer: composer.bridge,
    stopPostRollMs: 0,
    minRecordingMs: 0,
    onSessionComplete: (summary) => summaries.push(summary),
    acquireReloadHold: () => {
      holdCount += 1;
      return () => { holdCount -= 1; };
    },
    startMic: async () => {
      throw new DictationMicError("mic_permission");
    },
  });

  await controller.start({ serverId: "srv-1" });
  assert.equal(transportCalled, false);
  assert.equal(holdCount, 0);
  assert.equal(controller.getState().phase, "error");
  assert.deepEqual(controller.getState().error, { code: "mic_permission" });
  assert.equal(summaries[0]!.stoppedBy, "error");
  assert.equal(summaries[0]!.errorCode, "mic_permission");

  composer.cleanup();
});

test("a mic refusal while the microphone permission reads granted is `failed`, not the settings copy's `mic_permission` (#proj-workspace:#492)", async () => {
  const composer = createTestComposer("");
  const { DictationMicError } = await import("@holtjs/live/dictation");
  // Raft Desktop refusing the main page's request while the person is in an object window: Electron's NotAllowedError,
  // while the permission check (macOS TCC granted) answers granted.
  const refused = new DOMException("Permission denied", "NotAllowedError");
  vi.stubGlobal("navigator", { ...navigator, permissions: { query: async () => ({ state: "granted" }) } });
  try {
    const controller = new VoiceDictationController({
      transport: { connect: async () => { throw new Error("should not be called"); } },
      composer: composer.bridge,
      stopPostRollMs: 0,
      minRecordingMs: 0,
      startMic: async () => {
        throw new DictationMicError("mic_permission", undefined, { cause: refused });
      },
    });
    await controller.start({ serverId: "srv-1" });
    assert.deepEqual(controller.getState().error, { code: "failed" });
  } finally {
    vi.unstubAllGlobals();
    composer.cleanup();
  }
});

test("flushes pre-ready buffered PCM even when transport invokes onReady synchronously inside connect()", async () => {
  const composer = createTestComposer("");
  const sentAudioSizes: number[] = [];

  const controller = new VoiceDictationController({
    transport: {
      connect: async (_params, callbacks) => {
        callbacks.onReady();
        return {
          sendAudio: (buf) => sentAudioSizes.push(buf.byteLength),
          finish: async () => undefined,
          abort: () => undefined,
        };
      },
    },
    composer: composer.bridge,
    onSessionComplete: () => undefined,
    acquireReloadHold: () => () => undefined,
    startMic: async (opts) => {
      opts.onChunk({ pcm16: new ArrayBuffer(3200), rms: 0.1, sampleCount: 1600 });
      return {
        flushAndStop: async () => undefined,
        stopImmediately: () => undefined,
      };
    },
  });

  await controller.start({ serverId: "srv-1" });
  await Promise.resolve();
  assert.equal(controller.getState().phase, "listening");
  assert.deepEqual(sentAudioSizes, [3200]);

  controller.dispose();
  composer.cleanup();
});

test("server-initiated finished while recording logs stoppedBy: server instead of button", async () => {
  const composer = createTestComposer("");
  const summaries: VoiceDictationSessionSummary[] = [];
  let callbacksRef: VoiceDictationTransportCallbacks | null = null;

  const controller = new VoiceDictationController({
    transport: {
      connect: async (_params, callbacks) => {
        callbacksRef = callbacks;
        return {
          sendAudio: () => undefined,
          finish: async () => undefined,
          abort: () => undefined,
        };
      },
    },
    composer: composer.bridge,
    stopPostRollMs: 0,
    minRecordingMs: 0,
    onSessionComplete: (summary) => summaries.push(summary),
    acquireReloadHold: () => () => undefined,
    startMic: async () => ({
      flushAndStop: async () => undefined,
      stopImmediately: () => undefined,
    }),
  });

  await controller.start({ serverId: "srv-1", mode: "tap" });
  callbacksRef!.onReady();
  callbacksRef!.onFinal("Server ended this stream.", 1);
  callbacksRef!.onFinished();

  assert.equal(controller.getState().phase, "idle");
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]!.stoppedBy, "server");
  assert.equal(summaries[0]!.utterances, 1);

  composer.cleanup();
});

test("deferred late final flushes after finished on selection collapse or blur, and discards when selection is edited", async () => {
  const createManualFinishController = (composer: ReturnType<typeof createTestComposer>) => {
    let callbacksRef: VoiceDictationTransportCallbacks | null = null;
    let resolveFinish: (() => void) | null = null;
    const controller = new VoiceDictationController({
      transport: {
        connect: async (_params, callbacks) => {
          callbacksRef = callbacks;
          return {
            sendAudio: () => undefined,
            finish: async () => {
              await new Promise<void>((resolve) => { resolveFinish = resolve; });
            },
            abort: () => { resolveFinish?.(); resolveFinish = null; },
          };
        },
      },
      composer: composer.bridge,
      onSessionComplete: () => undefined,
      acquireReloadHold: () => () => undefined,
      startMic: async () => ({
        flushAndStop: async () => undefined,
        stopImmediately: () => undefined,
      }),
    });
    return {
      controller,
      callbacks: () => callbacksRef!,
      finishTransport: () => {
        callbacksRef!.onFinished();
        resolveFinish?.();
        resolveFinish = null;
      },
    };
  };

  // Case A: select tail -> late final deferred (newer overwrites) -> finished -> collapse via click/ArrowLeft -> text writes, caret stays at collapse pos.
  const c1 = createTestComposer("");
  const h1 = createManualFinishController(c1);
  await h1.controller.start({ serverId: "srv-1", mode: "tap" });
  h1.callbacks().onReady();
  h1.callbacks().onPartial("Please ship");
  assert.equal(c1.textarea.value, "Please ship");

  const stop1 = h1.controller.stop("button");
  c1.textarea.setSelectionRange(7, 11); // selects "ship"
  h1.callbacks().onFinal("Please ship it", 1);
  h1.callbacks().onFinal("Please ship it on Friday.", 2);
  h1.callbacks().onRefined({ scope: "session", text: "Please ship it on Friday!", raw: "Please ship it on Friday." });
  h1.finishTransport();
  await stop1;

  // Still holding selection after finished: text unchanged, selection intact.
  assert.equal(c1.textarea.value, "Please ship");
  assert.equal(c1.textarea.selectionStart, 7);
  assert.equal(c1.textarea.selectionEnd, 11);
  assert.equal(h1.controller.hasPendingWork(), true);

  // Collapse selection to offset 7 (click / ArrowLeft) -> deferred final writes and caret stays at 7.
  c1.textarea.setSelectionRange(7, 7);
  document.dispatchEvent(new window.Event("selectionchange"));
  assert.equal(c1.textarea.value, "Please ship it on Friday.");
  assert.equal(c1.getValue(), "Please ship it on Friday.");
  assert.equal(c1.textarea.selectionStart, 7);
  assert.equal(c1.textarea.selectionEnd, 7);
  assert.equal(h1.controller.hasPendingWork(), false);
  h1.controller.dispose();
  c1.cleanup();

  // Case B: blur after finished while selection still overlaps -> flushes deferred final.
  const c2 = createTestComposer("");
  const h2 = createManualFinishController(c2);
  await h2.controller.start({ serverId: "srv-1", mode: "tap" });
  h2.callbacks().onReady();
  h2.callbacks().onPartial("Hello composer.");
  const stop2 = h2.controller.stop("button");
  c2.textarea.setSelectionRange(11, 15); // selects "ser."
  h2.callbacks().onFinal("Hello composer. Please ship it on.", 1);
  h2.finishTransport();
  await stop2;
  assert.equal(c2.textarea.value, "Hello composer.");

  c2.textarea.blur();
  c2.textarea.dispatchEvent(new window.Event("blur"));
  assert.equal(c2.textarea.value, "Hello composer. Please ship it on.");
  assert.equal(c2.getValue(), "Hello composer. Please ship it on.");
  assert.equal(h2.controller.hasPendingWork(), false);
  h2.controller.dispose();
  c2.cleanup();

  // Case C: user deletes/replaces selected text -> deferred final discarded and never re-applied on collapse or blur.
  const c3 = createTestComposer("");
  const h3 = createManualFinishController(c3);
  await h3.controller.start({ serverId: "srv-1", mode: "tap" });
  h3.callbacks().onReady();
  h3.callbacks().onPartial("Please ship");
  const stop3 = h3.controller.stop("button");
  c3.textarea.setSelectionRange(7, 11);
  h3.callbacks().onFinal("Please ship it on Friday.", 1);
  h3.finishTransport();
  await stop3;

  c3.setValue("Please ");
  c3.textarea.setSelectionRange(7, 7);
  c3.textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  c3.textarea.dispatchEvent(new window.Event("blur"));
  assert.equal(c3.textarea.value, "Please ");
  assert.equal(h3.controller.hasPendingWork(), false);
  h3.controller.dispose();
  c3.cleanup();
});

test("instant WYSIWYG submit both while refining and while mic is active (#wg-live:#32)", async () => {
  const createHarness = (
    composer: ReturnType<typeof createTestComposer>,
    options: { stopPostRollMs?: number } = {},
  ) => {
    let callbacksRef: VoiceDictationTransportCallbacks | null = null;
    let resolveFinish: (() => void) | null = null;
    let finishCount = 0;
    let abortCount = 0;
    let flushAndStopCount = 0;
    let stopImmediatelyCount = 0;
    let activeReloadHolds = 0;
    const outcomes: VoiceDictationOutcomeReport[] = [];
    const controller = new VoiceDictationController({
      transport: {
        connect: async (_params, callbacks) => {
          callbacksRef = callbacks;
          return {
            sendAudio: () => undefined,
            finish: async () => {
              finishCount += 1;
              await new Promise<void>((resolve) => { resolveFinish = resolve; });
            },
            abort: () => {
              abortCount += 1;
              resolveFinish?.();
              resolveFinish = null;
            },
          };
        },
      },
      composer: composer.bridge,
      stopPostRollMs: options.stopPostRollMs ?? 300,
      onSessionComplete: () => undefined,
      onOutcomeReport: (report) => outcomes.push(report),
      acquireReloadHold: () => {
        activeReloadHolds += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          activeReloadHolds -= 1;
        };
      },
      startMic: async () => ({
        flushAndStop: async () => { flushAndStopCount += 1; },
        stopImmediately: () => { stopImmediatelyCount += 1; },
      }),
    });
    return {
      controller,
      callbacks: () => callbacksRef!,
      outcomes,
      getFinishCount: () => finishCount,
      getAbortCount: () => abortCount,
      getFlushAndStopCount: () => flushAndStopCount,
      getStopImmediatelyCount: () => stopImmediatelyCount,
      getActiveReloadHolds: () => activeReloadHolds,
    };
  };

  // Case A: post-stop with composing underline + in-flight background refine -> submit discards background immediately (WYSIWYG),
  // aborts post-roll/mic/transport, clears provisionalRange, releases reload hold, marks sentBeforeRefineDone, and drops late refine.
  const c1 = createTestComposer("");
  const h1 = createHarness(c1);
  await h1.controller.start({ serverId: "srv-1", mode: "tap" });
  h1.callbacks().onSessionMeta?.({ sessionId: "jti_bg_submit" });
  h1.callbacks().onReady();
  h1.callbacks().onSnapshot?.({ text: "Please ship", stableLen: 0 });
  assert.deepEqual(h1.controller.getState().provisionalRange, { start: 0, end: 11 });

  const stop1 = h1.controller.stop("button");
  assert.equal(h1.controller.getState().phase, "finishing");
  assert.deepEqual(h1.controller.getState().provisionalRange, { start: 0, end: 11 }, "underline stays visible while refining");

  h1.controller.discardBackgroundFinish("submitted");
  h1.controller.reportComposerSubmitted(c1.getValue());
  await stop1;

  assert.equal(h1.controller.getState().phase, "idle", "submit exits finishing immediately");
  assert.equal(h1.controller.getState().provisionalRange, null, "submit clears composing underline");
  assert.equal(h1.getActiveReloadHolds(), 0, "reload hold released on post-stop submit");
  assert.equal(c1.getValue(), "Please ship");
  assert.ok(h1.getStopImmediatelyCount() >= 1, "post-roll mic stopped immediately on submit");
  assert.equal(h1.outcomes[0]?.clientMetrics.abandoned, false);
  assert.equal(h1.outcomes[0]?.clientMetrics.sentBeforeRefineDone, true);

  // Late refine after submit must be ignored completely.
  c1.setValue("");
  h1.callbacks().onSnapshot?.({ text: "Please ship it on Friday.", stableLen: 25, refined: true });
  assert.equal(c1.getValue(), "");
  c1.cleanup();

  // Case B: Send while mic is still actively listening -> dispose("submit") stops mic and aborts transport synchronously
  // (no 1s wait/spinner, no finish drain), keeps visible text, preserves quota, releases reload hold, and drops late frames.
  const c2 = createTestComposer("");
  const h2 = createHarness(c2, { stopPostRollMs: 300 });
  await h2.controller.start({ serverId: "srv-1", mode: "tap" });
  h2.callbacks().onSessionMeta?.({ sessionId: "jti_active_submit_instant" });
  h2.callbacks().onQuota?.({ used: 60, limit: 7200, remaining: 7140, resetsAt: "2026-11-30T00:00:00.000Z", unit: "seconds" });
  h2.callbacks().onReady();
  h2.callbacks().onSnapshot?.({ text: "你可以拿一下我的日", stableLen: 0 });
  assert.deepEqual(h2.controller.getState().provisionalRange, { start: 0, end: 9 });
  assert.equal(h2.getActiveReloadHolds(), 1);

  h2.controller.dispose("submit");
  h2.controller.reportComposerSubmitted(c2.getValue());
  assert.equal(h2.controller.getState().phase, "idle");
  assert.equal(h2.controller.getState().provisionalRange, null, "submit clears composing underline");
  assert.equal(h2.controller.getState().quota?.remaining, 7140, "submit preserves known quota state");
  assert.equal(h2.getActiveReloadHolds(), 0, "reload hold released on active-mic submit");
  assert.equal(h2.getStopImmediatelyCount(), 1, "active mic stopped immediately without post-roll");
  assert.equal(h2.getFlushAndStopCount(), 0);
  assert.equal(h2.getFinishCount(), 0, "must not send stop/finish and wait for refine");
  assert.equal(h2.getAbortCount(), 1, "transport aborted immediately on submit");
  assert.equal(c2.getValue(), "你可以拿一下我的日", "visible text stays intact for immediate send");
  assert.equal(h2.outcomes[0]?.clientMetrics.abandoned, false);
  assert.equal(h2.outcomes[0]?.clientMetrics.sentBeforeRefineDone, true);

  // Late snapshot arriving after instant submit must be ignored.
  c2.setValue("");
  h2.callbacks().onSnapshot?.({ text: "你可以拿一下我的日志。", stableLen: 10, refined: true });
  assert.equal(c2.getValue(), "");
  c2.cleanup();

  // Case C: Send while mic acquisition is still pending ("starting") -> dispose("submit") stops late mic cleanly and releases reload hold.
  const c3 = createTestComposer("draft");
  let resolveMic: ((mic: VoiceDictationMicCapture) => void) | null = null;
  let lateMicStopped = 0;
  let holds3 = 0;
  const controller3 = new VoiceDictationController({
    transport: {
      connect: async () => ({
        sendAudio: () => undefined,
        finish: async () => undefined,
        abort: () => undefined,
      }),
    },
    composer: c3.bridge,
    onSessionComplete: () => undefined,
    onOutcomeReport: () => undefined,
    acquireReloadHold: () => {
      holds3 += 1;
      return () => { holds3 -= 1; };
    },
    startMic: () => new Promise<VoiceDictationMicCapture>((resolve) => { resolveMic = resolve; }),
  });
  const startPromise = controller3.start({ serverId: "srv-1", mode: "tap" });
  assert.equal(controller3.getState().phase, "starting");
  assert.equal(holds3, 1);
  controller3.dispose("submit");
  assert.equal(controller3.getState().phase, "idle");
  assert.equal(holds3, 0, "reload hold released on starting-phase submit");
  resolveMic?.({
    flushAndStop: async () => undefined,
    stopImmediately: () => { lateMicStopped += 1; },
  });
  await startPromise;
  assert.equal(lateMicStopped, 1, "late-resolving mic is torn down immediately without leaking");
  assert.equal(c3.getValue(), "draft");
  c3.cleanup();
});

test("Option A deferStartMode settles via setSessionMode, defaults to 'tap' on stop() without hanging, and aborts cleanly on cancel()", async () => {
  const composer = createTestComposer("");
  const capturedModes: Array<VoiceDictationStartParams["mode"]> = [];
  const abortedSignals: boolean[] = [];

  const controller = new VoiceDictationController({
    transport: {
      connect: async (params, cbs) => {
        capturedModes.push(params.mode);
        params.signal.addEventListener("abort", () => { abortedSignals.push(true); }, { once: true });
        return {
          sendAudio: () => undefined,
          finish: async () => { cbs.onFinished(); },
          abort: () => undefined,
        };
      },
    },
    composer: composer.bridge,
    stopPostRollMs: 0,
    onSessionComplete: () => undefined,
    acquireReloadHold: () => () => undefined,
    startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
  });

  // 1. deferStartMode -> setSessionMode("hold") resolves mode Promise to "hold".
  await controller.start({ serverId: "srv-1", deferStartMode: true });
  assert.ok(capturedModes[0] instanceof Promise, "deferStartMode passes unsettled Promise to transport");
  controller.setSessionMode("hold");
  assert.equal(await capturedModes[0], "hold");
  controller.dispose("reset");

  // 2. deferStartMode -> stop() while still unsettled settles mode to "tap" (never hangs).
  await controller.start({ serverId: "srv-1", deferStartMode: true });
  assert.ok(capturedModes[1] instanceof Promise);
  const stopping = controller.stop("button");
  assert.equal(await capturedModes[1], "tap");
  controller.discardBackgroundFinish();
  await stopping;

  // 3. deferStartMode -> cancel() aborts transport signal cleanly without settling to tap/hold.
  await controller.start({ serverId: "srv-1", deferStartMode: true });
  let resolvedAfterCancel = false;
  void Promise.resolve(capturedModes[2]).then(() => { resolvedAfterCancel = true; });
  controller.cancel();
  await Promise.resolve();
  assert.equal(abortedSignals.length, 3);
  assert.equal(resolvedAfterCancel, false);

  composer.cleanup();
});

test("STOP_POST_ROLL_MS captures trailing mic chunks on button stop/release before flushAndStop, aborts immediately on restart/dispose, and is skipped on blur", async () => {
  vi.useFakeTimers();
  try {
    const composer = createTestComposer("");
    let onChunkRef: StartVoiceDictationMicOptions["onChunk"] | null = null;
    let callbacksRef: VoiceDictationTransportCallbacks | null = null;
    let flushCount = 0;
    let stopImmediatelyCount = 0;
    let finishCount = 0;
    const sentSizes: number[] = [];

    const controller = new VoiceDictationController({
      transport: {
        connect: async (_params, callbacks) => {
          callbacksRef = callbacks;
          return {
            sendAudio: (buf) => sentSizes.push(buf.byteLength),
            finish: async () => {
              finishCount += 1;
              callbacks.onFinished();
            },
            abort: () => undefined,
          };
        },
      },
      composer: composer.bridge,
      minRecordingMs: 0,
      onSessionComplete: () => undefined,
      acquireReloadHold: () => () => undefined,
      startMic: async (opts) => {
        onChunkRef = opts.onChunk;
        return {
          flushAndStop: async () => {
            flushCount += 1;
            opts.onChunk({ pcm16: new ArrayBuffer(640), rms: 0.02, sampleCount: 320 });
          },
          stopImmediately: () => { stopImmediatelyCount += 1; },
        };
      },
    });

    // 1. Normal button stop: enters non-blocking finishing immediately, keeps capturing for STOP_POST_ROLL_MS (300 ms), then flushes & sends stop.
    await controller.start({ serverId: "srv-1" });
    callbacksRef!.onReady();
    onChunkRef!({ pcm16: new ArrayBuffer(3200), rms: 0.1, sampleCount: 1600 });

    const stop1 = controller.stop("button");
    assert.equal(controller.getState().phase, "finishing");
    assert.equal(controller.getState().audioLevel, 0);
    assert.equal(flushCount, 0);
    assert.equal(finishCount, 0);

    // Trailing audio chunk arriving at 150 ms is still forwarded while audioLevel remains 0.
    await vi.advanceTimersByTimeAsync(150);
    onChunkRef!({ pcm16: new ArrayBuffer(1600), rms: 0.12, sampleCount: 800 });
    assert.equal(controller.getState().audioLevel, 0);
    assert.deepEqual(sentSizes, [3200, 1600]);
    assert.equal(flushCount, 0);
    assert.equal(finishCount, 0);

    // At 300 ms post-roll completes -> flushAndStop + transport.finish() run.
    await vi.advanceTimersByTimeAsync(STOP_POST_ROLL_MS - 150);
    await stop1;
    assert.equal(flushCount, 1);
    assert.equal(finishCount, 1);
    assert.deepEqual(sentSizes, [3200, 1600, 640]);

    // 2. Starting a new dictation mid post-roll aborts the post-roll timer and stops the previous mic immediately with zero leak.
    await controller.start({ serverId: "srv-1" });
    callbacksRef!.onReady();
    const stop2 = controller.stop("button");
    await vi.advanceTimersByTimeAsync(100);
    assert.equal(flushCount, 1);
    assert.equal(stopImmediatelyCount, 0);

    await controller.start({ serverId: "srv-1" });
    await stop2;
    assert.equal(stopImmediatelyCount, 1, "previous mic must stop immediately on restart during post-roll");
    await vi.advanceTimersByTimeAsync(STOP_POST_ROLL_MS + 100);
    assert.equal(flushCount, 1, "aborted post-roll must never fire flushAndStop late");

    // 3. Blur stop skips post-roll immediately for instant privacy teardown.
    callbacksRef!.onReady();
    const stop3 = controller.stop("blur");
    await stop3;
    assert.equal(flushCount, 2, "blur stop must flush mic immediately without waiting for post-roll");
    assert.equal(finishCount, 2);

    // 4. Dispose mid post-roll stops mic immediately and clears timer cleanly.
    await controller.start({ serverId: "srv-1" });
    callbacksRef!.onReady();
    const stop4 = controller.stop("button");
    await vi.advanceTimersByTimeAsync(50);
    controller.dispose("reset");
    await stop4;
    assert.equal(stopImmediatelyCount, 2);
    await vi.advanceTimersByTimeAsync(STOP_POST_ROLL_MS + 100);
    assert.equal(flushCount, 2);

    composer.cleanup();
  } finally {
    vi.useRealTimers();
  }
});

test("controller extracts tail <= 500 code points of draftBefore and head <= 200 code points of draftAfter (preserving leading newline, excluding selected text, omitting at end), forwards contactHints, and never leaks them to telemetry or outcomes (#wg-call:#9, #wg-call:#19)", async () => {
  const DRAFT_SENTINEL = "SECRET_BEFORE_CARET";
  const SELECTED_TEXT = "SELECTED_MUST_BE_EXCLUDED";
  const AFTER_SENTINEL = "SECRET_AFTER_CARET";
  const HINT_SENTINEL = "SECRET_CONTACT_HINT";
  const tailEmoji = "😀".repeat(481); // 481 + 19 ("SECRET_BEFORE_CARET") = 500 code points
  const longPrefix = `OLD_IGNORED_${"x".repeat(200)}${tailEmoji}${DRAFT_SENTINEL}`;
  const headAfterEmoji = "🚀".repeat(181); // 1 ("\n") + 18 ("SECRET_AFTER_CARET") + 181 = 200 code points
  const longSuffix = `\n${AFTER_SENTINEL}${headAfterEmoji}${"z".repeat(100)}`;
  const fullText = `${longPrefix}${SELECTED_TEXT}${longSuffix}`;
  const composer = createTestComposer(fullText);
  composer.textarea.setSelectionRange(longPrefix.length, longPrefix.length + SELECTED_TEXT.length);

  let capturedParams: VoiceDictationStartParams | null = null;
  let callbacks: VoiceDictationTransportCallbacks | null = null;
  const summaries: VoiceDictationSessionSummary[] = [];
  const outcomes: unknown[] = [];

  const controller = new VoiceDictationController({
    transport: {
      connect: async (params, cbs) => {
        capturedParams = params;
        callbacks = cbs;
        return {
          sendAudio: () => undefined,
          finish: async () => { cbs.onFinished(); },
          abort: () => undefined,
        };
      },
    },
    composer: composer.bridge,
    startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
    onSessionComplete: (summary) => summaries.push(summary),
    onOutcomeReport: (report) => outcomes.push(report),
  });

  await controller.start({
    serverId: "srv-1",
    channelId: "ch-1",
    contactHints: [HINT_SENTINEL, "  Alice\nChen  ", HINT_SENTINEL.toLowerCase()],
  });
  assert.ok(capturedParams);
  assert.equal(capturedParams!.draftBefore, `${tailEmoji}${DRAFT_SENTINEL}`);
  assert.equal(Array.from(capturedParams!.draftBefore ?? "").length, 500);
  assert.equal(capturedParams!.draftBefore?.includes(SELECTED_TEXT), false);
  assert.equal(capturedParams!.draftBefore?.includes(AFTER_SENTINEL), false);
  assert.equal(capturedParams!.draftAfter, `\n${AFTER_SENTINEL}${headAfterEmoji}`);
  assert.equal(Array.from(capturedParams!.draftAfter ?? "").length, 200);
  assert.equal(capturedParams!.draftAfter?.includes(SELECTED_TEXT), false);
  assert.deepEqual(capturedParams!.contactHints, [HINT_SENTINEL, "Alice Chen"]);

  callbacks!.onSessionMeta?.({ sessionId: "jti_privacy_test", streamUrlSource: "direct" });
  callbacks!.onReady();
  callbacks!.onSnapshot?.({ text: "hello", stableLen: 5 });
  await controller.stop("button");
  controller.reportComposerSubmitted("submitted message");

  const leaked = JSON.stringify({
    summaries,
    outcomes,
    state: controller.getState(),
  });
  assert.equal(leaked.includes(DRAFT_SENTINEL), false, "draftBefore must never appear in telemetry, outcomes, or state");
  assert.equal(leaked.includes(AFTER_SENTINEL), false, "draftAfter must never appear in telemetry, outcomes, or state");
  assert.equal(leaked.includes(HINT_SENTINEL), false, "contactHints must never appear in telemetry, outcomes, or state");

  // Caret at end of composer or followed only by whitespace omits draftAfter completely.
  capturedParams = null;
  composer.setValue("End of composer");
  composer.textarea.setSelectionRange("End of composer".length, "End of composer".length);
  await controller.start({ serverId: "srv-1", channelId: "ch-1" });
  assert.equal(capturedParams!.draftBefore, "End of composer");
  assert.equal(capturedParams!.draftAfter, undefined);
  controller.cancel();

  capturedParams = null;
  composer.setValue("Before trailing ws   \n  ");
  composer.textarea.setSelectionRange("Before trailing ws".length, "Before trailing ws".length);
  await controller.start({ serverId: "srv-1", channelId: "ch-1" });
  assert.equal(capturedParams!.draftBefore, "Before trailing ws");
  assert.equal(capturedParams!.draftAfter, undefined);

  controller.dispose();
  composer.cleanup();
});

test("onClientPolicy expands preReadyMaxChunks and drives stopPostRollMs per session (#raft-feature-flag:#36)", async () => {
  vi.useFakeTimers();
  try {
    const composer = createTestComposer("");
    let micCallbacks: StartVoiceDictationMicOptions | null = null;
    let transportCallbacks: VoiceDictationTransportCallbacks | null = null;
    const sent: number[] = [];
    let flushCount = 0;

    const controller = new VoiceDictationController({
      transport: {
        connect: async (_params, callbacks) => {
          transportCallbacks = callbacks;
          return {
            sendAudio: (buf) => sent.push(buf.byteLength),
            finish: async () => callbacks.onFinished(),
            abort: () => undefined,
          };
        },
      },
      composer: composer.bridge,
      minRecordingMs: 0,
      acquireReloadHold: () => () => undefined,
      startMic: async (opts): Promise<VoiceDictationMicCapture> => {
        micCallbacks = opts;
        return {
          flushAndStop: async () => { flushCount += 1; },
          stopImmediately: () => undefined,
        };
      },
    });

    await controller.start({ serverId: "srv-1" });
    // Permit arrives with 15 s pre-ready buffer (150 chunks) and 600 ms post-roll.
    transportCallbacks!.onClientPolicy?.({
      connectTimeoutMs: 10_000,
      fallbackAfterMs: 4_000,
      stopDrainTimeoutMs: 10_500,
      stopPostRollMs: 600,
      preReadyBufferMs: 15_000,
      quotaWarning: "low",
    });
    assert.equal(controller.getState().quotaWarning, "low");

    // 145 chunks (> default 100) buffer cleanly without failing closed.
    for (let i = 0; i < 145; i += 1) {
      micCallbacks!.onChunk({ pcm16: new ArrayBuffer(16), rms: 0.05, sampleCount: 8 });
    }
    assert.equal(controller.getState().phase, "listening");
    assert.equal(controller.getState().error, null);

    transportCallbacks!.onReady();
    assert.equal(sent.length, 145);

    // Stop waits for server-driven 600 ms post-roll (not hardcoded 300 ms).
    const stopPromise = controller.stop("button");
    await vi.advanceTimersByTimeAsync(500);
    assert.equal(flushCount, 0, "must still be capturing post-roll before 600 ms");
    await vi.advanceTimersByTimeAsync(100);
    await stopPromise;
    assert.equal(flushCount, 1);

    // Next session with stopPostRollMs: 0 flushes immediately without waiting.
    await controller.start({ serverId: "srv-1" });
    transportCallbacks!.onClientPolicy?.({
      connectTimeoutMs: 10_000,
      fallbackAfterMs: 4_000,
      stopDrainTimeoutMs: 10_500,
      stopPostRollMs: 0,
      preReadyBufferMs: 10_000,
      quotaWarning: "none",
    });
    assert.equal(controller.getState().quotaWarning, "none");
    transportCallbacks!.onReady();
    const stopZero = controller.stop("button");
    await Promise.resolve();
    await stopZero;
    assert.equal(flushCount, 2);

    // Background stop followed by pre-ready quota_exceeded zeroes quota and resets quotaWarning to "none".
    let rejectConnect!: (err: unknown) => void;
    const bgController = new VoiceDictationController({
      transport: {
        connect: async (_params, callbacks) => {
          callbacks.onQuota?.({ used: 7100, limit: 7200, remaining: 100, resetsAt: "2026-11-30T00:00:00Z", unit: "seconds" });
          callbacks.onClientPolicy?.({
            connectTimeoutMs: 10_000,
            fallbackAfterMs: 4_000,
            stopDrainTimeoutMs: 10_500,
            stopPostRollMs: 0,
            preReadyBufferMs: 10_000,
            quotaWarning: "critical",
          });
          return new Promise((_resolve, reject) => {
            rejectConnect = reject;
          });
        },
      },
      composer: composer.bridge,
      stopPostRollMs: 0,
      minRecordingMs: 0,
      acquireReloadHold: () => () => undefined,
      startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
    });
    await bgController.start({ serverId: "srv-1" });
    await Promise.resolve();
    assert.equal(bgController.getState().quotaWarning, "critical");
    const bgStop = bgController.stop("button");
    rejectConnect({ code: "quota_exceeded" });
    await bgStop;
    assert.equal(bgController.getState().error?.code, "quota_exceeded");
    assert.equal(bgController.getState().quota?.remaining, 0);
    assert.equal(bgController.getState().quotaWarning, "none");

    composer.cleanup();
  } finally {
    vi.useRealTimers();
  }
});

test("guardrails (#wg-live:#46): dead-mic mic_silent, <500ms silent short-tap ignore, and durationWarning lifecycle", async () => {
  // 1. Dead-mic: 3.5 s of leading all-zero PCM16 -> phase="error" mic_silent, clears on next start.
  {
    const composer = createTestComposer("");
    let onChunkRef: ((chunk: { pcm16: ArrayBuffer; rms: number; sampleCount: number }) => void) | null = null;
    const controller = new VoiceDictationController({
      transport: {
        connect: async () => ({
          sendAudio: () => undefined,
          finish: async () => undefined,
          abort: () => undefined,
        }),
      },
      composer: composer.bridge,
      stopPostRollMs: 0,
      acquireReloadHold: () => () => undefined,
      startMic: async (opts) => {
        onChunkRef = opts.onChunk;
        return { flushAndStop: async () => undefined, stopImmediately: () => undefined };
      },
    });

    await controller.start({ serverId: "srv-1" });
    for (let i = 0; i < 34; i += 1) {
      onChunkRef!({ pcm16: new ArrayBuffer(3200), rms: 0, sampleCount: 1600 });
    }
    assert.equal(controller.getState().phase, "listening");
    onChunkRef!({ pcm16: new ArrayBuffer(3200), rms: 0, sampleCount: 1600 });
    assert.equal(controller.getState().phase, "error");
    assert.equal(controller.getState().error?.code, "mic_silent");

    // Next start clears mic_silent immediately.
    await controller.start({ serverId: "srv-1" });
    assert.equal(controller.getState().error, null);
    controller.cancel();
    composer.cleanup();
  }

  // 2. Default minRecordingMs (500 ms): <500ms textless tap ignores silently without error or outcome capture.
  {
    const composer = createTestComposer("");
    let nowMs = 50_000;
    let outcomeCount = 0;
    const controller = new VoiceDictationController({
      httpFallback: true,
      requestPermit: async () => {
        throw new TypeError("offline");
      },
      composer: composer.bridge,
      stopPostRollMs: 0,
      now: () => nowMs,
      onOutcomeReport: () => { outcomeCount += 1; },
      acquireReloadHold: () => () => undefined,
      startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
    });

    await controller.start({ serverId: "srv-1" });
    nowMs += 200; // < 500 ms
    await controller.stop("button");
    assert.equal(controller.getState().phase, "idle");
    assert.equal(controller.getState().error, null);
    assert.equal(controller.getState().fallbackNotice, null);
    assert.equal(outcomeCount, 0);
    composer.cleanup();
  }

  // 3. durationWarning populates from permit maxDurationSeconds / quota cap and clears on stop().
  {
    const composer = createTestComposer("");
    let transportCallbacks: VoiceDictationTransportCallbacks | null = null;
    const controller = new VoiceDictationController({
      transport: {
        connect: async (_params, callbacks) => {
          transportCallbacks = callbacks;
          return {
            sendAudio: () => undefined,
            finish: async () => { callbacks.onFinished(); },
            abort: () => undefined,
          };
        },
      },
      composer: composer.bridge,
      stopPostRollMs: 0,
      minRecordingMs: 0,
      acquireReloadHold: () => () => undefined,
      startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
    });

    await controller.start({ serverId: "srv-1" });
    transportCallbacks!.onReady();
    transportCallbacks!.onSessionMeta?.({ maxDurationSeconds: 45, capReason: "quota" });
    assert.deepEqual(controller.getState().durationWarning, {
      remainingSeconds: 45,
      maxDurationSeconds: 45,
      capReason: "quota",
    });

    await controller.stop("button");
    assert.equal(controller.getState().durationWarning, null);
    composer.cleanup();
  }
});

test("fast re-record while previous session is still in background preserves gesture state for tap & hold and emits no intermediate idle phase (#wg-live:#52)", async () => {
  vi.useFakeTimers();
  try {
    // 1. Fast re-record tap: pointerDown -> pointerUp while Session 1 is still in background (post-roll / refine).
    {
      const composer = createTestComposer("");
      const capturedModes: Array<VoiceDictationStartParams["mode"]> = [];
      const outcomes: VoiceDictationOutcomeReport[] = [];
      const transportCallbacks: VoiceDictationTransportCallbacks[] = [];
      let nowMs = 10_000;

      const runtime = new ComposerVoiceDictationRuntime({
        transport: {
          connect: async (params, callbacks) => {
            capturedModes.push(params.mode);
            transportCallbacks.push(callbacks);
            return {
              sendAudio: () => undefined,
              // Stay pending so Session 1 remains in controller.background across fast re-record.
              finish: () => new Promise<void>(() => undefined),
              abort: () => undefined,
            };
          },
        },
        now: () => nowMs,
        stopPostRollMs: 300,
        minRecordingMs: 0,
        holdThresholdMs: VOICE_DICTATION_HOLD_THRESHOLD_MS,
        onSessionComplete: () => undefined,
        onOutcomeReport: (report) => outcomes.push(report),
        resolvePreferredMic: () => ({ kind: "default" }),
        startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
      });
      runtime.setBridge({
        getInput: composer.bridge.getInput,
        getValue: composer.bridge.getValue,
        syncComposerValue: composer.bridge.syncComposerValue,
      });

      // Session 1: short tap -> listening -> transcript -> tap again to stop (moves to background).
      assert.equal(runtime.handlePointerDown({ button: 0, pointerId: 1, isPrimary: true }, { serverId: "srv-1" }), true);
      await Promise.resolve();
      await Promise.resolve();
      runtime.handlePointerUp({ pointerId: 1 });
      assert.equal(runtime.getSnapshot().gestureMode, "locked");
      assert.equal(await capturedModes[0], "tap");
      transportCallbacks[0]!.onReady();
      transportCallbacks[0]!.onSessionMeta?.({ sessionId: "sess-1" });
      transportCallbacks[0]!.onFinal("第一段");
      nowMs += 600;

      // Stop Session 1: enters non-blocking finishing while Session 1 stays in background (300ms post-roll + pending refine).
      assert.equal(runtime.handlePointerDown({ button: 0, pointerId: 2, isPrimary: true }, { serverId: "srv-1" }), true);
      runtime.handlePointerUp({ pointerId: 2 });
      assert.equal(runtime.getSnapshot().state.phase, "finishing");
      assert.equal(runtime.getSnapshot().gestureMode, "idle");

      // Fast re-record tap while Session 1 is STILL in background!
      nowMs += 50;
      assert.equal(runtime.handlePointerDown({ button: 0, pointerId: 3, isPrimary: true }, { serverId: "srv-1" }), true);
      assert.equal(runtime.getSnapshot().state.phase, "starting");
      assert.equal(runtime.getSnapshot().gestureMode, "pending_hold", "background abort must not wipe pending_hold");

      await vi.advanceTimersByTimeAsync(80);
      runtime.handlePointerUp({ pointerId: 3 });
      assert.equal(runtime.getSnapshot().gestureMode, "locked", "short tap release locks continuous dictation");

      // Flush microtasks so Session 2 reaches transport.connect — mode must already be settled to "tap" BEFORE stop().
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(capturedModes.length, 2);
      assert.equal(await capturedModes[1], "tap");
      assert.equal(runtime.getSnapshot().state.phase, "listening");

      // Re-record telemetry for Session 1 is still captured and flushed as reRecorded: true.
      assert.equal(outcomes.length, 1);
      assert.equal(outcomes[0]!.sessionId, "sess-1");
      assert.equal(outcomes[0]!.clientMetrics.reRecorded, true);

      runtime.dispose();
      composer.cleanup();
    }

    // 2. Fast re-record hold: pointerDown + advance >= 350 ms + pointerUp while previous session is still in background.
    {
      const composer = createTestComposer("");
      const capturedModes: Array<VoiceDictationStartParams["mode"]> = [];
      const transportCallbacks: VoiceDictationTransportCallbacks[] = [];
      let finishCount = 0;

      const runtime = new ComposerVoiceDictationRuntime({
        transport: {
          connect: async (params, callbacks) => {
            capturedModes.push(params.mode);
            transportCallbacks.push(callbacks);
            return {
              sendAudio: () => undefined,
              finish: () => {
                finishCount += 1;
                return new Promise<void>(() => undefined);
              },
              abort: () => undefined,
            };
          },
        },
        stopPostRollMs: 300,
        minRecordingMs: 0,
        holdThresholdMs: VOICE_DICTATION_HOLD_THRESHOLD_MS,
        onSessionComplete: () => undefined,
        resolvePreferredMic: () => ({ kind: "default" }),
        startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
      });
      runtime.setBridge({
        getInput: composer.bridge.getInput,
        getValue: composer.bridge.getValue,
        syncComposerValue: composer.bridge.syncComposerValue,
      });

      // Start and stop Session 1 so it stays in background during post-roll.
      runtime.handlePointerDown({ button: 0, pointerId: 10, isPrimary: true }, { serverId: "srv-1" });
      await Promise.resolve();
      await Promise.resolve();
      runtime.handlePointerUp({ pointerId: 10 });
      transportCallbacks[0]!.onReady();
      runtime.handlePointerDown({ button: 0, pointerId: 11, isPrimary: true }, { serverId: "srv-1" });
      runtime.handlePointerUp({ pointerId: 11 });
      assert.equal(runtime.getSnapshot().state.phase, "finishing");

      // Fast re-record press-and-hold while Session 1 is still in background.
      assert.equal(runtime.handlePointerDown({ button: 0, pointerId: 12, isPrimary: true }, { serverId: "srv-1" }), true);
      assert.equal(runtime.getSnapshot().gestureMode, "pending_hold");
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(capturedModes.length, 2);
      assert.ok(capturedModes[1] instanceof Promise, "deferStartMode passes unsettled Promise while held");

      // Advance past 350 ms hold threshold -> enters holding and settles startModePromise to "hold".
      await vi.advanceTimersByTimeAsync(VOICE_DICTATION_HOLD_THRESHOLD_MS);
      assert.equal(runtime.getSnapshot().gestureMode, "holding");
      assert.equal(await capturedModes[1], "hold");
      transportCallbacks[1]!.onReady();

      // Releasing stops Session 2 cleanly.
      runtime.handlePointerUp({ pointerId: 12 });
      assert.equal(runtime.getSnapshot().gestureMode, "idle");
      assert.equal(runtime.getSnapshot().state.phase, "finishing");
      await vi.advanceTimersByTimeAsync(300);
      assert.equal(finishCount, 1);

      runtime.dispose();
      composer.cleanup();
    }

    // 3. Controller start() over an active background session suppresses redundant intermediate phase="idle" emission
    //    while preserving reRecorded outcome telemetry.
    {
      const composer = createTestComposer("");
      const observedPhases: string[] = [];
      const outcomes: VoiceDictationOutcomeReport[] = [];
      const callbacksList: VoiceDictationTransportCallbacks[] = [];
      let nowMs = 20_000;

      const controller = new VoiceDictationController({
        transport: {
          connect: async (_params, callbacks) => {
            callbacksList.push(callbacks);
            return {
              sendAudio: () => undefined,
              finish: () => new Promise<void>(() => undefined),
              abort: () => undefined,
            };
          },
        },
        composer: composer.bridge,
        stopPostRollMs: 300,
        minRecordingMs: 0,
        now: () => nowMs,
        onSessionComplete: () => undefined,
        onOutcomeReport: (report) => outcomes.push(report),
        acquireReloadHold: () => () => undefined,
        resolvePreferredMic: () => ({ kind: "default" }),
        startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
      });

      await controller.start({ serverId: "srv-1" });
      callbacksList[0]!.onReady();
      callbacksList[0]!.onSessionMeta?.({ sessionId: "sess-bg" });
      callbacksList[0]!.onSnapshot?.({ text: "草稿", stableLen: 0 });
      nowMs += 600;
      void controller.stop("button");
      assert.equal(controller.getState().phase, "finishing");
      assert.ok(controller.getState().provisionalRange !== null);

      const unsubscribe = controller.subscribe(() => {
        observedPhases.push(controller.getState().phase);
      });
      nowMs += 50;
      await controller.start({ serverId: "srv-1", deferStartMode: true });
      unsubscribe();

      assert.deepEqual(observedPhases, ["starting", "listening"], "no intermediate idle emission during restart over background");
      assert.equal(controller.getState().provisionalRange, null);
      assert.equal(outcomes.length, 1);
      assert.equal(outcomes[0]!.sessionId, "sess-bg");
      assert.equal(outcomes[0]!.clientMetrics.reRecorded, true);

      controller.dispose("reset");
      composer.cleanup();
    }

    // 4. Runtime with serverId=null leaves gesture cleanly in idle across all entry points.
    {
      const runtime = new ComposerVoiceDictationRuntime({
        onSessionComplete: () => undefined,
      });
      assert.equal(runtime.handlePointerDown({ button: 0, pointerId: 1, isPrimary: true }, { serverId: null }), false);
      assert.equal(runtime.getSnapshot().gestureMode, "idle");
      runtime.startLockedFromDeferredPress({ serverId: null });
      assert.equal(runtime.getSnapshot().gestureMode, "idle");
      runtime.handleClick({ serverId: null }, { detail: 0 });
      assert.equal(runtime.getSnapshot().gestureMode, "idle");
      runtime.toggle({ serverId: null });
      assert.equal(runtime.getSnapshot().gestureMode, "idle");
      runtime.dispose();
    }
  } finally {
    vi.useRealTimers();
  }
});

test("deferStartMode defense-in-depth 500 ms timeout auto-settles to tap and clears timer on early settle & teardown (#wg-live:#52)", async () => {
  vi.useFakeTimers();
  try {
    const composer = createTestComposer("");
    const capturedModes: Array<VoiceDictationStartParams["mode"]> = [];

    const controller = new VoiceDictationController({
      transport: {
        connect: async (params, cbs) => {
          capturedModes.push(params.mode);
          return {
            sendAudio: () => undefined,
            finish: async () => { cbs.onFinished(); },
            abort: () => undefined,
          };
        },
      },
      composer: composer.bridge,
      stopPostRollMs: 0,
      onSessionComplete: () => undefined,
      acquireReloadHold: () => () => undefined,
      resolvePreferredMic: () => ({ kind: "default" }),
      startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
    });

    // 1. No setSessionMode call: still pending at 499 ms, auto-settles to "tap" at 500 ms.
    await controller.start({ serverId: "srv-1", deferStartMode: true });
    assert.ok(capturedModes[0] instanceof Promise);
    let settledMode: string | null = null;
    void capturedModes[0].then((m) => { settledMode = m; });

    await vi.advanceTimersByTimeAsync(VOICE_DICTATION_START_MODE_SETTLE_TIMEOUT_MS - 1);
    assert.equal(settledMode, null, "mode stays unsettled before 500 ms defense-in-depth deadline");

    await vi.advanceTimersByTimeAsync(1);
    assert.equal(settledMode, "tap", "defense-in-depth timer auto-settles unsettled deferStartMode to tap at 500 ms");
    controller.dispose("reset");

    // 2. Early settle via setSessionMode("hold") clears startModeTimer cleanly.
    const handleEarly = createDictationSessionHandle({
      id: 1,
      sessionSeq: 1,
      serverId: "srv-1",
      baseComposerText: "",
      mode: "tap",
      deferStartMode: true,
      startedAt: 1000,
      releaseReloadHold: () => undefined,
    });
    assert.ok(handleEarly.startModeTimer !== null);
    settleDictationSessionStartMode(handleEarly, "hold");
    assert.equal(handleEarly.startModeTimer, null, "startModeTimer cleared on early settle");
    assert.equal(await handleEarly.startModePromise, "hold");
    await vi.advanceTimersByTimeAsync(VOICE_DICTATION_START_MODE_SETTLE_TIMEOUT_MS + 100);
    assert.equal(handleEarly.settledStartMode, "hold");

    // 3. Teardown before 500 ms clears startModeTimer so it never fires post-teardown.
    const handleTeardown = createDictationSessionHandle({
      id: 2,
      sessionSeq: 2,
      serverId: "srv-1",
      baseComposerText: "",
      mode: "tap",
      deferStartMode: true,
      startedAt: 2000,
      releaseReloadHold: () => undefined,
    });
    assert.ok(handleTeardown.startModeTimer !== null);
    let resolvedAfterTeardown = false;
    void handleTeardown.startModePromise?.then(() => { resolvedAfterTeardown = true; });
    teardownDictationSessionResources(handleTeardown);
    assert.equal(handleTeardown.startModeTimer, null, "startModeTimer cleared on teardown");
    await vi.advanceTimersByTimeAsync(VOICE_DICTATION_START_MODE_SETTLE_TIMEOUT_MS + 100);
    assert.equal(resolvedAfterTeardown, false, "teardown prevents post-teardown startModePromise settlement");

    // 4. Controller cancel() before 500 ms also clears timer and leaves promise unsettled.
    await controller.start({ serverId: "srv-1", deferStartMode: true });
    let resolvedAfterCancel = false;
    void Promise.resolve(capturedModes[1]).then(() => { resolvedAfterCancel = true; });
    controller.cancel();
    await vi.advanceTimersByTimeAsync(VOICE_DICTATION_START_MODE_SETTLE_TIMEOUT_MS + 100);
    assert.equal(resolvedAfterCancel, false);

    composer.cleanup();
  } finally {
    vi.useRealTimers();
  }
});

test("parallel connect auto-gates on cached mic permission, handles wsReady-before-micReady with #18057 starting/finishing phases, and revokes cleanly (#wg-live:#57)", async () => {
  const composer = createTestComposer("");
  try {
    resetDictationMicPermissionCache();

    // 1. Unknown / prompt / denied / throwing permissions.query (Safari) all stay strictly serial:
    //    transport.connect MUST NOT launch until startMic resolves.
    for (const scenario of [
      { label: "uncached", prewarm: null },
      { label: "prompt", prewarm: async () => prewarmDictationMicPermission({ permissions: { query: async () => ({ state: "prompt" }) }, force: true }) },
      { label: "denied", prewarm: async () => prewarmDictationMicPermission({ permissions: { query: async () => ({ state: "denied" }) }, force: true }) },
      { label: "throwing", prewarm: async () => prewarmDictationMicPermission({ permissions: { query: async () => { throw new TypeError("unsupported"); } }, force: true }) },
    ] as const) {
      resetDictationMicPermissionCache();
      if (scenario.prewarm) await scenario.prewarm();

      let resolveMic!: (cap: VoiceDictationMicCapture) => void;
      let connectCalls = 0;
      const summaries: VoiceDictationSessionSummary[] = [];
      const controller = new VoiceDictationController({
        transport: {
          connect: async (_params, cbs) => {
            connectCalls += 1;
            cbs.onReady();
            return { sendAudio: () => undefined, finish: async () => { cbs.onFinished(); }, abort: () => undefined };
          },
        },
        composer: composer.bridge,
        stopPostRollMs: 0,
        minRecordingMs: 0,
        onSessionComplete: (s) => summaries.push(s),
        acquireReloadHold: () => () => undefined,
        resolvePreferredMic: () => ({ kind: "system_default" }),
        startMic: () => new Promise<VoiceDictationMicCapture>((resolve) => { resolveMic = resolve; }),
      });

      const startPromise = controller.start({ serverId: "srv-1" });
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(connectCalls, 0, `${scenario.label}: must stay serial while startMic is pending`);
      assert.equal(controller.getState().phase, "starting");

      resolveMic({ flushAndStop: async () => undefined, stopImmediately: () => undefined });
      await startPromise;
      assert.equal(connectCalls, 1, `${scenario.label}: transport connects after mic resolves`);
      await controller.stop("button");
      assert.equal(summaries[0]?.connectMode, "serial", `${scenario.label}: telemetry connectMode`);
      assert.equal(summaries[0]?.micFailedAfterConnect, false, `${scenario.label}: telemetry micFailedAfterConnect`);
      controller.dispose("reset");
    }

    // 2. Cached "granted" launches getUserMedia + transport.connect concurrently; wsReady before micReady keeps
    //    #18057 phase="starting" until mic resolves, streams zero pre-ready chunks, and finishes cleanly.
    const statusListeners = new Set<() => void>();
    const liveStatus = {
      state: "granted",
      onchange: null as ((this: unknown, ev?: unknown) => unknown) | null,
      addEventListener: (_type: "change", fn: () => void) => { statusListeners.add(fn); },
      removeEventListener: (_type: "change", fn: () => void) => { statusListeners.delete(fn); },
    };
    await prewarmDictationMicPermission({
      permissions: { query: async () => liveStatus },
      force: true,
    });

    {
      let nowMs = 50_000;
      let resolveMic!: (cap: VoiceDictationMicCapture) => void;
      let micOnChunk: StartVoiceDictationMicOptions["onChunk"] | null = null;
      let connectCallbacks: VoiceDictationTransportCallbacks | null = null;
      let connectCalls = 0;
      const sentChunks: ArrayBuffer[] = [];
      const summaries: VoiceDictationSessionSummary[] = [];

      const controller = new VoiceDictationController({
        transport: {
          connect: async (_params, cbs) => {
            connectCalls += 1;
            connectCallbacks = cbs;
            return {
              sendAudio: (chunk) => { sentChunks.push(chunk); },
              finish: () => new Promise<void>(() => undefined),
              abort: () => undefined,
            };
          },
        },
        composer: composer.bridge,
        stopPostRollMs: 0,
        minRecordingMs: 0,
        now: () => nowMs,
        onSessionComplete: (s) => summaries.push(s),
        acquireReloadHold: () => () => undefined,
        resolvePreferredMic: () => ({ kind: "system_default" }),
        startMic: (opts) => {
          micOnChunk = opts.onChunk;
          return new Promise<VoiceDictationMicCapture>((resolve) => { resolveMic = resolve; });
        },
      });

      const startPromise = controller.start({ serverId: "srv-1" });
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(connectCalls, 1, "granted cache launches transport.connect concurrently with startMic");
      assert.equal(controller.getState().phase, "starting");

      // WS ready arrives BEFORE mic resolves: phase MUST stay "starting" (#18057 neutral spinner ring).
      nowMs += 250;
      connectCallbacks!.onReady();
      assert.equal(controller.getState().phase, "starting", "wsReady before micReady must not skip starting spinner");

      // Mic resolves later at +700 ms -> enters listening and streams directly without pre-ready queuing.
      nowMs += 450;
      resolveMic({ reusedWarmContext: true, flushAndStop: async () => undefined, stopImmediately: () => undefined });
      await startPromise;
      assert.equal(controller.getState().phase, "listening");

      const pcm = new Int16Array(1600).fill(400);
      micOnChunk?.({ pcm16: pcm.buffer, rms: 0.1, sampleCount: 1600 });
      assert.equal(sentChunks.length, 1);

      connectCallbacks!.onSnapshot?.({ text: "parallel ok", stableLen: 0 });
      assert.ok(controller.getState().provisionalRange !== null);
      nowMs += 600;
      const stopPromise = controller.stop("button");
      assert.equal(controller.getState().phase, "finishing", "stop enters #18057 finishing spinner");

      connectCallbacks!.onSnapshot?.({ text: "Parallel ok.", stableLen: 12, refined: true });
      assert.equal(controller.getState().phase, "idle", "refined snapshot exits finishing atomically");
      assert.equal(controller.getState().provisionalRange, null);
      connectCallbacks!.onFinished();
      await stopPromise;

      assert.equal(summaries.length, 1);
      assert.equal(summaries[0]?.connectMode, "parallel");
      assert.equal(summaries[0]?.micFailedAfterConnect, false);
      assert.equal(summaries[0]?.connectMs, 250);
      assert.equal(summaries[0]?.micStartMs, 700);
      assert.equal(summaries[0]?.preReadyChunksQueued, 0);
      assert.equal(summaries[0]?.preReadyChunksSent, 0);
      controller.dispose("reset");
    }

    // 3. Explicit parallelConnect: false overrides granted cache back to serial.
    {
      let resolveMic!: (cap: VoiceDictationMicCapture) => void;
      let connectCalls = 0;
      const summaries: VoiceDictationSessionSummary[] = [];
      const controller = new VoiceDictationController({
        parallelConnect: false,
        transport: {
          connect: async (_params, cbs) => {
            connectCalls += 1;
            cbs.onReady();
            return { sendAudio: () => undefined, finish: async () => { cbs.onFinished(); }, abort: () => undefined };
          },
        },
        composer: composer.bridge,
        stopPostRollMs: 0,
        minRecordingMs: 0,
        onSessionComplete: (s) => summaries.push(s),
        acquireReloadHold: () => () => undefined,
        resolvePreferredMic: () => ({ kind: "system_default" }),
        startMic: () => new Promise<VoiceDictationMicCapture>((resolve) => { resolveMic = resolve; }),
      });

      const startPromise = controller.start({ serverId: "srv-1" });
      await Promise.resolve();
      assert.equal(connectCalls, 0, "parallelConnect: false stays serial despite granted cache");
      resolveMic({ flushAndStop: async () => undefined, stopImmediately: () => undefined });
      await startPromise;
      await controller.stop("button");
      assert.equal(summaries[0]?.connectMode, "serial");
      controller.dispose("reset");
    }

    // 4. Live permission revocation via onchange immediately invalidates cache -> next session runs serial.
    liveStatus.state = "denied";
    for (const listener of statusListeners) listener();
    liveStatus.onchange?.call(liveStatus);
    {
      let resolveMic!: (cap: VoiceDictationMicCapture) => void;
      let connectCalls = 0;
      const summaries: VoiceDictationSessionSummary[] = [];
      const controller = new VoiceDictationController({
        transport: {
          connect: async (_params, cbs) => {
            connectCalls += 1;
            cbs.onReady();
            return { sendAudio: () => undefined, finish: async () => { cbs.onFinished(); }, abort: () => undefined };
          },
        },
        composer: composer.bridge,
        stopPostRollMs: 0,
        minRecordingMs: 0,
        onSessionComplete: (s) => summaries.push(s),
        acquireReloadHold: () => () => undefined,
        resolvePreferredMic: () => ({ kind: "system_default" }),
        startMic: () => new Promise<VoiceDictationMicCapture>((resolve) => { resolveMic = resolve; }),
      });

      const startPromise = controller.start({ serverId: "srv-1" });
      await Promise.resolve();
      assert.equal(connectCalls, 0, "revoked permission falls back to serial immediately");
      resolveMic({ flushAndStop: async () => undefined, stopImmediately: () => undefined });
      await startPromise;
      await controller.stop("button");
      assert.equal(summaries[0]?.connectMode, "serial");
      controller.dispose("reset");
    }
  } finally {
    resetDictationMicPermissionCache();
    composer.cleanup();
  }
});

test("parallel connect mic failure aborts concurrent connect immediately, emits micFailedAfterConnect=true, skips HTTP fallback, and preserves Desktop focus refinement (#wg-live:#57)", async () => {
  const composer = createTestComposer("");
  const originalPermissions = Object.getOwnPropertyDescriptor(globalThis.navigator, "permissions");
  try {
    // 1. OS/browser mic_permission refusal after concurrent connect launched: aborts transport signal & WS, releases reload hold.
    {
      Object.defineProperty(globalThis.navigator, "permissions", {
        configurable: true,
        value: { query: async () => ({ state: "denied" }) },
      });
      await prewarmDictationMicPermission({ permissions: { query: async () => ({ state: "granted" }) }, force: true });

      let rejectMic!: (err: unknown) => void;
      let connectSignal: AbortSignal | null = null;
      let transportAborted = false;
      let holdCount = 0;
      const summaries: VoiceDictationSessionSummary[] = [];

      const controller = new VoiceDictationController({
        transport: {
          connect: async (params) => {
            connectSignal = params.signal;
            return {
              sendAudio: () => undefined,
              finish: async () => undefined,
              abort: () => { transportAborted = true; },
            };
          },
        },
        composer: composer.bridge,
        stopPostRollMs: 0,
        minRecordingMs: 0,
        onSessionComplete: (s) => summaries.push(s),
        acquireReloadHold: () => {
          holdCount += 1;
          return () => { holdCount -= 1; };
        },
        resolvePreferredMic: () => ({ kind: "system_default" }),
        startMic: () => new Promise<VoiceDictationMicCapture>((_resolve, reject) => { rejectMic = reject; }),
      });

      const startPromise = controller.start({ serverId: "srv-1" });
      await Promise.resolve();
      await Promise.resolve();
      assert.ok(connectSignal !== null, "concurrent connect started");
      assert.equal(connectSignal.aborted, false);

      rejectMic(new DictationMicError("mic_permission"));
      await startPromise;

      assert.equal(connectSignal.aborted, true, "concurrent connect AbortSignal aborted immediately");
      assert.equal(transportAborted, true, "already-opened transport session aborted immediately");
      assert.equal(holdCount, 0, "reload hold released");
      assert.equal(controller.getState().phase, "error");
      assert.deepEqual(controller.getState().error, { code: "mic_permission" });
      assert.equal(summaries.length, 1);
      assert.equal(summaries[0]?.connectMode, "parallel");
      assert.equal(summaries[0]?.micFailedAfterConnect, true);
      assert.equal(summaries[0]?.stoppedBy, "error");
      assert.equal(summaries[0]?.errorCode, "mic_permission");
      assert.equal(summaries[0]?.transport, "ws");
      assert.equal(summaries[0]?.fallbackReason, null);
    }

    // 2. Desktop unfocused refusal while navigator.permissions still reads "granted" (#proj-workspace:#492 + #wg-live:#57):
    //    refines error to "failed", aborts concurrent connect, and STILL emits micFailedAfterConnect=true.
    {
      Object.defineProperty(globalThis.navigator, "permissions", {
        configurable: true,
        value: { query: async () => ({ state: "granted" }) },
      });
      await prewarmDictationMicPermission({ permissions: { query: async () => ({ state: "granted" }) }, force: true });

      let rejectMic!: (err: unknown) => void;
      let connectSignal: AbortSignal | null = null;
      const summaries: VoiceDictationSessionSummary[] = [];

      const controller = new VoiceDictationController({
        transport: {
          connect: async (params) => {
            connectSignal = params.signal;
            return new Promise(() => undefined);
          },
        },
        composer: composer.bridge,
        stopPostRollMs: 0,
        minRecordingMs: 0,
        onSessionComplete: (s) => summaries.push(s),
        acquireReloadHold: () => () => undefined,
        resolvePreferredMic: () => ({ kind: "system_default" }),
        startMic: () => new Promise<VoiceDictationMicCapture>((_resolve, reject) => { rejectMic = reject; }),
      });

      const startPromise = controller.start({ serverId: "srv-1" });
      await Promise.resolve();
      await Promise.resolve();
      rejectMic(new DictationMicError("mic_permission", "Permission denied", { cause: new DOMException("Permission denied", "NotAllowedError") }));
      await startPromise;

      assert.equal(connectSignal?.aborted, true);
      assert.equal(controller.getState().phase, "error");
      assert.deepEqual(controller.getState().error, { code: "failed" });
      assert.equal(summaries[0]?.connectMode, "parallel");
      assert.equal(summaries[0]?.micFailedAfterConnect, true);
      assert.equal(summaries[0]?.errorCode, "failed");
    }

    // 3. Parallel stop() before micReady (even after wsReady arrived) aborts transport, stops late mic,
    //    and reports connectMode="parallel" with micFailedAfterConnect=false.
    {
      await prewarmDictationMicPermission({ permissions: { query: async () => ({ state: "granted" }) }, force: true });
      let resolveMic!: (cap: VoiceDictationMicCapture) => void;
      let lateMicStopped = false;
      let transportAborted = false;
      let connectCallbacks: VoiceDictationTransportCallbacks | null = null;
      const summaries: VoiceDictationSessionSummary[] = [];

      const controller = new VoiceDictationController({
        transport: {
          connect: async (_params, cbs) => {
            connectCallbacks = cbs;
            return {
              sendAudio: () => undefined,
              finish: async () => undefined,
              abort: () => { transportAborted = true; },
            };
          },
        },
        composer: composer.bridge,
        stopPostRollMs: 0,
        minRecordingMs: 0,
        onSessionComplete: (s) => summaries.push(s),
        acquireReloadHold: () => () => undefined,
        resolvePreferredMic: () => ({ kind: "system_default" }),
        startMic: () => new Promise<VoiceDictationMicCapture>((resolve) => { resolveMic = resolve; }),
      });

      const startPromise = controller.start({ serverId: "srv-1" });
      await Promise.resolve();
      await Promise.resolve();
      connectCallbacks!.onReady();
      assert.equal(controller.getState().phase, "starting");

      await controller.stop("button");
      assert.equal(transportAborted, true, "stop before micReady aborts already-ready WS");
      assert.equal(controller.getState().phase, "idle");

      resolveMic({
        flushAndStop: async () => undefined,
        stopImmediately: () => { lateMicStopped = true; },
      });
      await startPromise;
      assert.equal(lateMicStopped, true, "late-resolving mic stopped immediately after early stop");
      assert.equal(summaries.length, 1);
      assert.equal(summaries[0]?.connectMode, "parallel");
      assert.equal(summaries[0]?.micFailedAfterConnect, false);
      assert.equal(summaries[0]?.micStartMs, null);
      assert.equal(summaries[0]?.stoppedBy, "button");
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

test("Option A flushBeforeSubmit: 0 ms sync WYSIWYG on non-listening and settled listening, and short tail flush on in-flight speech/transcript (#wg-live:#71)", async () => {
  let nowMs = 10_000;
  const createHarness = (composer: ReturnType<typeof createTestComposer>, opts: { stopPostRollMs?: number; httpFallback?: boolean; submitFlushMaxWaitMs?: number } = {}) => {
    let callbacksRef: VoiceDictationTransportCallbacks | null = null;
    let micOptionsRef: StartVoiceDictationMicOptions | null = null;
    let resolveFinish: (() => void) | null = null;
    let finishCount = 0;
    let abortCount = 0;
    let flushAndStopCount = 0;
    let stopImmediatelyCount = 0;
    let activeReloadHolds = 0;
    const summaries: VoiceDictationSessionSummary[] = [];
    const outcomes: VoiceDictationOutcomeReport[] = [];
    const controller = new VoiceDictationController({
      transport: {
        connect: async (_params, callbacks) => {
          callbacksRef = callbacks;
          return {
            sendAudio: () => undefined,
            finish: async () => {
              finishCount += 1;
              await new Promise<void>((resolve) => { resolveFinish = resolve; });
            },
            abort: () => {
              abortCount += 1;
              resolveFinish?.();
              resolveFinish = null;
            },
          };
        },
      },
      composer: composer.bridge,
      stopPostRollMs: opts.stopPostRollMs ?? 300,
      minRecordingMs: 0,
      httpFallback: opts.httpFallback ?? false,
      submitFlushMaxWaitMs: opts.submitFlushMaxWaitMs ?? SUBMIT_FLUSH_MAX_WAIT_MS,
      now: () => nowMs,
      onSessionComplete: (s) => summaries.push(s),
      onOutcomeReport: (r) => outcomes.push(r),
      acquireReloadHold: () => {
        activeReloadHolds += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          activeReloadHolds -= 1;
        };
      },
      startMic: async (micOptions) => {
        micOptionsRef = micOptions;
        return {
          flushAndStop: async () => { flushAndStopCount += 1; },
          stopImmediately: () => { stopImmediatelyCount += 1; },
        };
      },
    });
    const emitRms = (rms: number) => {
      micOptionsRef?.onChunk({ pcm16: new ArrayBuffer(3200), sampleCount: 1600, rms });
    };
    return {
      controller,
      callbacks: () => callbacksRef!,
      emitRms,
      completeFinish: () => {
        callbacksRef?.onFinished();
        resolveFinish?.();
        resolveFinish = null;
      },
      summaries,
      outcomes,
      getFinishCount: () => finishCount,
      getAbortCount: () => abortCount,
      getFlushAndStopCount: () => flushAndStopCount,
      getStopImmediatelyCount: () => stopImmediatelyCount,
      getActiveReloadHolds: () => activeReloadHolds,
    };
  };

  // 1a. idle / finishing / settled listening (including noise-floor RMS, duplicate no-op, refined snapshot) -> 0 ms sync!
  const c1 = createTestComposer("hello");
  const h1 = createHarness(c1);
  const idleRes = h1.controller.flushBeforeSubmit();
  assert.equal("then" in idleRes, false, "idle must return synchronously");
  assert.deepEqual(idleRes, { status: "ready", flushedDeferredFinal: false, waited: false });

  await h1.controller.start({ serverId: "srv-1", mode: "tap" });
  h1.callbacks().onReady();
  h1.callbacks().onSessionMeta?.({ sessionId: "jti_settled" });
  h1.callbacks().onSnapshot?.({ text: "world", stableLen: 5 });
  // Noise-floor RMS (0.015 < 0.022) must NOT count as recent speech.
  nowMs += 650;
  h1.emitRms(0.015);
  // Duplicate no-op snapshot and refined-only snapshot must NOT refresh lastTranscriptAtMs.
  h1.callbacks().onSnapshot?.({ text: "world", stableLen: 5 });
  h1.callbacks().onSnapshot?.({ text: "world.", stableLen: 6, refined: true });
  assert.equal(h1.controller.shouldFlushBeforeSubmit(), false, "settled listening with noise floor + refined snapshot stays 0 ms");
  const settledRes = h1.controller.flushBeforeSubmit();
  assert.equal("then" in settledRes, false, "settled listening must return synchronously with zero microtask delay");
  assert.deepEqual(settledRes, { status: "ready", flushedDeferredFinal: false, waited: false });
  assert.equal(h1.controller.getState().isSubmitFlushing, false);
  assert.equal(h1.controller.getState().phase, "idle");
  assert.equal(h1.getFinishCount(), 0, "settled listening does not send stop/finish");
  assert.equal(h1.getStopImmediatelyCount(), 1);
  assert.equal(h1.summaries[0]?.stoppedBy, "submit");
  h1.controller.reportComposerSubmitted(c1.getValue());
  assert.equal(h1.outcomes[0]?.clientMetrics.abandoned, false);
  c1.cleanup();

  // 1b. Already manually stopped (`finishing`) -> 0 ms sync WYSIWYG!
  const c1b = createTestComposer("");
  const h1b = createHarness(c1b);
  await h1b.controller.start({ serverId: "srv-1", mode: "tap" });
  h1b.callbacks().onReady();
  h1b.callbacks().onPartial("Still refining");
  const manualStop = h1b.controller.stop("button");
  assert.equal(h1b.controller.getState().phase, "finishing");
  const finRes = h1b.controller.flushBeforeSubmit();
  assert.equal("then" in finRes, false, "already-finishing session must return synchronously");
  assert.deepEqual(finRes, { status: "ready", flushedDeferredFinal: false, waited: false });
  await manualStop;
  assert.equal(h1b.controller.getState().phase, "idle");
  assert.equal(h1b.controller.getState().isSubmitFlushing, false);
  c1b.cleanup();

  // 2a. In-flight via provisionalRange -> stops mic with skipPostRoll=true (bypasses 300 ms post-roll!),
  // sets isSubmitFlushing=true, captures tail words, resolves on server done, and preserves telemetry.
  const c2 = createTestComposer("");
  const h2 = createHarness(c2, { stopPostRollMs: 5_000 });
  await h2.controller.start({ serverId: "srv-1", mode: "tap" });
  h2.callbacks().onSessionMeta?.({ sessionId: "jti_flush_done" });
  h2.callbacks().onReady();
  h2.callbacks().onSnapshot?.({ text: "你可以拿一下我的日", stableLen: 0 });
  nowMs += 2_000; // old timestamps, only provisionalRange triggers!
  assert.equal(h2.controller.shouldFlushBeforeSubmit(), true);

  const flush2 = h2.controller.flushBeforeSubmit();
  assert.ok("then" in flush2, "in-flight submit must return a Promise");
  assert.equal(h2.controller.getState().phase, "finishing");
  assert.equal(h2.controller.getState().isSubmitFlushing, true);

  // Re-entrancy guard: second flushBeforeSubmit() while flushing returns cancelled synchronously.
  const dup = h2.controller.flushBeforeSubmit();
  assert.equal("then" in dup, false);
  assert.deepEqual(dup, { status: "cancelled", flushedDeferredFinal: false, waited: false });
  assert.equal(h2.controller.getState().isSubmitFlushing, true);

  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h2.getFlushAndStopCount(), 1, "skipPostRoll=true flushes mic immediately despite 5s stopPostRollMs");
  assert.equal(h2.getFinishCount(), 1, "sends { deck: stop } immediately");

  // Tail words arrive before done: provisional clears, isSubmitFlushing stays true until done.
  h2.callbacks().onSnapshot?.({ text: "你可以拿一下我的日志。", stableLen: 11 });
  assert.equal(c2.getValue(), "你可以拿一下我的日志。");
  assert.equal(h2.controller.getState().provisionalRange, null);
  assert.equal(h2.controller.getState().phase, "finishing");
  assert.equal(h2.controller.getState().isSubmitFlushing, true);

  nowMs += 240;
  h2.completeFinish();
  const res2 = await flush2;
  assert.deepEqual(res2, { status: "ready", flushedDeferredFinal: false, waited: true });
  assert.equal(h2.controller.getState().phase, "idle");
  assert.equal(h2.controller.getState().isSubmitFlushing, false);
  assert.equal(h2.getActiveReloadHolds(), 0);
  assert.equal(h2.summaries[0]?.stoppedBy, "submit");
  h2.controller.reportComposerSubmitted(c2.getValue());
  assert.equal(h2.outcomes[0]?.clientMetrics.abandoned, false);
  assert.equal(h2.outcomes[0]?.clientMetrics.sentBeforeRefineDone, false);
  assert.equal(h2.outcomes[0]?.clientMetrics.sentAsIs, true);
  c2.cleanup();

  // 2b. In-flight via recent speech RMS (>= 0.022 within 800 ms) with no provisionalRange.
  const c2b = createTestComposer("");
  const h2b = createHarness(c2b);
  await h2b.controller.start({ serverId: "srv-1", mode: "tap" });
  h2b.callbacks().onReady();
  h2b.emitRms(0.022);
  nowMs += 800;
  assert.equal(h2b.controller.shouldFlushBeforeSubmit(), true);
  const flush2b = h2b.controller.flushBeforeSubmit();
  assert.ok("then" in flush2b);
  await Promise.resolve();
  await Promise.resolve();
  h2b.callbacks().onFinal("Just spoken", 1);
  h2b.completeFinish();
  assert.deepEqual(await flush2b, { status: "ready", flushedDeferredFinal: false, waited: true });
  assert.equal(c2b.getValue(), "Just spoken");
  c2b.cleanup();

  // 2c. In-flight via recent text-changing final transcript (<= 600 ms) with no provisionalRange and no recent speech.
  const c2c = createTestComposer("");
  const h2c = createHarness(c2c);
  await h2c.controller.start({ serverId: "srv-1", mode: "tap" });
  h2c.callbacks().onReady();
  h2c.callbacks().onFinal("First part", 1);
  nowMs += 600;
  assert.equal(h2c.controller.shouldFlushBeforeSubmit(), true);
  const flush2c = h2c.controller.flushBeforeSubmit();
  assert.ok("then" in flush2c);
  await Promise.resolve();
  await Promise.resolve();
  h2c.callbacks().onFinal("second part", 2);
  h2c.completeFinish();
  assert.deepEqual(await flush2c, { status: "ready", flushedDeferredFinal: false, waited: true });
  assert.equal(c2c.getValue(), "First part second part");
  c2c.cleanup();
});

test("Option A flushBeforeSubmit: 700 ms hard cap keeps arrived tail words and drops slow refine, and transport/fallback errors resolve ready silently (#wg-live:#71)", async () => {
  vi.useFakeTimers();
  try {
    let nowMs = 50_000;
    // Case 3: 700 ms hard cap keeps arrived raw tail words and drops slow refine.
    const c1 = createTestComposer("");
    let cbs1: VoiceDictationTransportCallbacks | null = null;
    const summaries1: VoiceDictationSessionSummary[] = [];
    const outcomes1: VoiceDictationOutcomeReport[] = [];
    const ctrl1 = new VoiceDictationController({
      transport: {
        connect: async (_params, cbs) => {
          cbs1 = cbs;
          return {
            sendAudio: () => undefined,
            finish: () => new Promise<void>(() => undefined),
            abort: () => undefined,
          };
        },
      },
      composer: c1.bridge,
      minRecordingMs: 0,
      now: () => nowMs,
      onSessionComplete: (s) => summaries1.push(s),
      onOutcomeReport: (r) => outcomes1.push(r),
      acquireReloadHold: () => () => undefined,
      startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
    });
    await ctrl1.start({ serverId: "srv-1", mode: "tap" });
    cbs1!.onSessionMeta?.({ sessionId: "jti_cap_700" });
    cbs1!.onReady();
    cbs1!.onSnapshot?.({ text: "你可以拿一下我的", stableLen: 0 });
    const flush1 = ctrl1.flushBeforeSubmit();
    assert.ok("then" in flush1);
    assert.equal(ctrl1.getState().isSubmitFlushing, true);

    // Raw tail arrives at +200 ms, before 700 ms cap; server never sends done.
    vi.advanceTimersByTime(200);
    nowMs += 200;
    cbs1!.onSnapshot?.({ text: "你可以拿一下我的日志", stableLen: 10 });
    assert.equal(c1.getValue(), "你可以拿一下我的日志");

    vi.advanceTimersByTime(500);
    nowMs += 500;
    const res1 = await flush1;
    assert.deepEqual(res1, { status: "ready", flushedDeferredFinal: false, waited: true });
    assert.equal(c1.getValue(), "你可以拿一下我的日志", "tail words arriving within 700 ms are kept");
    assert.equal(ctrl1.getState().phase, "idle");
    assert.equal(ctrl1.getState().isSubmitFlushing, false);
    assert.equal(summaries1[0]?.stoppedBy, "submit");
    ctrl1.reportComposerSubmitted(c1.getValue());
    assert.equal(outcomes1[0]?.clientMetrics.sentBeforeRefineDone, true);

    // Slow refine after 700 ms cap is dropped cleanly.
    c1.setValue("");
    cbs1!.onSnapshot?.({ text: "你可以拿一下我的日志！", stableLen: 11, refined: true });
    assert.equal(c1.getValue(), "");
    c1.cleanup();

    // Case 4a: Transport error during submit-flush resolves ready silently (NO error banner).
    const c2 = createTestComposer("");
    let cbs2: VoiceDictationTransportCallbacks | null = null;
    let resolveFinish2: (() => void) | null = null;
    const ctrl2 = new VoiceDictationController({
      transport: {
        connect: async (_params, cbs) => {
          cbs2 = cbs;
          return {
            sendAudio: () => undefined,
            finish: () => new Promise<void>((resolve) => { resolveFinish2 = resolve; }),
            abort: () => { resolveFinish2?.(); resolveFinish2 = null; },
          };
        },
      },
      composer: c2.bridge,
      minRecordingMs: 0,
      now: () => nowMs,
      onSessionComplete: () => undefined,
      acquireReloadHold: () => () => undefined,
      startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
    });
    await ctrl2.start({ serverId: "srv-1", mode: "tap" });
    cbs2!.onReady();
    cbs2!.onPartial("Partial before drop");
    const flush2 = ctrl2.flushBeforeSubmit();
    assert.ok("then" in flush2);
    await Promise.resolve();
    await Promise.resolve();
    const triggerFinish2 = () => {
      const done = resolveFinish2;
      resolveFinish2 = null;
      done?.();
    };
    cbs2!.onError({ code: "connection_lost" });
    triggerFinish2();
    assert.deepEqual(await flush2, { status: "ready", flushedDeferredFinal: false, waited: true });
    assert.equal(ctrl2.getState().phase, "idle", "no error phase on transport drop during submit-flush");
    assert.equal(ctrl2.getState().error, null, "no error banner during submit-flush");
    assert.equal(ctrl2.getState().isSubmitFlushing, false);
    assert.equal(c2.getValue(), "Partial before drop");
    c2.cleanup();

    // Case 4b: Weak-network HTTP fallback trigger during submit-flush resolves ready silently (NO fallback banner, NO HTTP upload).
    const c3 = createTestComposer("");
    let cbs3: VoiceDictationTransportCallbacks | null = null;
    let micOpts3: StartVoiceDictationMicOptions | null = null;
    let httpPermitRequests = 0;
    const ctrl3 = new VoiceDictationController({
      transport: {
        connect: async (_params, cbs) => {
          cbs3 = cbs;
          return {
            sendAudio: () => undefined,
            finish: () => new Promise<void>(() => undefined),
            abort: () => undefined,
          };
        },
      },
      requestPermit: async (params) => {
        if (params.mode === "http") httpPermitRequests += 1;
        return {
          version: 2,
          mode: params.mode,
          permit: "p",
          url: "https://example.invalid/v1/dictate",
          expiresAt: new Date(nowMs + 60_000).toISOString(),
          maxDurationSeconds: 120,
        };
      },
      composer: c3.bridge,
      httpFallback: true,
      opusEnv: null,
      minRecordingMs: 0,
      now: () => nowMs,
      onSessionComplete: () => undefined,
      acquireReloadHold: () => () => undefined,
      startMic: async (opts) => {
        micOpts3 = opts;
        return { flushAndStop: async () => undefined, stopImmediately: () => undefined };
      },
    });
    await ctrl3.start({ serverId: "srv-1", mode: "tap" });
    cbs3!.onClientPolicy?.({
      connectTimeoutMs: 5000,
      fallbackAfterMs: 2500,
      stopDrainTimeoutMs: 5000,
      stopPostRollMs: 300,
      preReadyBufferMs: 10000,
      quotaWarning: "none",
      audioCodecs: ["pcm16"],
      httpFallback: true,
      reusablePermit: false,
    });
    cbs3!.onReady();
    micOpts3!.onChunk({ pcm16: new Int16Array([1000, -1000, 1000, -1000]).buffer, sampleCount: 4, rms: 0.05 });
    cbs3!.onPartial("Weak network text");
    // Mid-stream WS drop triggers retention while still listening.
    cbs3!.onError({ code: "connection_lost" });
    const flush3 = ctrl3.flushBeforeSubmit();
    assert.ok("then" in flush3);
    assert.deepEqual(await flush3, { status: "ready", flushedDeferredFinal: false, waited: true });
    assert.equal(ctrl3.getState().phase, "idle");
    assert.equal(ctrl3.getState().fallbackNotice, null, "no fallback banner during submit-flush");
    assert.equal(ctrl3.getState().error, null, "no error banner during submit-flush");
    assert.equal(ctrl3.getState().isSubmitFlushing, false);
    assert.equal(httpPermitRequests, 0, "must abort fallback before sending HTTP dictate request");
    assert.equal(c3.getValue(), "Weak network text");
    c3.cleanup();
  } finally {
    vi.useRealTimers();
  }
});

test("Option A flushBeforeSubmit cancellation: Esc, Mic click, manual edit (textarea & live Markdown), IME, undo, and dispose keep text safely in composer (#wg-live:#71)", async () => {
  const startInFlight = async (
    composer: { bridge: ReturnType<typeof createTestComposer>["bridge"] },
  ) => {
    let callbacksRef: VoiceDictationTransportCallbacks | null = null;
    let activeReloadHolds = 0;
    const controller = new VoiceDictationController({
      transport: {
        connect: async (_params, cbs) => {
          callbacksRef = cbs;
          return {
            sendAudio: () => undefined,
            finish: () => new Promise<void>(() => undefined),
            abort: () => undefined,
          };
        },
      },
      composer: composer.bridge,
      minRecordingMs: 0,
      onSessionComplete: () => undefined,
      acquireReloadHold: () => {
        activeReloadHolds += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          activeReloadHolds -= 1;
        };
      },
      startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
    });
    await controller.start({ serverId: "srv-1", mode: "tap" });
    callbacksRef!.onReady();
    callbacksRef!.onPartial("Keep me safe");
    const flushPromise = controller.flushBeforeSubmit();
    assert.ok("then" in flushPromise);
    assert.equal(controller.getState().isSubmitFlushing, true);
    return { controller, flushPromise, getActiveReloadHolds: () => activeReloadHolds };
  };

  // 1. Esc (`cancel()`) cancels pending send and preserves text.
  const cEsc = createTestComposer("");
  const hEsc = await startInFlight(cEsc);
  hEsc.controller.cancel();
  assert.deepEqual(await hEsc.flushPromise, { status: "cancelled", flushedDeferredFinal: false, waited: true });
  assert.equal(cEsc.getValue(), "Keep me safe");
  assert.equal(hEsc.controller.getState().phase, "idle");
  assert.equal(hEsc.controller.getState().isSubmitFlushing, false);
  assert.equal(hEsc.getActiveReloadHolds(), 0);
  cEsc.cleanup();

  // 2. Clicking Mic (`start()`) cancels pending send, preserves text, and starts a new dictation session.
  const cMic = createTestComposer("");
  const hMic = await startInFlight(cMic);
  const restart = hMic.controller.start({ serverId: "srv-1", mode: "tap" });
  assert.deepEqual(await hMic.flushPromise, { status: "cancelled", flushedDeferredFinal: false, waited: true });
  await restart;
  assert.equal(cMic.getValue(), "Keep me safe");
  assert.equal(hMic.controller.getState().phase, "listening");
  assert.equal(hMic.controller.getState().isSubmitFlushing, false);
  hMic.controller.dispose("reset");
  cMic.cleanup();

  // 3. Manual textarea edit (`input` event) cancels pending send and preserves user edit.
  const cEdit = createTestComposer("");
  const hEdit = await startInFlight(cEdit);
  cEdit.setValue("Keep me safe!");
  cEdit.textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.deepEqual(await hEdit.flushPromise, { status: "cancelled", flushedDeferredFinal: false, waited: true });
  assert.equal(cEdit.getValue(), "Keep me safe!");
  assert.equal(hEdit.controller.getState().phase, "idle");
  assert.equal(hEdit.controller.getState().isSubmitFlushing, false);
  cEdit.cleanup();

  // 4. Manual live Markdown editor edit cancels pending send and preserves edit.
  const cLive = createLiveEditorComposer("");
  const hLive = await startInFlight(cLive);
  cLive.field.replaceRange({ from: 12, to: 12, text: " now", mode: "typing" });
  assert.deepEqual(await hLive.flushPromise, { status: "cancelled", flushedDeferredFinal: false, waited: true });
  assert.equal(cLive.field.getValue(), "Keep me safe now");
  assert.equal(hLive.controller.getState().isSubmitFlushing, false);
  cLive.cleanup();

  // 5. CJK IME compositionStart cancels pending send and preserves text.
  const cIme = createTestComposer("");
  const hIme = await startInFlight(cIme);
  hIme.controller.onCompositionStart();
  assert.deepEqual(await hIme.flushPromise, { status: "cancelled", flushedDeferredFinal: false, waited: true });
  assert.equal(cIme.getValue(), "Keep me safe");
  assert.equal(hIme.controller.getState().isSubmitFlushing, false);
  cIme.cleanup();

  // 6. Undo (`undo()`) during submit-flush cancels pending send and restores prior text.
  const cUndo = createTestComposer("");
  let cbsUndo: VoiceDictationTransportCallbacks | null = null;
  const ctrlUndo = new VoiceDictationController({
    transport: {
      connect: async (_params, cbs) => {
        cbsUndo = cbs;
        return { sendAudio: () => undefined, finish: () => new Promise<void>(() => undefined), abort: () => undefined };
      },
    },
    composer: cUndo.bridge,
    minRecordingMs: 0,
    onSessionComplete: () => undefined,
    acquireReloadHold: () => () => undefined,
    startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
  });
  await ctrlUndo.start({ serverId: "srv-1", mode: "tap" });
  cbsUndo!.onReady();
  cbsUndo!.onFinal("Undo me", 1);
  const flushUndo = ctrlUndo.flushBeforeSubmit();
  assert.ok("then" in flushUndo);
  assert.equal(ctrlUndo.getState().isSubmitFlushing, true);
  assert.equal(ctrlUndo.undo(), true);
  assert.deepEqual(await flushUndo, { status: "cancelled", flushedDeferredFinal: false, waited: true });
  assert.equal(cUndo.getValue(), "");
  assert.equal(ctrlUndo.getState().phase, "idle");
  assert.equal(ctrlUndo.getState().isSubmitFlushing, false);
  cUndo.cleanup();

  // 7. Channel switch / unmount (`dispose("reset")`) cancels pending send.
  const cReset = createTestComposer("");
  const hReset = await startInFlight(cReset);
  hReset.controller.dispose("reset");
  assert.deepEqual(await hReset.flushPromise, { status: "cancelled", flushedDeferredFinal: false, waited: true });
  assert.equal(hReset.controller.getState().phase, "idle");
  assert.equal(hReset.controller.getState().isSubmitFlushing, false);
  assert.equal(hReset.getActiveReloadHolds(), 0);
  cReset.cleanup();
});

test("Option A flushBeforeSubmit regressions: deferred late final keeps fallbackExpectedValue & outcome aligned, client.stop rejection settles cleanly, and runtime emits no intermediate listening+idle snapshot (#wg-live:#71)", async () => {
  // 1. Deferred late final collapsed during submit-flush must NOT falsely cancel submit,
  //    and deferred late final flushed at done must land before outcomeTracker.capture.
  for (const collapseBeforeDone of [true, false]) {
    const c = createTestComposer("");
    let cbs: VoiceDictationTransportCallbacks | null = null;
    let resolveFinish: (() => void) | null = null;
    const outcomes: VoiceDictationOutcomeReport[] = [];
    const ctrl = new VoiceDictationController({
      transport: {
        connect: async (_params, callbacks) => {
          cbs = callbacks;
          return {
            sendAudio: () => undefined,
            finish: async () => { await new Promise<void>((r) => { resolveFinish = r; }); },
            abort: () => { resolveFinish?.(); resolveFinish = null; },
          };
        },
      },
      composer: c.bridge,
      minRecordingMs: 0,
      onSessionComplete: () => undefined,
      onOutcomeReport: (r) => outcomes.push(r),
      acquireReloadHold: () => () => undefined,
      startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
    });
    await ctrl.start({ serverId: "srv-1", mode: "tap" });
    cbs!.onSessionMeta?.({ sessionId: collapseBeforeDone ? "jti_def_early" : "jti_def_done" });
    cbs!.onReady();
    cbs!.onSnapshot?.({ text: "hello wor", stableLen: 0 });
    // User selects part of the dictated span so an arriving tail snapshot is deferred.
    c.textarea.setSelectionRange(0, 5);

    const flushPromise = ctrl.flushBeforeSubmit();
    assert.ok("then" in flushPromise);
    await Promise.resolve();
    await Promise.resolve();

    // Tail arrives while selection overlaps -> deferred.
    cbs!.onSnapshot?.({ text: "hello world", stableLen: 11 });
    assert.equal(c.getValue(), "hello wor");

    if (collapseBeforeDone) {
      // User collapses selection (no text edit) before server done -> flushDeferredLateFinal updates fallbackExpectedValue.
      c.textarea.setSelectionRange(9, 9);
      c.textarea.dispatchEvent(new window.Event("mouseup", { bubbles: true }));
      assert.equal(c.getValue(), "hello world");
    }

    cbs!.onFinished();
    resolveFinish?.();
    resolveFinish = null;

    const res = await flushPromise;
    assert.equal(res.status, "ready", `collapseBeforeDone=${collapseBeforeDone} must not falsely cancel submit`);
    assert.equal(res.waited, true);
    assert.equal(res.flushedDeferredFinal, !collapseBeforeDone);
    assert.equal(c.getValue(), "hello world");
    ctrl.reportComposerSubmitted(c.getValue());
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0]?.clientMetrics.sentAsIs, true);
    c.cleanup();
  }

  // 2. Rejected mic.flushAndStop() during submit-flush settles cleanly without unhandled rejection.
  const cErr = createTestComposer("");
  let cbsErr: VoiceDictationTransportCallbacks | null = null;
  const ctrlErr = new VoiceDictationController({
    transport: {
      connect: async (_params, callbacks) => {
        cbsErr = callbacks;
        return { sendAudio: () => undefined, finish: async () => undefined, abort: () => undefined };
      },
    },
    composer: cErr.bridge,
    minRecordingMs: 0,
    onSessionComplete: () => undefined,
    acquireReloadHold: () => () => undefined,
    startMic: async () => ({
      flushAndStop: async () => { throw new Error("audio worklet closed"); },
      stopImmediately: () => undefined,
    }),
  });
  await ctrlErr.start({ serverId: "srv-1", mode: "tap" });
  cbsErr!.onReady();
  cbsErr!.onPartial("Still sends");
  const flushErr = ctrlErr.flushBeforeSubmit();
  assert.ok("then" in flushErr);
  assert.deepEqual(await flushErr, { status: "ready", flushedDeferredFinal: false, waited: true });
  assert.equal(ctrlErr.getState().phase, "idle");
  assert.equal(ctrlErr.getState().isSubmitFlushing, false);
  assert.equal(cErr.getValue(), "Still sends");
  cErr.cleanup();

  // 3. ComposerVoiceDictationRuntime.flushBeforeSubmit() emits no bogus intermediate { phase: "listening", gestureMode: "idle" } snapshot.
  const cRt = createTestComposer("");
  let cbsRt: VoiceDictationTransportCallbacks | null = null;
  let resolveRtFinish: (() => void) | null = null;
  const rt = new ComposerVoiceDictationRuntime({
    transport: {
      connect: async (_params, callbacks) => {
        cbsRt = callbacks;
        return {
          sendAudio: () => undefined,
          finish: async () => { await new Promise<void>((r) => { resolveRtFinish = r; }); },
          abort: () => { resolveRtFinish?.(); resolveRtFinish = null; },
        };
      },
    },
    minRecordingMs: 0,
    onSessionComplete: () => undefined,
    startMic: async () => ({ flushAndStop: async () => undefined, stopImmediately: () => undefined }),
  });
  rt.setBridge({
    getInput: () => cRt.bridge.getInput(),
    getValue: () => cRt.bridge.getValue(),
    syncComposerValue: (v, caret) => cRt.bridge.syncComposerValue(v, caret),
  });
  const snapshots: Array<{ phase: string; gestureMode: string; isSubmitFlushing: boolean }> = [];
  const unsub = rt.subscribe(() => {
    const s = rt.getSnapshot();
    snapshots.push({ phase: s.state.phase, gestureMode: s.gestureMode, isSubmitFlushing: s.state.isSubmitFlushing });
  });
  rt.handleClick({ serverId: "srv-1", ownerWindow: window });
  await Promise.resolve();
  await Promise.resolve();
  cbsRt!.onReady();
  cbsRt!.onPartial("Runtime check");
  snapshots.length = 0;

  const rtFlush = rt.flushBeforeSubmit();
  assert.ok("then" in rtFlush);
  assert.equal(
    snapshots.some((s) => s.phase === "listening" && s.gestureMode === "idle"),
    false,
    "must not emit bogus intermediate listening+idle snapshot before entering finishing+isSubmitFlushing",
  );
  assert.equal(rt.getSnapshot().state.phase, "finishing");
  assert.equal(rt.getSnapshot().state.isSubmitFlushing, true);
  assert.equal(rt.getSnapshot().gestureMode, "idle");

  cbsRt!.onFinished();
  resolveRtFinish?.();
  resolveRtFinish = null;
  assert.deepEqual(await rtFlush, { status: "ready", flushedDeferredFinal: false, waited: true });
  unsub();
  rt.dispose();
  cRt.cleanup();
});

test("controller propagates DictationMicError step and rawErrorName into session telemetry (#wg-live:#72)", async () => {
  const composer = createTestComposer("");
  const summaries: VoiceDictationSessionSummary[] = [];
  const controller = new VoiceDictationController({
    composer: composer.bridge,
    transport: {
      connect: async () => {
        throw new Error("transport must not connect before serial mic failure");
      },
    },
    startMic: async () => {
      throw new DictationMicError("failed", "worklet load failed", {
        step: "worklet_load",
        rawErrorName: "AbortError",
      });
    },
    parallelConnect: false,
    onSessionComplete: (summary) => summaries.push(summary),
  });

  await controller.start({ serverId: "srv-1", mode: "tap" });

  assert.equal(controller.getState().phase, "error");
  assert.equal(controller.getState().error?.code, "failed");
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]!.stoppedBy, "error");
  assert.equal(summaries[0]!.errorCode, "failed");
  assert.equal(summaries[0]!.micFailureStep, "worklet_load");
  assert.equal(summaries[0]!.rawErrorName, "AbortError");
  composer.cleanup();
});
