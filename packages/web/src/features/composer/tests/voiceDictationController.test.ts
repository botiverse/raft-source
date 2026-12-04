import assert from "node:assert/strict";
import { vi } from "vitest";
import "../../../../tests/helpers/domSetup";
import type { VoiceDictationSessionSummary } from "../../../utils/voiceDictationTrace";
import {
  MAX_PRE_READY_CHUNKS,
  STOP_POST_ROLL_MS,
  VoiceDictationController,
} from "../voiceDictationController";
import type { VoiceDictationOutcomeReport } from "../voiceDictationOutcome";
import type {
  StartVoiceDictationMicOptions,
  VoiceDictationMicCapture,
} from "../voiceDictationMic";
import type {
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
  // Non-blocking stop: foreground immediately returns to idle synchronously.
  assert.equal(controller.getState().phase, "idle");
  assert.equal(controller.getState().audioLevel, 0);

  await stopPromise;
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

  // Overflow (101st chunk before ready): fail closed with connection_lost instead of dropping head.
  await controller.start({ serverId: "srv-1" });
  for (let i = 0; i < MAX_PRE_READY_CHUNKS + 1; i += 1) {
    micCallbacks!.onChunk({ pcm16: new ArrayBuffer(3200), rms: 0.05, sampleCount: 1600 });
  }
  assert.equal(controller.getState().phase, "error");
  assert.deepEqual(controller.getState().error, { code: "connection_lost" });
  assert.equal(summaries[1]!.stoppedBy, "error");
  assert.equal(summaries[1]!.errorCode, "connection_lost");
  assert.equal(summaries[1]!.preReadyChunksQueued, MAX_PRE_READY_CHUNKS);
  assert.equal(summaries[1]!.preReadyChunksSent, 0);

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
  assert.equal(controller.getState().phase, "idle", "button returns to idle immediately");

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
  assert.equal(controller.getState().phase, "idle");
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
  assert.equal(controller.getState().phase, "idle", "no blocking finishing phase");
  await Promise.resolve();

  callbacksRef!.onRefined?.({ scope: "utterance", id: 2, text: "不对，改四点。", raw: "不对改四点" });
  assert.equal(composer.getValue(), "Notes: 三点开会。不对，改四点。");
  callbacksRef!.onRefined?.({ scope: "session", text: "四点开会。", raw: "呃三点开会不对改四点" });
  assert.equal(composer.getValue(), "Notes: 四点开会。");
  assert.equal(composer.textarea.selectionEnd, "Notes: 四点开会。".length);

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
    micStartMs: 120,
    connectMs: 600,
    firstPartialMs: 1_100,
    finishingMs: 950,
    streamUrlSource: null,
    errorCode: null,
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

  const { VoiceDictationMicError } = await import("../voiceDictationMic");
  const controller = new VoiceDictationController({
    transport: {
      connect: async () => {
        transportCalled = true;
        throw new Error("should not be called");
      },
    },
    composer: composer.bridge,
    stopPostRollMs: 0,
    onSessionComplete: (summary) => summaries.push(summary),
    acquireReloadHold: () => {
      holdCount += 1;
      return () => { holdCount -= 1; };
    },
    startMic: async () => {
      throw new VoiceDictationMicError("mic_permission");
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

test("waitForPendingFinal: WYSIWYG immediate submit when already stopped, vs stop+flush+<=1s drain when mic is still active", async () => {
  const createHarness = (
    composer: ReturnType<typeof createTestComposer>,
    options: { submitFinalWaitMs?: number; stopPostRollMs?: number } = {},
  ) => {
    let callbacksRef: VoiceDictationTransportCallbacks | null = null;
    let resolveFinish: (() => void) | null = null;
    let finishCount = 0;
    let abortCount = 0;
    let flushAndStopCount = 0;
    let stopImmediatelyCount = 0;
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
      submitFinalWaitMs: options.submitFinalWaitMs ?? 60,
      stopPostRollMs: options.stopPostRollMs ?? 300,
      onSessionComplete: () => undefined,
      onOutcomeReport: (report) => outcomes.push(report),
      acquireReloadHold: () => () => undefined,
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
    };
  };

  // Case A: post-stop with composing underline + in-flight background refine -> Send returns null immediately (WYSIWYG),
  // aborts post-roll/mic/transport, clears provisionalRange, marks sentBeforeRefineDone, and drops late refine.
  const c1 = createTestComposer("");
  const h1 = createHarness(c1);
  await h1.controller.start({ serverId: "srv-1", mode: "tap" });
  h1.callbacks().onSessionMeta?.({ sessionId: "jti_bg_submit" });
  h1.callbacks().onReady();
  h1.callbacks().onSnapshot?.({ text: "Please ship", stableLen: 0 });
  assert.deepEqual(h1.controller.getState().provisionalRange, { start: 0, end: 11 });

  const stop1 = h1.controller.stop("button");
  assert.equal(h1.controller.getState().phase, "idle");
  assert.deepEqual(h1.controller.getState().provisionalRange, { start: 0, end: 11 }, "underline stays visible while refining");

  assert.equal(h1.controller.waitForPendingFinal(), null, "already-stopped submit must never block (WYSIWYG)");
  assert.equal(h1.controller.getState().awaitingSubmitFinal, false);
  h1.controller.discardBackgroundFinish("submitted");
  h1.controller.reportComposerSubmitted(c1.getValue());
  await stop1;

  assert.equal(h1.controller.getState().provisionalRange, null, "submit clears composing underline");
  assert.equal(c1.getValue(), "Please ship");
  assert.ok(h1.getStopImmediatelyCount() >= 1, "post-roll mic stopped immediately on submit");
  assert.equal(h1.outcomes[0]?.clientMetrics.sentBeforeRefineDone, true);

  // Late refine after submit must be ignored completely.
  c1.setValue("");
  h1.callbacks().onSnapshot?.({ text: "Please ship it on Friday.", stableLen: 25, refined: true });
  assert.equal(c1.getValue(), "");
  c1.cleanup();

  // Case B: Send while mic is still actively listening -> immediately stops & flushes (skipping 300ms post-roll),
  // deduplicates concurrent submit, applies raw trailing word live, and resolves immediately on settled snapshot.
  const c2 = createTestComposer("");
  const h2 = createHarness(c2, { submitFinalWaitMs: 500, stopPostRollMs: 300 });
  await h2.controller.start({ serverId: "srv-1", mode: "tap" });
  h2.callbacks().onSessionMeta?.({ sessionId: "jti_active_submit_settled" });
  h2.callbacks().onReady();
  h2.callbacks().onSnapshot?.({ text: "你可以拿一下我的日", stableLen: 0 });

  const wait2 = h2.controller.waitForPendingFinal();
  assert.ok(wait2 instanceof Promise, "active-mic submit waits for trailing words");
  assert.equal(h2.controller.getState().phase, "idle", "mic returns to idle immediately");
  assert.equal(h2.controller.getState().awaitingSubmitFinal, true);
  assert.equal(h2.controller.waitForPendingFinal(), false, "concurrent submit deduplicates while waiting");
  // Wait a microtask tick for flushAndStop + finish() (must skip 300ms post-roll).
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h2.getFlushAndStopCount(), 1, "active-mic submit skips 300ms button post-roll and flushes immediately");
  assert.equal(h2.getFinishCount(), 1, "transport.finish() sent immediately after flush");

  // Raw trailing word snapshot arrives before refine completes -> written to box live, still waiting for settled/done/timeout.
  h2.callbacks().onSnapshot?.({ text: "你可以拿一下我的日志", stableLen: 0 });
  assert.equal(c2.getValue(), "你可以拿一下我的日志");
  assert.equal(h2.controller.getState().awaitingSubmitFinal, true);

  // Settled snapshot arrives -> resolves submit wait immediately with full text.
  h2.callbacks().onSnapshot?.({ text: "你可以拿一下我的日志。", stableLen: 11, refined: true });
  assert.equal(await wait2, true);
  assert.equal(h2.controller.getState().awaitingSubmitFinal, false);
  h2.controller.discardBackgroundFinish("submitted");
  h2.controller.reportComposerSubmitted(c2.getValue());
  assert.equal(c2.getValue(), "你可以拿一下我的日志。");
  assert.equal(h2.controller.getState().provisionalRange, null);
  c2.cleanup();

  // Case C: Active-mic submit hits <=1s timeout while refine is still running -> still sends with raw trailing word applied!
  const c3 = createTestComposer("");
  const h3 = createHarness(c3, { submitFinalWaitMs: 35, stopPostRollMs: 300 });
  await h3.controller.start({ serverId: "srv-1", mode: "tap" });
  h3.callbacks().onReady();
  h3.callbacks().onSnapshot?.({ text: "你可以拿一下我的日", stableLen: 0 });

  const wait3 = h3.controller.waitForPendingFinal();
  assert.ok(wait3 instanceof Promise);
  await Promise.resolve();
  await Promise.resolve();
  h3.callbacks().onSnapshot?.({ text: "你可以拿一下我的日志", stableLen: 0 });
  assert.equal(await wait3, true, "timeout proceeds to submit with raw trailing word intact");
  assert.equal(c3.getValue(), "你可以拿一下我的日志");
  h3.controller.discardBackgroundFinish("submitted");
  assert.equal(h3.controller.getState().provisionalRange, null);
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

    // 1. Normal button stop: returns to idle immediately, keeps capturing for STOP_POST_ROLL_MS (300 ms), then flushes & sends stop.
    await controller.start({ serverId: "srv-1" });
    callbacksRef!.onReady();
    onChunkRef!({ pcm16: new ArrayBuffer(3200), rms: 0.1, sampleCount: 1600 });

    const stop1 = controller.stop("button");
    assert.equal(controller.getState().phase, "idle");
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
