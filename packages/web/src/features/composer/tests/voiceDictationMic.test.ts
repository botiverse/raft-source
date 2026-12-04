import assert from "node:assert/strict";
import {
  __resetPrewarmedVoiceDictationMicForTest,
  assertSameOriginWorkletUrl,
  classifyMicError,
  prewarmVoiceDictationMic,
  startVoiceDictationMicCapture,
  VOICE_DICTATION_WORKLET_PROCESSOR_NAME,
  VoiceDictationMicError,
} from "../voiceDictationMic";
import type { VoiceDictationMicEnvironment } from "../voiceDictationMic";
import type { VoiceDictationAudioChunk } from "../voiceDictationPcmMath";

class FakeTrack {
  stopped = false;
  private listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, fn: () => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: () => void) {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type: string) {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }

  stop() {
    this.stopped = true;
  }
}

function createFakeEnv(options: {
  workletUrl?: string;
  getUserMedia?: () => Promise<MediaStream>;
  onWorkletPostMessage?: (data: unknown, emitToMain: (msg: unknown) => void) => void;
} = {}) {
  const track = new FakeTrack();
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;

  const addedModules: string[] = [];
  let contextState: AudioContextState = "suspended";
  let contextCreatedCount = 0;
  let contextClosed = false;
  let contextResumed = false;
  let contextSuspendedCount = 0;
  let getUserMediaCount = 0;
  let disconnectedCount = 0;
  let workletPortOnMessage: ((event: MessageEvent) => void) | null = null;
  let workletName = "";

  const emitToMain = (data: unknown) => {
    workletPortOnMessage?.({ data } as MessageEvent);
  };

  const port = {
    set onmessage(fn: ((event: MessageEvent) => void) | null) {
      workletPortOnMessage = fn;
    },
    get onmessage() {
      return workletPortOnMessage;
    },
    postMessage: (data: unknown) => {
      options.onWorkletPostMessage?.(data, emitToMain);
    },
  };

  const makeNode = () => ({
    connect: () => undefined,
    disconnect: () => { disconnectedCount += 1; },
    gain: { value: 1 },
    port,
  });

  const env: VoiceDictationMicEnvironment = {
    workletUrl: options.workletUrl ?? "/assets/voiceDictationPcm.worklet-abc12345.js",
    getUserMedia: async () => {
      getUserMediaCount += 1;
      return options.getUserMedia ? options.getUserMedia() : stream;
    },
    createAudioContext: () => {
      contextCreatedCount += 1;
      return ({
        get state() { return contextState; },
        destination: {},
        audioWorklet: {
          addModule: async (url: string) => {
            addedModules.push(url);
          },
        },
        resume: async () => {
          contextResumed = true;
          contextState = "running";
        },
        suspend: async () => {
          contextSuspendedCount += 1;
          contextState = "suspended";
        },
        close: async () => {
          contextClosed = true;
          contextState = "closed";
        },
        createMediaStreamSource: () => makeNode(),
        createGain: () => makeNode(),
      }) as unknown as AudioContext;
    },
    createWorkletNode: (_ctx, name) => {
      workletName = name;
      return makeNode() as unknown as AudioWorkletNode;
    },
  };

  return {
    env,
    track,
    addedModules,
    emitToMain,
    get workletName() { return workletName; },
    get contextCreatedCount() { return contextCreatedCount; },
    get contextClosed() { return contextClosed; },
    get contextResumed() { return contextResumed; },
    get contextSuspendedCount() { return contextSuspendedCount; },
    get getUserMediaCount() { return getUserMediaCount; },
    get disconnectedCount() { return disconnectedCount; },
  };
}

test("classifyMicError maps standard browser MediaDevices DOMExceptions cleanly", () => {
  assert.equal(classifyMicError({ name: "NotAllowedError" }), "mic_permission");
  assert.equal(classifyMicError({ name: "PermissionDeniedError" }), "mic_permission");
  assert.equal(classifyMicError({ name: "SecurityError" }), "mic_permission");
  assert.equal(classifyMicError({ name: "NotFoundError" }), "mic_none");
  assert.equal(classifyMicError({ name: "OverconstrainedError" }), "mic_none");
  assert.equal(classifyMicError({ name: "NotReadableError" }), "mic_busy");
  assert.equal(classifyMicError({ name: "TrackStartError" }), "mic_busy");
  assert.equal(classifyMicError({ name: "AbortError" }), "mic_busy");
  assert.equal(classifyMicError({ name: "NotSupportedError" }), "mic_unsupported");
  assert.equal(classifyMicError(new Error("boom")), "failed");
});

test("assertSameOriginWorkletUrl accepts same-origin asset URLs and rejects blob:/data: URLs", () => {
  assert.equal(
    assertSameOriginWorkletUrl("/assets/voiceDictationPcm.worklet-12345678.js"),
    "/assets/voiceDictationPcm.worklet-12345678.js",
  );
  assert.throws(
    () => assertSameOriginWorkletUrl("blob:https://app.raft.build/uuid"),
    (err: unknown) => err instanceof VoiceDictationMicError && err.code === "mic_unsupported",
  );
  assert.throws(
    () => assertSameOriginWorkletUrl("data:text/javascript;base64,abc"),
    (err: unknown) => err instanceof VoiceDictationMicError && err.code === "mic_unsupported",
  );
});

