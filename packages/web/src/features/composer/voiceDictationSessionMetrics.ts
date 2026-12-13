// Pure per-session pause, timing, and pre-ready audio buffer accumulator for
// composer voice dictation (#raft-feature-flag:#24). Zero transcript text is
// stored or emitted.
import type {
  VoiceDictationAudioCodec,
  VoiceDictationConnectMode,
  VoiceDictationFallbackAttempt,
  VoiceDictationFallbackReason,
  VoiceDictationFallbackResult,
  VoiceDictationMicFailureStep,
  VoiceDictationSessionMode,
  VoiceDictationSessionSummary,
  VoiceDictationStopReason,
  VoiceDictationTransportKind,
} from "../../utils/voiceDictationTrace";
import type {
  VoiceDictationConnectStageTimings,
  VoiceDictationErrorCode,
} from "./voiceDictationTransport";

export interface VoiceDictationSessionMetrics {
  mode: VoiceDictationSessionMode;
  sessionSeq: number;
  enginePreloaded: boolean;
  engineLoadMs: number;
  micWarmed: boolean | null;
  startedAt: number;
  micReadyAt: number | null;
  connectMode: VoiceDictationConnectMode | null;
  micFailedAfterConnect: boolean;
  micFailureStep: VoiceDictationMicFailureStep | null;
  rawErrorName: string | null;
  permitMs: number | null;
  wsOpenMs: number | null;
  readyWaitMs: number | null;
  connectedAt: number | null;
  firstPartialAt: number | null;
  streamUrlSource: string | null;
  usedFallback: boolean;
  audioCodec: VoiceDictationAudioCodec | null;
  wireAudioBytes: number;
  transport: VoiceDictationTransportKind;
  fallbackReason: VoiceDictationFallbackReason | null;
  fallbackAttempt: VoiceDictationFallbackAttempt | null;
  fallbackResult: VoiceDictationFallbackResult | null;
  releaseToTextMs: number | null;
  bufferedMs: number | null;
  stopRequestedAt: number | null;
  stoppedBy: VoiceDictationStopReason | null;
  durationMs: number | null;
  stopAfterFinalMs: number | null;
  stopAfterLastPartialMs: number | null;
  utterances: number;
  finalsCount: number;
  utteranceActive: boolean;
  lastUtterancePartialAt: number | null;
  lastFinalAt: number | null;
  lastSpeechAt: number | null;
  maxMidSentenceGapMs: number | null;
  maxGapBetweenFinalsMs: number | null;
  preReadyChunksQueued: number;
  preReadyChunksSent: number;
  lastSnapshotStableLen: number;
  emitted: boolean;
}

function maxNullable(current: number | null, candidate: number): number {
  const nonNeg = Math.max(0, candidate);
  return current === null ? nonNeg : Math.max(current, nonNeg);
}

export function createVoiceDictationSessionMetrics(
  mode: VoiceDictationSessionMode,
  startedAt: number,
  options?: {
    sessionSeq?: number;
    enginePreloaded?: boolean;
    engineLoadMs?: number;
  },
): VoiceDictationSessionMetrics {
  const enginePreloaded = options?.enginePreloaded ?? true;
  const engineLoadMs = enginePreloaded ? 0 : Math.max(0, options?.engineLoadMs ?? 0);
  return {
    mode,
    sessionSeq: options?.sessionSeq ?? 1,
    enginePreloaded,
    engineLoadMs,
    micWarmed: null,
    startedAt,
    micReadyAt: null,
    connectMode: null,
    micFailedAfterConnect: false,
    micFailureStep: null,
    rawErrorName: null,
    permitMs: null,
    wsOpenMs: null,
    readyWaitMs: null,
    connectedAt: null,
    firstPartialAt: null,
    streamUrlSource: null,
    usedFallback: false,
    audioCodec: null,
    wireAudioBytes: 0,
    transport: "ws",
    fallbackReason: null,
    fallbackAttempt: null,
    fallbackResult: null,
    releaseToTextMs: null,
    bufferedMs: null,
    stopRequestedAt: null,
    stoppedBy: null,
    durationMs: null,
    stopAfterFinalMs: null,
    stopAfterLastPartialMs: null,
    utterances: 0,
    finalsCount: 0,
    utteranceActive: false,
    lastUtterancePartialAt: null,
    lastFinalAt: null,
    lastSpeechAt: null,
    maxMidSentenceGapMs: null,
    maxGapBetweenFinalsMs: null,
    preReadyChunksQueued: 0,
    preReadyChunksSent: 0,
    lastSnapshotStableLen: 0,
    emitted: false,
  };
}

