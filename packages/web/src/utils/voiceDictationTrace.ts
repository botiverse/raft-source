/**
 * slock.composer.voice_dictation_session — per-session timing, pause, and
 * pre-ready audio buffer telemetry for composer voice dictation
 * (#raft-feature-flag:#24). One event per ended session (both tap and hold
 * modes) so Kirby and InNOut can measure real post-speech stop delays,
 * mid-sentence vs between-final pauses, startup/finishing latency, and whether
 * any pre-ready PCM chunks were lost before `ready`.
 *
 * Fields (closed sets and whole numbers ONLY; NEVER any transcript text,
 * channel/server/user IDs, or audio payload):
 *   mode                         tap | hold
 *   stopped_by                   button | esc | blur | error | server | submit | reset
 *   duration_ms                  session start to user stop (or end), whole ms
 *   utterances                   count of non-empty finalized utterances
 *   finals_count                 total `final` frames received
 *   stop_after_final_ms          last `final` before stop -> stop click, null if none
 *   stop_after_last_partial_ms   last speech activity (`partial` or `final`) before stop -> stop click, null if none
 *   max_midsentence_gap_ms       longest gap between consecutive `partial`s inside one open utterance, null if < 2
 *   max_gap_between_finals_ms    longest gap from a `final` to the next utterance's first `partial` (or `final`), null if < 2
 *   pre_ready_chunks_queued      100 ms PCM chunks buffered before `ready`
 *   pre_ready_chunks_sent        buffered pre-ready chunks flushed to the socket on `ready`
 *   mic_start_ms                 start click -> mic capture live, null if failed before live
 *   connect_ms                   start click -> transport `ready`, null if never reached
 *   finishing_ms                 stop click -> background finish settled, null if not finished
 *   error_code                   VoiceDictationErrorCode when stopped_by = error, else null
 *   client_scheme                app (Raft Desktop) / https / http / other
 */

import type { VoiceStreamUrlSource } from "@botiverse/raft-shared";
import type { VoiceDictationErrorCode } from "../features/composer/voiceDictationTransport";
import { directPutClientScheme } from "./directPutFailureTrace";
import { emitWebEvent } from "./webAuthTrace";
import type { WebEventName } from "./webAuthTrace";

/** Narrowed from the registry: dropping the name there stops this compiling. */
type VoiceDictationSessionEventName = Extract<WebEventName, "slock.composer.voice_dictation_session">;

const VOICE_DICTATION_SESSION: VoiceDictationSessionEventName = "slock.composer.voice_dictation_session";

type VoiceDictationSessionEmitter = (
  name: VoiceDictationSessionEventName,
  attrs: Record<string, unknown>,
) => void;

let emitter: VoiceDictationSessionEmitter = emitWebEvent;

/** Test seam: observe emissions without coupling to the trace pipeline. */
export function __setVoiceDictationTraceEmitterForTest(
  next: VoiceDictationSessionEmitter | null,
): void {
  emitter = next ?? emitWebEvent;
}

export type VoiceDictationSessionMode = "tap" | "hold";
export type VoiceDictationStopReason = "button" | "esc" | "blur" | "error" | "server" | "submit" | "reset";

export type VoiceDictationSessionSummary = Readonly<{
  mode: VoiceDictationSessionMode;
  stoppedBy: VoiceDictationStopReason;
  durationMs: number;
  utterances: number;
  finalsCount: number;
  stopAfterFinalMs: number | null;
  stopAfterLastPartialMs: number | null;
  maxMidSentenceGapMs: number | null;
  maxGapBetweenFinalsMs: number | null;
  preReadyChunksQueued: number;
  preReadyChunksSent: number;
  micStartMs: number | null;
  connectMs: number | null;
  firstPartialMs?: number | null;
  finishingMs: number | null;
  streamUrlSource?: VoiceStreamUrlSource | null;
  errorCode: VoiceDictationErrorCode | null;
}>;

function currentProtocol(): string | undefined {
  try {
    return globalThis.location?.protocol;
  } catch {
    return undefined;
  }
}

function wholeNonNeg(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function nullableWholeMs(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.max(0, Math.round(value));
}

export function voiceDictationSessionAttrs(
  summary: VoiceDictationSessionSummary,
): Record<string, unknown> {
  return {
    mode: summary.mode,
    stopped_by: summary.stoppedBy,
    duration_ms: wholeNonNeg(summary.durationMs),
    utterances: wholeNonNeg(summary.utterances),
    finals_count: wholeNonNeg(summary.finalsCount),
    stop_after_final_ms: nullableWholeMs(summary.stopAfterFinalMs),
    stop_after_last_partial_ms: nullableWholeMs(summary.stopAfterLastPartialMs),
    max_midsentence_gap_ms: nullableWholeMs(summary.maxMidSentenceGapMs),
    max_gap_between_finals_ms: nullableWholeMs(summary.maxGapBetweenFinalsMs),
    pre_ready_chunks_queued: wholeNonNeg(summary.preReadyChunksQueued),
    pre_ready_chunks_sent: wholeNonNeg(summary.preReadyChunksSent),
    mic_start_ms: nullableWholeMs(summary.micStartMs),
    connect_ms: nullableWholeMs(summary.connectMs),
    first_partial_ms: nullableWholeMs(summary.firstPartialMs ?? null),
    finishing_ms: nullableWholeMs(summary.finishingMs),
    stream_url_source: summary.streamUrlSource ?? null,
    error_code: summary.stoppedBy === "error" ? (summary.errorCode ?? "failed") : null,
    client_scheme: directPutClientScheme(currentProtocol()),
  };
}

export function reportVoiceDictationSession(summary: VoiceDictationSessionSummary): void {
  try {
    emitter(VOICE_DICTATION_SESSION, voiceDictationSessionAttrs(summary));
  } catch {
    // Telemetry must never break dictation or the composer.
  }
}