test("startVoiceDictationMicCapture streams PCM chunks, flushes trailing audio, and releases hardware", async () => {
  const received: VoiceDictationAudioChunk[] = [];
  const fake = createFakeEnv({
    onWorkletPostMessage: (data, emitToMain) => {
      if ((data as { type?: string })?.type === "flush") {
        emitToMain({ type: "chunk", pcm16: new ArrayBuffer(64), rms: 0.2, sampleCount: 32 });
        emitToMain({ type: "flushed" });
      }
    },
  });

  const capture = await startVoiceDictationMicCapture({
    env: fake.env,
    onChunk: (chunk) => received.push(chunk),
  });

  assert.deepEqual(fake.addedModules, ["/assets/voiceDictationPcm.worklet-abc12345.js"]);
  assert.equal(fake.workletName, VOICE_DICTATION_WORKLET_PROCESSOR_NAME);
  assert.equal(fake.contextResumed, true);

  fake.emitToMain({ type: "chunk", pcm16: new ArrayBuffer(3200), rms: 0.4, sampleCount: 1600 });
  assert.equal(received.length, 1);
  assert.equal(received[0]!.sampleCount, 1600);

  await capture.flushAndStop();
  assert.equal(received.length, 2);
  assert.equal(received[1]!.sampleCount, 32);
  assert.equal(fake.track.stopped, true);
  assert.equal(fake.contextClosed, true);
  assert.ok(fake.disconnectedCount >= 3);
});

test("aborts cleanly during async getUserMedia without leaking microphone tracks", async () => {
  const abort = new AbortController();
  const track = new FakeTrack();
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;

  const fake = createFakeEnv({
    getUserMedia: async () => {
      abort.abort();
      return stream;
    },
  });

  await assert.rejects(
    () => startVoiceDictationMicCapture({ env: fake.env, signal: abort.signal, onChunk: () => undefined }),
    (err: unknown) => err instanceof VoiceDictationMicError && err.code === "failed",
  );
  assert.equal(track.stopped, true);
});

test("fires onTrackEnded and tears down graph when the active microphone track stops externally", async () => {
  let endedCount = 0;
  const fake = createFakeEnv();

  await startVoiceDictationMicCapture({
    env: fake.env,
    onChunk: () => undefined,
    onTrackEnded: () => { endedCount += 1; },
  });

  fake.track.emit("ended");
  assert.equal(endedCount, 1);
  assert.equal(fake.track.stopped, true);
  assert.equal(fake.contextClosed, true);
});

test("prewarmVoiceDictationMic loads AudioWorklet once without mic permission and reuses the warmed AudioContext across captures", async () => {
  try {
    const fake = createFakeEnv();
    await prewarmVoiceDictationMic(fake.env);
    assert.equal(fake.getUserMediaCount, 0, "prewarm must never request mic permission");
    assert.equal(fake.contextCreatedCount, 1);
    assert.deepEqual(fake.addedModules, ["/assets/voiceDictationPcm.worklet-abc12345.js"]);

    // Idempotent second prewarm reuses the same AudioContext.
    await prewarmVoiceDictationMic(fake.env);
    assert.equal(fake.contextCreatedCount, 1);
    assert.equal(fake.addedModules.length, 1);

    // First capture reuses warmed context with zero extra addModule calls and suspends on stop.
    const posted: unknown[] = [];
    const fakeWithLog = createFakeEnv({
      onWorkletPostMessage: (data) => posted.push(data),
    });
    __resetPrewarmedVoiceDictationMicForTest();
    await prewarmVoiceDictationMic(fakeWithLog.env);
    const cap1 = await startVoiceDictationMicCapture({ env: fakeWithLog.env, onChunk: () => undefined });
    assert.equal(fakeWithLog.getUserMediaCount, 1);
    assert.equal(fakeWithLog.contextCreatedCount, 1);
    assert.equal(fakeWithLog.addedModules.length, 1);
    assert.equal(fakeWithLog.contextResumed, true);
    cap1.stopImmediately();
    assert.equal(fakeWithLog.track.stopped, true);
    assert.equal(fakeWithLog.contextClosed, false);
    assert.equal(fakeWithLog.contextSuspendedCount, 1);
    assert.deepEqual(posted, [{ type: "stop" }]);

    // Second capture reuses the suspended warm context cleanly too.
    const cap2 = await startVoiceDictationMicCapture({ env: fakeWithLog.env, onChunk: () => undefined });
    assert.equal(fakeWithLog.contextCreatedCount, 1);
    assert.equal(fakeWithLog.addedModules.length, 1);
    cap2.stopImmediately();
    assert.equal(fakeWithLog.contextSuspendedCount, 2);
    assert.deepEqual(posted, [{ type: "stop" }, { type: "stop" }]);
  } finally {
    __resetPrewarmedVoiceDictationMicForTest();
  }
});