export function recordConnectStageTimings(
  metrics: VoiceDictationSessionMetrics,
  timings: VoiceDictationConnectStageTimings,
): void {
  if (timings.permitMs !== undefined) metrics.permitMs = timings.permitMs;
  if (timings.wsOpenMs !== undefined) metrics.wsOpenMs = timings.wsOpenMs;
  if (timings.readyWaitMs !== undefined) metrics.readyWaitMs = timings.readyWaitMs;
}

export function recordPartialSessionMetrics(
  metrics: VoiceDictationSessionMetrics,
  text: string,
  timestampMs: number,
  isActiveSession: boolean,
): void {
  if (text.trim().length > 0 && metrics.firstPartialAt === null) {
    metrics.firstPartialAt = timestampMs;
  }
  if (!isActiveSession || text.trim().length === 0) return;
  if (!metrics.utteranceActive) {
    if (metrics.lastFinalAt !== null) {
      metrics.maxGapBetweenFinalsMs = maxNullable(
        metrics.maxGapBetweenFinalsMs,
        timestampMs - metrics.lastFinalAt,
      );
    }
    metrics.utteranceActive = true;
  } else if (metrics.lastUtterancePartialAt !== null) {
    metrics.maxMidSentenceGapMs = maxNullable(
      metrics.maxMidSentenceGapMs,
      timestampMs - metrics.lastUtterancePartialAt,
    );
  }
  metrics.lastUtterancePartialAt = timestampMs;
  metrics.lastSpeechAt = timestampMs;
}

export function recordFinalSessionMetrics(
  metrics: VoiceDictationSessionMetrics,
  text: string,
  timestampMs: number,
  isActiveSession: boolean,
): void {
  metrics.finalsCount += 1;
  const nonEmpty = text.trim().length > 0;
  if (nonEmpty) {
    metrics.utterances += 1;
    if (metrics.firstPartialAt === null) {
      metrics.firstPartialAt = timestampMs;
    }
  }
  if (!isActiveSession) return;
  if (nonEmpty) {
    if (!metrics.utteranceActive && metrics.lastFinalAt !== null) {
      metrics.maxGapBetweenFinalsMs = maxNullable(
        metrics.maxGapBetweenFinalsMs,
        timestampMs - metrics.lastFinalAt,
      );
    }
    metrics.lastSpeechAt = timestampMs;
  }
  metrics.utteranceActive = false;
  metrics.lastUtterancePartialAt = null;
  metrics.lastFinalAt = timestampMs;
}

/** Record zero-text pause/utterance telemetry from a `v: 2` `{ deck: "text" }` snapshot. */
export function recordSnapshotSessionMetrics(
  metrics: VoiceDictationSessionMetrics,
  text: string,
  stableLen: number,
  refined: boolean,
  timestampMs: number,
  isActiveSession: boolean,
): void {
  if (refined) return;
  const clampedStable = Math.max(0, Math.min(stableLen, text.length));
  const hasPartialTail = clampedStable < text.length;
  if (!hasPartialTail && text.trim().length > 0 && clampedStable > metrics.lastSnapshotStableLen) {
    metrics.lastSnapshotStableLen = clampedStable;
    recordFinalSessionMetrics(metrics, text, timestampMs, isActiveSession);
    return;
  }
  if (hasPartialTail) {
    if (clampedStable > metrics.lastSnapshotStableLen) {
      metrics.lastSnapshotStableLen = clampedStable;
      recordFinalSessionMetrics(metrics, text.slice(0, clampedStable), timestampMs, isActiveSession);
    }
    recordPartialSessionMetrics(metrics, text.slice(clampedStable), timestampMs, isActiveSession);
  }
}

