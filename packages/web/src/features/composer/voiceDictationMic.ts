// Browser / Electron microphone capture to 16 kHz PCM16 LE mono frames
// (#raft-feature-flag:#24). Uses a same-origin bundled AudioWorklet asset so
// CSP `script-src 'self'` passes on Web and Raft Desktop (`app://raft`) with
// zero Blob or data: URLs. Supports pre-warming a suspended AudioContext +
// worklet module on composer mount so clicking Mic attaches the worklet on the
// exact tick `getUserMedia` resolves without clipping the first word.
import voiceDictationWorkletUrl from "../../workers/voiceDictationPcm.worklet.ts?worker&url";
import {
  VOICE_DICTATION_CHUNK_SAMPLES,
  VOICE_DICTATION_SAMPLE_RATE,
  VOICE_DICTATION_WORKLET_PROCESSOR_NAME,
} from "./voiceDictationPcmMath";
import type { VoiceDictationAudioChunk } from "./voiceDictationPcmMath";
import type { VoiceDictationErrorCode } from "./voiceDictationTransport";

export { VOICE_DICTATION_WORKLET_PROCESSOR_NAME };
const FLUSH_TIMEOUT_MS = 150;

export type MicErrorCode = Extract<
  VoiceDictationErrorCode,
  "mic_permission" | "mic_busy" | "mic_none" | "mic_unsupported" | "failed"
>;

/** Map browser MediaDevices / AudioContext errors to stable dictation error codes. */
export function classifyMicError(error: unknown): MicErrorCode {
  const name = typeof error === "object" && error !== null && "name" in error
    ? String((error as { name?: unknown }).name ?? "")
    : "";
  switch (name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
    case "SecurityError":
      return "mic_permission";
    case "NotFoundError":
    case "DevicesNotFoundError":
    case "OverconstrainedError":
      return "mic_none";
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return "mic_busy";
    case "NotSupportedError":
      return "mic_unsupported";
    default:
      return "failed";
  }
}

export class VoiceDictationMicError extends Error {
  readonly code: MicErrorCode;

  constructor(code: MicErrorCode, message?: string, options?: { cause?: unknown }) {
    super(message ?? code, options);
    this.name = "VoiceDictationMicError";
    this.code = code;
  }
}

/**
 * Ensures the AudioWorklet URL is a real same-origin asset, never a `blob:` or
 * `data:` URL that `script-src 'self'` CSP would block in production.
 */
export function assertSameOriginWorkletUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || /^(?:blob|data|javascript):/i.test(trimmed)) {
    throw new VoiceDictationMicError(
      "mic_unsupported",
      `AudioWorklet asset URL must be same-origin, received: ${trimmed.slice(0, 24)}`,
    );
  }
  return trimmed;
}

export interface VoiceDictationMicCapture {
  /** Flush remaining samples from the worklet, then stop mic tracks and release AudioContext. */
  flushAndStop: () => Promise<void>;
  /** Stop mic tracks and release AudioContext immediately without waiting for flush. */
  stopImmediately: () => void;
}

export interface VoiceDictationMicEnvironment {
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  createAudioContext: (options?: AudioContextOptions) => AudioContext;
  createWorkletNode: (
    context: AudioContext,
    name: string,
    options?: AudioWorkletNodeOptions,
  ) => AudioWorkletNode;
  workletUrl?: string;
}

export interface StartVoiceDictationMicOptions {
  onChunk: (chunk: VoiceDictationAudioChunk) => void;
  /** Fired if the active mic track ends unexpectedly (unplugged mic / OS permission revoked). */
  onTrackEnded?: () => void;
  signal?: AbortSignal;
  chunkSamples?: number;
  env?: VoiceDictationMicEnvironment;
}

interface WorkletChunkMessage {
  type: "chunk";
  pcm16: ArrayBuffer;
  rms: number;
  sampleCount: number;
}

interface WorkletFlushedMessage {
  type: "flushed";
}

type WorkletMessage = WorkletChunkMessage | WorkletFlushedMessage;

interface WarmAudioEntry {
  envKey: VoiceDictationMicEnvironment | null;
  workletUrl: string;
  context: AudioContext;
  ready: Promise<void>;
  inUse: boolean;
}

let warmAudio: WarmAudioEntry | null = null;

function defaultMicEnvironment(): VoiceDictationMicEnvironment {
  const mediaDevices = (typeof window !== "undefined" ? window.navigator?.mediaDevices : undefined)
    ?? (typeof navigator !== "undefined" ? navigator.mediaDevices : undefined);
  const AudioContextCtor = typeof window !== "undefined"
    ? (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
    : undefined;
  if (typeof mediaDevices?.getUserMedia !== "function" || typeof AudioContextCtor !== "function") {
    throw new VoiceDictationMicError("mic_unsupported", "Microphone capture requires getUserMedia and AudioContext.");
  }
  return {
    getUserMedia: (constraints) => mediaDevices.getUserMedia(constraints),
    createAudioContext: (options) => new AudioContextCtor(options),
    createWorkletNode: (context, name, options) => new AudioWorkletNode(context, name, options),
    workletUrl: voiceDictationWorkletUrl,
  };
}

function createAudioContextWithFallback(env: VoiceDictationMicEnvironment): AudioContext {
  try {
    return env.createAudioContext({ sampleRate: VOICE_DICTATION_SAMPLE_RATE });
  } catch {
    return env.createAudioContext();
  }
}

function stopStreamTracks(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Best-effort hardware release.
    }
  }
}

