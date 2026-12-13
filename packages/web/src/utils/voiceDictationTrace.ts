/**
 * slock.composer.voice_dictation_session — per-session timing, pause, and
 * pre-ready audio buffer telemetry for composer voice dictation
 * (#raft-feature-flag:#24). One event per ended session (both tap and hold
 * modes) so Kirby and InNOut can measure real post-speech stop delays,
 * mid-sentence vs between-final pauses, startup/finishing latency, and whether
 * any pre-ready PCM chunks were lost before `ready`.
 *
 * Fields (bounded route identifiers, closed sets, and whole numbers ONLY;
 * NEVER any transcript text, channel/server/user IDs, or audio payload):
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
 *   session_seq                  1-based dictation attempt counter in this tab/page load (1 = first)
 *   engine_preloaded             boolean: true when dictation engine chunk was already loaded before press
 *   engine_load_ms               press -> dictation controller start (0 when preloaded, null on chunk failure)
 *   mic_warmed                   boolean: true when capture reused the idle-prewarmed AudioContext/AudioWorklet, null if unknown/unstarted
 *   mic_start_ms                 start click -> mic capture live, null if failed before live
 *   connect_mode                 "parallel" | "serial" | null (#wg-live:#57)
 *   mic_failed_after_connect     boolean: true when getUserMedia failed after concurrent connect already launched (#wg-live:#57)
 *   permit_ms                    POST /api/voice/dictation/permits round-trip (incl. silent retries/fallbacks), null if unstarted/aborted
 *   ws_open_ms                   permit settled -> winning WebSocket `onopen`, null if socket never opened
 *   ready_wait_ms                winning WebSocket `onopen` -> `{ deck: "ready" }`, null if never reached
 *   connect_ms                   start click -> transport `ready`, null if never reached
 *   first_partial_ms             start click -> first non-empty speech text, null if none
 *   finishing_ms                 stop click -> background finish settled, null if not finished
 *   stream_url_source            server-issued route label (`^[a-z0-9_]{1,32}$`), or `"unknown"` when missing/invalid
 *   used_fallback                boolean: true when pre-ready dialing switched to `fallbackUrl` (#raft-feature-flag:#36)
 *   audio_codec                  "pcm16" | "opus" negotiated for the stream, null if never reached ready
 *   wire_audio_bytes             total binary audio bytes sent over the WebSocket or HTTP upload, whole non-neg integer
 *   transport                    "ws" | "http_fallback" (#wg-live:#42)
 *   fallback_reason              "connect_failed" | "mid_stream_drop" | "stop_timeout" | "manual_retry" | null
 *   fallback_attempt             "auto" | "network_back" | "manual" | null
 *   fallback_result              "ok" | "failed" | "expired" | "discarded_user_edited" | null
 *   release_to_text_ms           release/stop -> fallback text arrived, whole non-neg ms or null
 *   buffered_ms                  locally retained utterance audio duration in ms, whole non-neg ms or null
 *   error_code                   VoiceDictationErrorCode when stopped_by = error, else null
 *   mic_failure_step             "getUserMedia" | "worklet_load" | "audio_graph" | null (mic errors only, #wg-live:#72)
 *   raw_error_name               sanitized short DOM/JS error name (e.g. "NotReadableError", "AbortError") when stopped_by = error, else null (#wg-live:#72)
 *   client_scheme                app (Raft Desktop) / https / http / other
 */

import { normalizeVoiceStreamUrlSource } from "@botiverse/raft-shared";
import {
  VOICE_DICTATION_FALLBACK_ATTEMPTS,
  VOICE_DICTATION_FALLBACK_REASONS,
  VOICE_DICTATION_FALLBACK_RESULTS,
  VOICE_DICTATION_TRANSPORTS,
} from "@botiverse/raft-shared/src/voiceDictationPolicy";
import type {
  VoiceDictationAudioCodec,
  VoiceDictationFallbackAttempt,
  VoiceDictationFallbackReason,
  VoiceDictationFallbackResult,
  VoiceDictationTransportKind,
} from "@botiverse/raft-shared/src/voiceDictationPolicy";
import type { VoiceDictationErrorCode } from "../features/composer/voiceDictationTransport";
import { directPutClientScheme } from "./directPutFailureTrace";
import { emitWebEvent } from "./webAuthTrace";
import type { WebEventName } from "./webAuthTrace";

export type {
  VoiceDictationAudioCodec,
  VoiceDictationFallbackAttempt,
  VoiceDictationFallbackReason,
  VoiceDictationFallbackResult,
  VoiceDictationTransportKind,
};

/** Narrowed from the registry: dropping the name there stops this compiling. */
type VoiceDictationSessionEventName = Extract<WebEventName, "slock.composer.voice_dictation_session">;

const VOICE_DICTATION_SESSION: VoiceDictationSessionEventName = "slock.composer.voice_dictation_session";

type VoiceDictationSessionEmitter = (
  name: VoiceDictationSessionEventName,
  attrs: Record<string, unknown>,
) => void;

let emitter: VoiceDictationSessionEmitter = emitWebEvent;
let tabSessionSeq = 0;

/** Allocate the next 1-based dictation attempt sequence number for this tab/page load. */
export function nextVoiceDictationSessionSeq(): number {
  tabSessionSeq += 1;
  return tabSessionSeq;
}

/** Test seam: reset the per-tab dictation sequence counter between tests. */
export function __resetVoiceDictationSessionSeqForTest(): void {
  tabSessionSeq = 0;
}

/** Test seam: observe emissions without coupling to the trace pipeline. */
export function __setVoiceDictationTraceEmitterForTest(
  next: VoiceDictationSessionEmitter | null,
): void {
  emitter = next ?? emitWebEvent;
}

