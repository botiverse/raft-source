/**
 * Shared holt-live client types & error class used by Raft's external
 * `holt-live` dictation fallback (`services/holtLiveDictationClient.ts` and
 * `services/voiceFeedbackService.ts`).
 *
 * `holt-live`-backed agent voice calls (`HOLT_LIVE_API_TOKEN`,
 * `createHoltLiveClient`) were retired in #wg-live:#68; these dictation types
 * stay until built-in dictation (#wg-live:#67) completes full production
 * rollout and the dictation fallback is deleted.
 */
import type { VoiceStreamUrlSource } from "@botiverse/raft-shared";

export type HoltLiveConfig = { baseUrl: string; token: string };

/** A failed holt-live request: its HTTP status (0 when none came back) and error code, never its text. */
export class HoltLiveError extends Error {
  constructor(readonly status: number, readonly code: string | null) {
    super(`holt-live answered ${status || "nothing"}${code ? ` (${code})` : ""}`);
    this.name = "HoltLiveError";
  }
}

export type HoltLiveTransport = typeof fetch;

export type HoltLiveFeedbackClientMetrics = {
  dictated_chars?: number;
  sent_chars?: number;
  edit_distance?: number;
  edit_ratio?: number;
  sent_as_is?: boolean;
  abandoned?: boolean;
  re_recorded?: boolean;
  sent_before_refine_done?: boolean;
  client_connect_ms?: number | null;
  client_first_partial_ms?: number | null;
  stream_url_source?: VoiceStreamUrlSource;
  client_platform?: "web" | "desktop" | "mobile";
  used_fallback?: boolean;
};

/**
 * Strict feedback tag enum accepted by holt-live `POST /v1/feedback`
 * (`apps/holt-live/src/schemas.ts` `FEEDBACK_TAGS`). Raft's client-facing
 * `VOICE_FEEDBACK_TAGS` are mapped into this set on the server before
 * forwarding (#wg-live:#33).
 */
export const HOLT_LIVE_FEEDBACK_TAGS = [
  "wrong_words",
  "missing_words",
  "slow",
  "refine_worse",
  "mic_or_connect",
  "did_not_hear",
  "slow_reply",
  "interrupted_wrong",
  "wrong_answer",
  "audio_glitch",
  "dropped",
  "other",
] as const;
export type HoltLiveFeedbackTag = (typeof HOLT_LIVE_FEEDBACK_TAGS)[number];
export type HoltLiveFeedbackKind = "dictation" | "call";

export type HoltLiveFeedbackPayload = {
  kind: HoltLiveFeedbackKind;
  session_id: string;
  trace_id?: string;
  /** Trusted viewer ISO-3166 alpha-2 country from `requestIngress(req).country` (#wg-live:#27). */
  country?: string;
  rating?: "good" | "bad";
  tags?: HoltLiveFeedbackTag[];
  note?: string;
  client_metrics?: HoltLiveFeedbackClientMetrics;
  sample?: {
    consent: true;
    raw: string;
    refined: string;
    sent?: string;
  };
};