function closeAudioContextSilently(context: AudioContext | null): void {
  if (!context || context.state === "closed") return;
  try {
    void context.close().catch(() => undefined);
  } catch {
    // Best-effort release.
  }
}

/**
 * Pre-warm a suspended `AudioContext` and load the bundled PCM `AudioWorklet`
 * module on composer mount. Requests zero microphone permission and fails
 * silently so click-time capture can always fall back cleanly.
 */
export function prewarmVoiceDictationMic(env?: VoiceDictationMicEnvironment): Promise<void> {
  const envKey = env ?? null;
  let resolvedEnv: VoiceDictationMicEnvironment;
  let workletUrl: string;
  try {
    resolvedEnv = env ?? defaultMicEnvironment();
    workletUrl = assertSameOriginWorkletUrl(resolvedEnv.workletUrl ?? voiceDictationWorkletUrl);
  } catch {
    return Promise.resolve();
  }

  if (
    warmAudio
    && warmAudio.envKey === envKey
    && warmAudio.workletUrl === workletUrl
    && warmAudio.context.state !== "closed"
  ) {
    return warmAudio.ready;
  }

  if (warmAudio && !warmAudio.inUse) {
    closeAudioContextSilently(warmAudio.context);
    warmAudio = null;
  }

  let context: AudioContext;
  try {
    context = createAudioContextWithFallback(resolvedEnv);
  } catch {
    return Promise.resolve();
  }

  if (!context.audioWorklet || typeof context.audioWorklet.addModule !== "function") {
    closeAudioContextSilently(context);
    return Promise.resolve();
  }

  let entry: WarmAudioEntry;
  const ready = Promise.resolve()
    .then(() => context.audioWorklet.addModule(workletUrl))
    .then(() => undefined)
    .catch(() => {
      if (warmAudio === entry) warmAudio = null;
      closeAudioContextSilently(context);
    });

  entry = {
    envKey,
    workletUrl,
    context,
    ready,
    inUse: false,
  };
  warmAudio = entry;
  return ready;
}

/** Test-only helper: release any cached pre-warmed `AudioContext`. */
export function __resetPrewarmedVoiceDictationMicForTest(): void {
  if (warmAudio) {
    closeAudioContextSilently(warmAudio.context);
    warmAudio = null;
  }
}

