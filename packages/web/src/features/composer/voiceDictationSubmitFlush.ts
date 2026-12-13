// Conditional short tail-flush contract for Submit during active voice dictation (#wg-live:#71):
// - Non-listening phases (`idle`, `error`, `starting`, `finishing`) and settled `listening`
//   stay 0 ms synchronous WYSIWYG (zero microtask delay, zero spinner).
// - Active `listening` (`micReady === true`) triggers a bounded <= 700 ms tail flush ONLY when
//   unfinalized text, recent speech (`rms >= 0.022` within 800 ms), or a recent transcript
//   update (within 600 ms) indicates trailing words are still in flight.
import type { DictationSessionHandle, VoiceDictationPhase } from "./voiceDictationSessionHandle";

/** Hard upper bound (ms) for waiting on raw tail words after Submit during active dictation. */
export const SUBMIT_FLUSH_MAX_WAIT_MS = 700;
/** Raw normalized PCM RMS threshold for recent speech (above `HALO_RMS_NOISE_FLOOR = 0.015`). */
export const SUBMIT_FLUSH_SPEECH_RMS_THRESHOLD = 0.022;
/** Window (ms) after recent speech (`rms >= 0.022`) considered still in-flight on Submit. */
export const SUBMIT_FLUSH_RECENT_SPEECH_MS = 800;
/** Window (ms) after a text-changing transcript update considered still in-flight on Submit. */
export const SUBMIT_FLUSH_RECENT_TRANSCRIPT_MS = 600;

export type VoiceDictationSubmitFlushOutcome = "ready" | "cancelled";

export interface VoiceDictationSubmitResult {
  readonly status: VoiceDictationSubmitFlushOutcome;
  /** True when a selection-deferred late final was flushed into the composer field. */
  readonly flushedDeferredFinal: boolean;
  /** True when Submit waited on an asynchronous short tail flush. */
  readonly waited: boolean;
}

export const SYNC_SUBMIT_CANCELLED_RESULT: VoiceDictationSubmitResult = Object.freeze({
  status: "cancelled",
  flushedDeferredFinal: false,
  waited: false,
});

export function syncSubmitReadyResult(flushedDeferredFinal: boolean): VoiceDictationSubmitResult {
  return { status: "ready", flushedDeferredFinal, waited: false };
}

export interface ShouldSubmitFlushInput {
  readonly phase: VoiceDictationPhase;
  readonly micReady: boolean;
  readonly hasProvisional: boolean;
  readonly lastSpeechAtMs: number | null;
  readonly lastTranscriptAtMs: number | null;
  readonly nowMs: number;
}

/** True when a raw AudioWorklet normalized PCM RMS reading represents real speech (above noise floor). */
export function isSpeechRmsAboveSubmitFlushThreshold(rms: number): boolean {
  return Number.isFinite(rms) && rms >= SUBMIT_FLUSH_SPEECH_RMS_THRESHOLD;
}

/** Pure Option A predicate: whether Submit should wait briefly (<= 700 ms) for trailing ASR words. */
export function shouldFlushDictationOnSubmit(input: ShouldSubmitFlushInput): boolean {
  if (input.phase !== "listening" || !input.micReady) return false;
  if (input.hasProvisional) return true;
  if (
    input.lastSpeechAtMs !== null
    && Math.max(0, input.nowMs - input.lastSpeechAtMs) <= SUBMIT_FLUSH_RECENT_SPEECH_MS
  ) {
    return true;
  }
  if (
    input.lastTranscriptAtMs !== null
    && Math.max(0, input.nowMs - input.lastTranscriptAtMs) <= SUBMIT_FLUSH_RECENT_TRANSCRIPT_MS
  ) {
    return true;
  }
  return false;
}

export interface PendingSubmitFlush {
  readonly session: DictationSessionHandle;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (result: VoiceDictationSubmitResult) => void;
  readonly promise: Promise<VoiceDictationSubmitResult>;
}