export function freezeStopSessionMetrics(
  metrics: VoiceDictationSessionMetrics,
  stoppedBy: VoiceDictationStopReason,
  stopAtMs: number,
): void {
  if (metrics.stopRequestedAt !== null) return;
  metrics.stopRequestedAt = stopAtMs;
  metrics.stoppedBy = stoppedBy;
  metrics.durationMs = Math.max(0, stopAtMs - metrics.startedAt);
  metrics.stopAfterFinalMs = metrics.lastFinalAt !== null
    ? Math.max(0, stopAtMs - metrics.lastFinalAt)
    : null;
  metrics.stopAfterLastPartialMs = metrics.lastSpeechAt !== null
    ? Math.max(0, stopAtMs - metrics.lastSpeechAt)
    : null;
}

export function buildVoiceDictationSessionSummary(
  metrics: VoiceDictationSessionMetrics,
  stoppedBy: VoiceDictationStopReason,
  finishingMs: number | null,
  errorCode: VoiceDictationErrorCode | null,
  nowMs: number,
): VoiceDictationSessionSummary | null {
  if (metrics.emitted) return null;
  metrics.emitted = true;
  const endAt = metrics.stopRequestedAt ?? nowMs;
  const durationMs = metrics.durationMs ?? Math.max(0, endAt - metrics.startedAt);
  return {
    mode: metrics.mode,
    stoppedBy,
    durationMs,
    utterances: metrics.utterances,
    finalsCount: metrics.finalsCount,
    stopAfterFinalMs: metrics.stopAfterFinalMs,
    stopAfterLastPartialMs: metrics.stopAfterLastPartialMs,
    maxMidSentenceGapMs: metrics.maxMidSentenceGapMs,
    maxGapBetweenFinalsMs: metrics.maxGapBetweenFinalsMs,
    preReadyChunksQueued: metrics.preReadyChunksQueued,
    preReadyChunksSent: metrics.preReadyChunksSent,
    sessionSeq: metrics.sessionSeq,
    enginePreloaded: metrics.enginePreloaded,
    engineLoadMs: metrics.engineLoadMs,
    micWarmed: metrics.micWarmed,
    micStartMs: metrics.micReadyAt !== null ? Math.max(0, metrics.micReadyAt - metrics.startedAt) : null,
    connectMode: metrics.connectMode,
    micFailedAfterConnect: metrics.micFailedAfterConnect,
    permitMs: metrics.permitMs,
    wsOpenMs: metrics.wsOpenMs,
    readyWaitMs: metrics.readyWaitMs,
    connectMs: metrics.connectedAt !== null ? Math.max(0, metrics.connectedAt - metrics.startedAt) : null,
    firstPartialMs: metrics.firstPartialAt !== null ? Math.max(0, metrics.firstPartialAt - metrics.startedAt) : null,
    finishingMs,
    streamUrlSource: metrics.streamUrlSource,
    usedFallback: metrics.usedFallback,
    audioCodec: metrics.audioCodec,
    wireAudioBytes: metrics.wireAudioBytes,
    transport: metrics.transport,
    fallbackReason: metrics.fallbackReason,
    fallbackAttempt: metrics.fallbackAttempt,
    fallbackResult: metrics.fallbackResult,
    releaseToTextMs: metrics.releaseToTextMs,
    bufferedMs: metrics.bufferedMs,
    errorCode,
    micFailureStep: metrics.micFailureStep,
    rawErrorName: metrics.rawErrorName,
  };
}