export async function startVoiceDictationMicCapture(
  options: StartVoiceDictationMicOptions,
): Promise<VoiceDictationMicCapture> {
  const envKey = options.env ?? null;
  const env = options.env ?? defaultMicEnvironment();
  const workletUrl = assertSameOriginWorkletUrl(env.workletUrl ?? voiceDictationWorkletUrl);

  if (options.signal?.aborted) {
    throw new VoiceDictationMicError("failed", "Capture aborted before start.");
  }

  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  let claimedWarm: WarmAudioEntry | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let silentGain: GainNode | null = null;
  let tornDown = false;
  let flushing = false;
  let resolveFlush: (() => void) | null = null;

  const releaseContext = () => {
    const warm = claimedWarm;
    claimedWarm = null;
    if (warm) {
      warm.inUse = false;
      if (warm.context.state === "running" && typeof warm.context.suspend === "function") {
        void warm.context.suspend().catch(() => {
          if (warmAudio === warm) warmAudio = null;
          closeAudioContextSilently(warm.context);
        });
      }
      return;
    }
    closeAudioContextSilently(context);
  };

  const cleanupGraph = () => {
    if (tornDown) return;
    tornDown = true;
    resolveFlush?.();
    resolveFlush = null;

    for (const track of stream?.getAudioTracks() ?? []) {
      track.removeEventListener("ended", handleTrackEnded);
    }
    if (workletNode) {
      workletNode.port.onmessage = null;
      try { workletNode.port.postMessage({ type: "stop" }); } catch { /* ignore */ }
      try { workletNode.disconnect(); } catch { /* ignore */ }
    }
    if (sourceNode) {
      try { sourceNode.disconnect(); } catch { /* ignore */ }
    }
    if (silentGain) {
      try { silentGain.disconnect(); } catch { /* ignore */ }
    }
    stopStreamTracks(stream);
    releaseContext();
  };

  const handleTrackEnded = () => {
    if (tornDown || flushing) return;
    cleanupGraph();
    options.onTrackEnded?.();
  };

  // Start getUserMedia synchronously inside the user gesture while preparing
  // (or resuming the pre-warmed) AudioContext + AudioWorklet in parallel so
  // worklet attachment has zero sequential wait once the mic stream opens.
  const streamPromise = env.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  let setupError: unknown = null;
  let workletReady: Promise<void> | null = null;
  let resumePromise: Promise<void> | null = null;

  if (
    warmAudio
    && warmAudio.envKey === envKey
    && warmAudio.workletUrl === workletUrl
    && !warmAudio.inUse
    && warmAudio.context.state !== "closed"
  ) {
    claimedWarm = warmAudio;
    claimedWarm.inUse = true;
    context = claimedWarm.context;
    workletReady = claimedWarm.ready;
    if (context.state === "suspended" && typeof context.resume === "function") {
      resumePromise = context.resume().catch(() => undefined);
    }
  } else {
    try {
      context = createAudioContextWithFallback(env);
      if (!context.audioWorklet || typeof context.audioWorklet.addModule !== "function") {
        setupError = new VoiceDictationMicError("mic_unsupported", "AudioWorklet is unavailable in this context.");
      } else {
        workletReady = context.audioWorklet.addModule(workletUrl);
        // Prevent unhandled rejection if getUserMedia rejects before we await workletReady.
        workletReady.catch(() => undefined);
      }
    } catch (error) {
      setupError = error;
    }
  }

  try {
    stream = await streamPromise;
  } catch (error) {
    cleanupGraph();
    throw new VoiceDictationMicError(classifyMicError(error), undefined, { cause: error });
  }

  if (options.signal?.aborted) {
    cleanupGraph();
    throw new VoiceDictationMicError("failed", "Capture aborted after mic acquisition.");
  }

  try {
    if (setupError !== null) {
      throw setupError;
    }
    if (!context) {
      throw new VoiceDictationMicError("mic_unsupported", "AudioContext is unavailable.");
    }
    if (workletReady) {
      await workletReady;
    }
    // If a pre-warmed module failed asynchronously and cleared the cache, fall back cleanly.
    if (claimedWarm && (warmAudio !== claimedWarm || context.state === "closed")) {
      claimedWarm.inUse = false;
      claimedWarm = null;
      context = createAudioContextWithFallback(env);
      if (!context.audioWorklet || typeof context.audioWorklet.addModule !== "function") {
        throw new VoiceDictationMicError("mic_unsupported", "AudioWorklet is unavailable in this context.");
      }
      await context.audioWorklet.addModule(workletUrl);
    }
    if (resumePromise) {
      await resumePromise;
    }
    if (context.state === "suspended") {
      await context.resume();
    }
    if (options.signal?.aborted) {
      cleanupGraph();
      throw new VoiceDictationMicError("failed", "Capture aborted while initializing AudioWorklet.");
    }

    sourceNode = context.createMediaStreamSource(stream);
    workletNode = env.createWorkletNode(context, VOICE_DICTATION_WORKLET_PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      processorOptions: {
        targetSampleRate: VOICE_DICTATION_SAMPLE_RATE,
        chunkSamples: options.chunkSamples ?? VOICE_DICTATION_CHUNK_SAMPLES,
      },
    });

    // Connect through a zero-gain sink so Chromium/WebKit always schedule the
    // AudioWorklet render quantum without echoing microphone audio to speakers.
    silentGain = context.createGain();
    silentGain.gain.value = 0;

    workletNode.port.onmessage = (event: MessageEvent<WorkletMessage>) => {
      if (tornDown) return;
      const data = event.data;
      if (!data) return;
      if (data.type === "chunk" && data.pcm16 instanceof ArrayBuffer) {
        options.onChunk({
          pcm16: data.pcm16,
          rms: typeof data.rms === "number" ? data.rms : 0,
          sampleCount: typeof data.sampleCount === "number" ? data.sampleCount : data.pcm16.byteLength / 2,
        });
      } else if (data.type === "flushed") {
        resolveFlush?.();
        resolveFlush = null;
      }
    };

    sourceNode.connect(workletNode);
    workletNode.connect(silentGain);
    silentGain.connect(context.destination);

    for (const track of stream.getAudioTracks()) {
      track.addEventListener("ended", handleTrackEnded);
    }
  } catch (error) {
    cleanupGraph();
    if (error instanceof VoiceDictationMicError) throw error;
    throw new VoiceDictationMicError(classifyMicError(error), undefined, { cause: error });
  }

  return {
    flushAndStop: async () => {
      if (tornDown) return;
      flushing = true;
      const node = workletNode;
      if (node) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            resolveFlush = null;
            resolve();
          }, FLUSH_TIMEOUT_MS);
          resolveFlush = () => {
            clearTimeout(timer);
            resolve();
          };
          try {
            node.port.postMessage({ type: "flush" });
          } catch {
            clearTimeout(timer);
            resolveFlush = null;
            resolve();
          }
        });
      }
      cleanupGraph();
    },
    stopImmediately: () => {
      cleanupGraph();
    },
  };
}
