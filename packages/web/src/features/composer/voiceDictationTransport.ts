// Thin transport boundary for composer voice dictation (#raft-feature-flag:#24).
// Keeps microphone capture, composer text insertion, flag gating, and UI
// independent of whether audio streams directly to holt-live (via 60 s permits)
// or through a Raft server proxy. Server-assembled hotwords and conversation
// context are scoped by `channelId` inside the transport implementation.
import type {
  VoiceDictationQuota as SharedVoiceDictationQuota,
  VoiceStreamUrlSource,
} from "@botiverse/raft-shared";

export interface VoiceDictationQuota extends SharedVoiceDictationQuota {
  /** Quota unit: `"permits"` (v1 legacy) or `"seconds"` (v2 holt-live metering). Defaults to `"permits"`. */
  unit?: "permits" | "seconds";
}

export const VOICE_DICTATION_ERROR_CODES = [
  "disabled",
  "invalid_request",
  "quota_exceeded",
  "session_limit_reached",
  "busy",
  "rate_limited",
  "unavailable",
  "mic_permission",
  "mic_busy",
  "mic_none",
  "mic_unsupported",
  "mic_ended",
  "connection_lost",
  "failed",
] as const;

export type VoiceDictationErrorCode = (typeof VOICE_DICTATION_ERROR_CODES)[number];

export interface VoiceDictationError {
  code: VoiceDictationErrorCode;
  retryAfterSeconds?: number;
  quota?: Pick<VoiceDictationQuota, "used" | "limit" | "resetsAt" | "unit">;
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

export interface VoiceDictationStartParams {
  /** Active Server ID (carried via X-Server-Id). */
  serverId: string;
  /**
   * Current conversation identifier (channel, DM, thread, or task conversation)
   * forwarded to the permit endpoint so the server can authorize and attach
   * conversation-scoped hotwords and context.
   */
  channelId?: string;
  sampleRate: 16000;
  /** Two-letter ISO-639-1 hint (e.g. "zh", "en"); omitted for auto-detect. */
  language?: string;
  /** Two-stage holt-live transcript refinement mode (`"both"` by default). */
  refine?: VoiceDictationRefineMode;
  /**
   * Gesture mode sent on `v: 2` `{ deck: "start" }` (`"hold"` vs `"tap"`).
   * Pass a Promise to let permit + WS connect run immediately while waiting
   * only before sending v2 `start` until press-vs-hold settles (Option A).
   * Omitted defaults synchronously to `"tap"`. Never sent on `v: 1` fallback.
   */
  mode?: VoiceDictationStartMode | Promise<VoiceDictationStartMode>;
  /** Optional read-only composer text before the caret (<= 500 code points; #wg-call:#9). */
  draftBefore?: string;
  /** Optional read-only composer text after the caret/selection (<= 200 code points, preserving leading newline; #wg-call:#19). */
  draftAfter?: string;
  /** Optional local recent/frequent contact hints strictly scoped to `serverId` (#wg-call:#9). */
  contactHints?: readonly string[];
  signal: AbortSignal;
}

export interface VoiceDictationSessionMeta {
  sessionId?: string;
  traceId?: string;
  streamUrlSource?: VoiceStreamUrlSource;
}

export interface VoiceDictationTransportCallbacks {
  onReady: () => void;
  onSessionMeta?: (meta: VoiceDictationSessionMeta) => void;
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
