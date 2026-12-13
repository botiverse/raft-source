// Voice quality telemetry & user feedback contracts (#wg-call:#6):
// shared across Raft server, Web/Desktop, and Mobile for both composer voice
// dictation and agent voice calls.
//
// Privacy & security invariants (Tenny #wg-call:907b9061 msg=b7b29fa3):
// - Session ownership (`sessionId` / `callId`) and `traceId` / `streamUrlSource`
//   are strictly server-authoritative; clients never supply `traceId` or
//   `streamUrlSource` and cannot submit feedback for another person's session.
// - Automatic dictation `clientMetrics` carry numbers/booleans/closed enums ONLY
//   (zero transcript text) and respect `RAFT_PRIVACY_MODE`.
// - Transcript `sample` payloads are accepted ONLY when the server has
//   `voice_feedback_sample_v0` enabled (default off), `rating === "bad"`, and
//   `sample.consent === true`; non-internal servers strip `sample` before
//   forwarding to holt-live.
import { z } from "zod";
import { lazySchema } from "./lazySchema";

export const VOICE_FEEDBACK_RATINGS = ["good", "bad"] as const;
export type VoiceFeedbackRating = (typeof VOICE_FEEDBACK_RATINGS)[number];

export const VOICE_FEEDBACK_TAGS = [
  "wrong_word",
  "bad_refine",
  "too_slow",
  "wrong_answer",
  "cut_off",
  "interrupted",
  "other",
] as const;
export type VoiceFeedbackTag = (typeof VOICE_FEEDBACK_TAGS)[number];

export const VOICE_FEEDBACK_CLIENT_PLATFORMS = ["web", "desktop", "mobile"] as const;
export type VoiceFeedbackClientPlatform = (typeof VOICE_FEEDBACK_CLIENT_PLATFORMS)[number];

export const VOICE_STREAM_URL_SOURCES = ["direct", "accel", "internal"] as const;
export type VoiceStreamUrlSource = (typeof VOICE_STREAM_URL_SOURCES)[number];

export const VOICE_FEEDBACK_NOTE_MAX_CHARS = 300;
export const VOICE_FEEDBACK_SAMPLE_TEXT_MAX_CHARS = 2000;
export const VOICE_FEEDBACK_MAX_TAGS = VOICE_FEEDBACK_TAGS.length;

/** Short-window burst limit per person per Server for voice feedback/metrics proxy requests. */
export const VOICE_FEEDBACK_BURST_LIMIT = {
  max: 30,
  windowSeconds: 60,
} as const;

const nonNegInt = (max: number) => z.number().int().min(0).max(max);

/**
 * Numeric-only, zero-text client outcome metrics for composer voice dictation.
 * Computed locally on the client when the user sends, clears, or re-records.
 * `stream_url_source` is injected authoritatively by Raft server from its
 * permit session record and is intentionally omitted from client input.
 */
export const voiceDictationClientMetricsSchema = lazySchema("voiceDictationClientMetricsSchema", () => z.strictObject({
  dictatedChars: nonNegInt(100_000).optional(),
  sentChars: nonNegInt(100_000).optional(),
  editDistance: nonNegInt(100_000).optional(),
  editRatio: z.number().min(0).max(1).finite().optional(),
  sentAsIs: z.boolean().optional(),
  abandoned: z.boolean().optional(),
  reRecorded: z.boolean().optional(),
  sentBeforeRefineDone: z.boolean().optional(),
  clientConnectMs: nonNegInt(600_000).nullable().optional(),
  clientFirstPartialMs: nonNegInt(600_000).nullable().optional(),
  clientPlatform: z.enum(VOICE_FEEDBACK_CLIENT_PLATFORMS).optional(),
  /** True when the client switched from primary `url` to `fallbackUrl` before `ready` (#raft-feature-flag:#35). */
  usedFallback: z.boolean().optional(),
}));
export type VoiceDictationClientMetrics = z.infer<typeof voiceDictationClientMetricsSchema>;

/** Explicit opt-in bad-case dictation sample (internal servers only, 7-day TTL in holt-live). */
export const voiceFeedbackSampleSchema = lazySchema("voiceFeedbackSampleSchema", () => z.strictObject({
  consent: z.literal(true),
  raw: z.string().max(VOICE_FEEDBACK_SAMPLE_TEXT_MAX_CHARS),
  refined: z.string().max(VOICE_FEEDBACK_SAMPLE_TEXT_MAX_CHARS),
  sent: z.string().max(VOICE_FEEDBACK_SAMPLE_TEXT_MAX_CHARS).optional(),
}));
export type VoiceFeedbackSample = z.infer<typeof voiceFeedbackSampleSchema>;

const feedbackTagsSchema = () => z.array(z.enum(VOICE_FEEDBACK_TAGS)).max(VOICE_FEEDBACK_MAX_TAGS);

/** Request body for `POST /api/voice/dictation/feedback`. */
export const voiceDictationFeedbackRequestSchema = lazySchema("voiceDictationFeedbackRequestSchema", () => z.strictObject({
  sessionId: z.string().min(1).max(128),
  rating: z.enum(VOICE_FEEDBACK_RATINGS).optional(),
  tags: feedbackTagsSchema().optional(),
  note: z.string().max(VOICE_FEEDBACK_NOTE_MAX_CHARS).optional(),
  clientMetrics: voiceDictationClientMetricsSchema.optional(),
  sample: voiceFeedbackSampleSchema.optional(),
}).refine(
  (value) => value.rating !== undefined || value.clientMetrics !== undefined,
  { message: "At least one of rating or clientMetrics is required." },
));
export type VoiceDictationFeedbackRequest = z.infer<typeof voiceDictationFeedbackRequestSchema>;

/** Request body for `POST /api/agents/:id/voice/calls/:callId/feedback`. */
export const agentVoiceCallFeedbackRequestSchema = lazySchema("agentVoiceCallFeedbackRequestSchema", () => z.strictObject({
  rating: z.enum(VOICE_FEEDBACK_RATINGS),
  tags: feedbackTagsSchema().optional(),
  note: z.string().max(VOICE_FEEDBACK_NOTE_MAX_CHARS).optional(),
}));
export type AgentVoiceCallFeedbackRequest = z.infer<typeof agentVoiceCallFeedbackRequestSchema>;
