// Lightweight shared types for composer voice dictation (#raft-feature-flag:#24,
// #wg-live:#50). Kept free of any runtime `@holtjs/live/dictation` imports so
// startup composer shells pay 0 KB for the dictation engine.
import type { VoiceDictationQuota as SharedVoiceDictationQuota } from "@botiverse/raft-shared";
import type { ResolvedVoiceDictationClientPolicy } from "@botiverse/raft-shared/src/voiceDictationPolicy";
import type { VoiceDictationAudioCodec } from "../../utils/voiceDictationTrace";

export type { VoiceDictationAudioCodec };

export interface VoiceDictationQuota extends SharedVoiceDictationQuota {
  /** Quota unit: `"permits"` (v1 legacy) or `"seconds"` (v2 holt-live metering). Defaults to `"permits"`. */
  unit?: "permits" | "seconds";
}

export const VOICE_DICTATION_ERROR_CODES = [
  "disabled",
  "http_fallback_disabled",
  "invalid_request",
  "quota_exceeded",
  "session_limit_reached",
  "busy",
  "rate_limited",
  "unavailable",
  "duration_exceeded",
  "too_large",
  "mic_permission",
  "mic_busy",
  "mic_none",
  "mic_unsupported",
  "mic_ended",
  "mic_silent",
  "connection_lost",
  "timeout",
  "failed",
] as const;

export type VoiceDictationErrorCode = (typeof VOICE_DICTATION_ERROR_CODES)[number];

export interface VoiceDictationError {
  code: VoiceDictationErrorCode;
  retryAfterSeconds?: number;
  quota?: Pick<VoiceDictationQuota, "used" | "limit" | "resetsAt" | "unit">;
  message?: string;
}

export type VoiceDictationRefineMode = false | "utterance" | "session" | "both";
export type VoiceDictationStartMode = "tap" | "hold";

export type VoiceDictationRefinedEvent =
  | { scope: "utterance"; id: number; text: string; raw: string }
  | { scope: "session"; text: string; raw: string };

/** Whole-session transcript snapshot emitted on `v: 2` streams (`{ deck: "text" }`). */
export interface VoiceDictationSnapshotEvent {
  text: string;
  /** Length of the confirmed prefix in UTF-16 code units (`0 <= stableLen <= text.length`). */
  stableLen: number;
  /** True when only an LLM refine changed the snapshot (never new ASR speech). */
  refined?: boolean;
}

/** Non-blocking informational notice in the composer (e.g. preferred mic fell back to system default). */
export type VoiceDictationInfoNotice = {
  readonly kind: "mic_fallback_to_default";
};

/** Remaining-duration countdown notice in the final 60 s before session or daily quota cap (#wg-live:#46). */
export type VoiceDictationDurationCapReason = "quota" | "session_limit";

export interface VoiceDictationDurationWarning {
  readonly remainingSeconds: number;
  readonly maxDurationSeconds: number;
  readonly capReason: VoiceDictationDurationCapReason;
}

/** Weak-network HTTP whole-utterance fallback banner state (#wg-live:#50). */
export type VoiceDictationFallbackNotice =
  | {
      readonly status: "uploading_slow";
      readonly bufferedMs: number;
      readonly expiresAtMs: number | null;
    }
  | {
      readonly status: "retry_available";
      readonly bufferedMs: number;
      readonly expiresAtMs: number;
      readonly retrying: boolean;
    };

export interface VoiceDictationAudioChunk {
  pcm16: ArrayBuffer;
  rms: number;
  sampleCount: number;
}

export interface VoiceDictationMicCapture {
  flushAndStop: () => Promise<void>;
  stopImmediately: () => void;
  readonly reusedWarmContext?: boolean;
}

export interface StartVoiceDictationMicOptions {
  onChunk: (chunk: VoiceDictationAudioChunk) => void;
  onTrackEnded?: () => void;
  signal?: AbortSignal;
  chunkSamples?: number;
  workletUrl?: string;
  deviceId?: string;
  audioConstraints?: MediaTrackConstraints;
}

export interface VoiceDictationStartParams {
  /** Active Server ID (carried via X-Server-Id). */
  serverId: string;
  /** Current conversation identifier (channel, DM, thread, or task conversation). */
  channelId?: string;
  sampleRate: 16000;
  /** Two-letter ISO-639-1 hint (e.g. "zh", "en"); omitted for auto-detect. */
  language?: string;
  /** Two-stage holt-live transcript refinement mode (`"both"` by default). */
  refine?: VoiceDictationRefineMode;
  /** Gesture mode sent on `v: 2` `{ deck: "start" }` (`"hold"` vs `"tap"`, or Option A Promise). */
  mode?: VoiceDictationStartMode | Promise<VoiceDictationStartMode>;
  /** Optional read-only composer text before the caret (<= 500 code points; #wg-call:#9). */
  draftBefore?: string;
  /** Optional read-only composer text after the caret/selection (<= 200 code points; #wg-call:#19). */
  draftAfter?: string;
  /** Optional local recent/frequent contact hints strictly scoped to `serverId` (#wg-call:#9). */
  contactHints?: readonly string[];
  signal: AbortSignal;
}

export interface VoiceDictationSessionMeta {
  sessionId?: string;
  traceId?: string;
  streamUrlSource?: string;
  usedFallback?: boolean;
  audioCodec?: VoiceDictationAudioCodec;
  transport?: "ws" | "http_fallback";
  maxDurationSeconds?: number;
  capReason?: VoiceDictationDurationCapReason;
}

export interface VoiceDictationConnectStageTimings {
  /** Duration of POST /api/voice/dictation/permits (incl. silent retries/fallbacks), in ms. */
  permitMs?: number | null;
  /** Duration from starting WebSocket dial after permit to winning socket `onopen`, in ms. */
  wsOpenMs?: number | null;
  /** Duration from winning socket `onopen` to receiving `{ deck: "ready" }`, in ms. */
  readyWaitMs?: number | null;
}

export interface VoiceDictationTransportCallbacks {
  onReady: () => void;
  onSessionMeta?: (meta: VoiceDictationSessionMeta) => void;
  onConnectTimings?: (timings: VoiceDictationConnectStageTimings) => void;
  onClientPolicy?: (policy: ResolvedVoiceDictationClientPolicy) => void;
  onWireAudioSent?: (bytes: number) => void;
  onPartial: (text: string) => void;
  onFinal: (text: string, id?: number) => void;
  onRefined?: (event: VoiceDictationRefinedEvent) => void;
  onSnapshot?: (snapshot: VoiceDictationSnapshotEvent) => void;
  onQuota?: (quota: VoiceDictationQuota) => void;
  onFinished: () => void;
  onError: (error: VoiceDictationError) => void;
}

export interface VoiceDictationTransportSession {
  /** Send one 16 kHz PCM16 LE mono binary frame. */
  sendAudio: (pcm16Chunk: ArrayBuffer) => void;
  /** Signal end-of-speech and wait for any final transcript to flush cleanly. */
  finish: () => Promise<void>;
  /** Tear down immediately without waiting for trailing transcripts (optional RFC 6455 close reason). */
  abort: (reason?: string) => void;
}

export interface VoiceDictationTransport {
  connect: (
    params: VoiceDictationStartParams,
    callbacks: VoiceDictationTransportCallbacks,
  ) => Promise<VoiceDictationTransportSession>;
}