export const VOICE_DICTATION_CONNECT_MODES = ["parallel", "serial"] as const;
export type VoiceDictationConnectMode = (typeof VOICE_DICTATION_CONNECT_MODES)[number];
export const VOICE_DICTATION_MIC_FAILURE_STEPS = ["getUserMedia", "worklet_load", "audio_graph"] as const;
export type VoiceDictationMicFailureStep = (typeof VOICE_DICTATION_MIC_FAILURE_STEPS)[number];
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
  sessionSeq?: number | null;
  enginePreloaded?: boolean | null;
  engineLoadMs?: number | null;
  micWarmed?: boolean | null;
  micStartMs: number | null;
  connectMode?: VoiceDictationConnectMode | null;
  micFailedAfterConnect?: boolean;
  permitMs?: number | null;
  wsOpenMs?: number | null;
  readyWaitMs?: number | null;
  connectMs: number | null;
  firstPartialMs?: number | null;
  finishingMs: number | null;
  streamUrlSource?: string | null;
  usedFallback?: boolean;
  audioCodec?: VoiceDictationAudioCodec | null;
  wireAudioBytes?: number;
  transport?: VoiceDictationTransportKind;
  fallbackReason?: VoiceDictationFallbackReason | null;
  fallbackAttempt?: VoiceDictationFallbackAttempt | null;
  fallbackResult?: VoiceDictationFallbackResult | null;
  releaseToTextMs?: number | null;
  bufferedMs?: number | null;
  errorCode: VoiceDictationErrorCode | null;
  micFailureStep?: VoiceDictationMicFailureStep | null;
  rawErrorName?: string | null;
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

function nullablePositiveInt(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return rounded >= 1 ? rounded : null;
}

function nullableBool(value: boolean | null | undefined): boolean | null {
  return typeof value === "boolean" ? value : null;
}

const CONNECT_MODE_SET: ReadonlySet<string> = new Set(VOICE_DICTATION_CONNECT_MODES);
const MIC_FAILURE_STEP_SET: ReadonlySet<string> = new Set(VOICE_DICTATION_MIC_FAILURE_STEPS);
const RAW_ERROR_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const TRANSPORT_SET: ReadonlySet<string> = new Set(VOICE_DICTATION_TRANSPORTS);
const FALLBACK_REASON_SET: ReadonlySet<string> = new Set(VOICE_DICTATION_FALLBACK_REASONS);
const FALLBACK_ATTEMPT_SET: ReadonlySet<string> = new Set(VOICE_DICTATION_FALLBACK_ATTEMPTS);
const FALLBACK_RESULT_SET: ReadonlySet<string> = new Set(VOICE_DICTATION_FALLBACK_RESULTS);

function nullableAudioCodec(value: VoiceDictationAudioCodec | null | undefined): VoiceDictationAudioCodec | null {
  return value === "opus" || value === "pcm16" ? value : null;
}

function normalizeTransport(value: VoiceDictationTransportKind | null | undefined): VoiceDictationTransportKind {
  return typeof value === "string" && TRANSPORT_SET.has(value) ? (value as VoiceDictationTransportKind) : "ws";
}

function nullableClosedToken<T extends string>(value: T | null | undefined, allowed: ReadonlySet<string>): T | null {
  return typeof value === "string" && allowed.has(value) ? value : null;
}

function nullableRawErrorName(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return RAW_ERROR_NAME_RE.test(trimmed) ? trimmed : null;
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
    session_seq: nullablePositiveInt(summary.sessionSeq),
    engine_preloaded: nullableBool(summary.enginePreloaded),
    engine_load_ms: nullableWholeMs(summary.engineLoadMs ?? null),
    mic_warmed: nullableBool(summary.micWarmed),
    mic_start_ms: nullableWholeMs(summary.micStartMs),
    connect_mode: nullableClosedToken(summary.connectMode, CONNECT_MODE_SET),
    mic_failed_after_connect: summary.micFailedAfterConnect === true,
    permit_ms: nullableWholeMs(summary.permitMs ?? null),
    ws_open_ms: nullableWholeMs(summary.wsOpenMs ?? null),
    ready_wait_ms: nullableWholeMs(summary.readyWaitMs ?? null),
    connect_ms: nullableWholeMs(summary.connectMs),
    first_partial_ms: nullableWholeMs(summary.firstPartialMs ?? null),
    finishing_ms: nullableWholeMs(summary.finishingMs),
    stream_url_source: normalizeVoiceStreamUrlSource(summary.streamUrlSource),
    used_fallback: summary.usedFallback === true,
    audio_codec: nullableAudioCodec(summary.audioCodec),
    wire_audio_bytes: wholeNonNeg(summary.wireAudioBytes ?? 0),
    transport: normalizeTransport(summary.transport),
    fallback_reason: nullableClosedToken(summary.fallbackReason, FALLBACK_REASON_SET),
    fallback_attempt: nullableClosedToken(summary.fallbackAttempt, FALLBACK_ATTEMPT_SET),
    fallback_result: nullableClosedToken(summary.fallbackResult, FALLBACK_RESULT_SET),
    release_to_text_ms: nullableWholeMs(summary.releaseToTextMs ?? null),
    buffered_ms: nullableWholeMs(summary.bufferedMs ?? null),
    error_code: summary.stoppedBy === "error" ? (summary.errorCode ?? "failed") : null,
    mic_failure_step: summary.stoppedBy === "error"
      ? nullableClosedToken(summary.micFailureStep, MIC_FAILURE_STEP_SET)
      : null,
    raw_error_name: summary.stoppedBy === "error"
      ? nullableRawErrorName(summary.rawErrorName)
      : null,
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