/** Tracks at most one in-flight submit tail-flush and its hard 700 ms timeout cap. */
export class VoiceDictationSubmitFlushCoordinator {
  private pending: PendingSubmitFlush | null = null;
  private readonly maxWaitMs: number;

  constructor(maxWaitMs = SUBMIT_FLUSH_MAX_WAIT_MS) {
    this.maxWaitMs = maxWaitMs;
  }

  get isActive(): boolean {
    return this.pending !== null;
  }

  isForSession(session: DictationSessionHandle): boolean {
    return this.pending?.session === session;
  }

  begin(session: DictationSessionHandle, onTimeout: () => void): Promise<VoiceDictationSubmitResult> {
    let resolve!: (result: VoiceDictationSubmitResult) => void;
    const promise = new Promise<VoiceDictationSubmitResult>((res) => {
      resolve = res;
    });
    const timer = setTimeout(() => {
      if (this.pending?.session === session) onTimeout();
    }, this.maxWaitMs);
    this.pending = { session, timer, resolve, promise };
    return promise;
  }

  execute(input: {
    phase: VoiceDictationPhase;
    activeSession: DictationSessionHandle | null;
    shouldFlush: boolean;
    disposeSyncActive: () => void;
    flushAndDiscardBackground: () => boolean;
    startStopFlush: (session: DictationSessionHandle) => void;
    onTimeout: (session: DictationSessionHandle) => void;
  }): VoiceDictationSubmitResult | Promise<VoiceDictationSubmitResult> {
    if (this.pending !== null) return SYNC_SUBMIT_CANCELLED_RESULT;
    if (!input.shouldFlush || !input.activeSession) {
      if (input.phase === "starting" || input.phase === "listening") {
        input.disposeSyncActive();
        return syncSubmitReadyResult(false);
      }
      return syncSubmitReadyResult(input.flushAndDiscardBackground());
    }
    const session = input.activeSession;
    const promise = this.begin(session, () => input.onTimeout(session));
    input.startStopFlush(session);
    return promise;
  }

  take(session?: DictationSessionHandle): PendingSubmitFlush | null {
    if (!this.pending) return null;
    if (session !== undefined && this.pending.session !== session) return null;
    const taken = this.pending;
    this.pending = null;
    clearTimeout(taken.timer);
    return taken;
  }

  cancel(
    abortBackground: ((session: DictationSessionHandle) => void) | null,
  ): boolean {
    const taken = this.take();
    if (!taken) return false;
    abortBackground?.(taken.session);
    taken.resolve({ status: "cancelled", flushedDeferredFinal: false, waited: true });
    return true;
  }

  finishEarly(
    session: DictationSessionHandle,
    hooks: {
      hasDiverged: (session: DictationSessionHandle) => boolean;
      abortCancelled: (session: DictationSessionHandle) => void;
      flushDeferred: () => boolean;
      discardSubmitted: () => void;
    },
  ): void {
    const taken = this.take(session);
    if (!taken) return;
    if (hooks.hasDiverged(session)) {
      hooks.abortCancelled(session);
      taken.resolve({ status: "cancelled", flushedDeferredFinal: false, waited: true });
      return;
    }
    const flushedDeferredFinal = hooks.flushDeferred();
    hooks.discardSubmitted();
    taken.resolve({ status: "ready", flushedDeferredFinal, waited: true });
  }

  resolveSettled(
    pending: PendingSubmitFlush,
    hooks: {
      hasDiverged: (session: DictationSessionHandle) => boolean;
      flushDeferred: () => boolean;
      clearUndo: () => void;
      preFlushedDeferred?: boolean;
      preCheckedDiverged?: boolean;
    },
  ): void {
    if (hooks.preCheckedDiverged ?? hooks.hasDiverged(pending.session)) {
      pending.resolve({ status: "cancelled", flushedDeferredFinal: false, waited: true });
      return;
    }
    const flushedDeferredFinal = hooks.preFlushedDeferred ?? hooks.flushDeferred();
    hooks.clearUndo();
    pending.resolve({ status: "ready", flushedDeferredFinal, waited: true });
  }
}
