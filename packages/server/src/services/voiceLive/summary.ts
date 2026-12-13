/**
 * Privacy-safe per-session voice dictation summary telemetry (`slock.voice.dictation_summary`).
 *
 * Privacy contract (pinned by unit tests):
 * - NEVER accepts or emits transcript text, raw ASR context, composer draft text,
 *   hotwords, personal dictionary terms, raw user/server IDs, permit tokens, API keys,
 *   or arbitrary free-form client/upstream reason strings.
 * - Constructs an explicit allowlisted flat attribute object for OTel trace emission
 *   with runtime enum validation on every categorical field (unknown values drop or
 *   normalize to `"other"`).
 */
import { createHash, randomBytes } from "node:crypto";
import type { DictateOutcome, EndReason, VoiceSummary } from "@holtjs/live/server/core";
import type { TraceContext, Tracer } from "@botiverse/raft-shared";
import { SONIOX_REGIONS, type SonioxRegion } from "./config";

export const VOICE_DICTATION_SUMMARY_EVENT = "slock.voice.dictation_summary";
export const SHORT_HANGUP_SECONDS = 15;

export const DICTATION_TRANSPORTS = ["ws", "http"] as const;
export type DictationTransport = (typeof DICTATION_TRANSPORTS)[number];
const DICTATION_TRANSPORT_SET = new Set<string>(DICTATION_TRANSPORTS);

export const DICTATION_INPUT_MODES = ["hold", "tap"] as const;
export type DictationInputMode = (typeof DICTATION_INPUT_MODES)[number];
const DICTATION_INPUT_MODE_SET = new Set<string>(DICTATION_INPUT_MODES);

export const DICTATION_AUDIO_CODECS = ["pcm16", "opus"] as const;
export type DictationAudioCodec = (typeof DICTATION_AUDIO_CODECS)[number];
const DICTATION_AUDIO_CODEC_SET = new Set<string>(DICTATION_AUDIO_CODECS);

const SONIOX_REGION_SET = new Set<string>(SONIOX_REGIONS);

export const DICTATION_END_BYS = ["page", "upstream", "lease", "protocol", "server"] as const;
export type DictationEndBy = (typeof DICTATION_END_BYS)[number];
const DICTATION_END_BY_SET = new Set<string>(DICTATION_END_BYS);

export const DICTATION_SUPERSEDE_OUTCOMES = ["none", "applied", "ignored"] as const;
export type DictationSupersedeOutcome = (typeof DICTATION_SUPERSEDE_OUTCOMES)[number];
const DICTATION_SUPERSEDE_OUTCOME_SET = new Set<string>(DICTATION_SUPERSEDE_OUTCOMES);

export const DICTATION_END_REASONS = [
  "done",
  "page_closed",
  "page_error",
  "stop_timeout",
  "start_timeout",
  "quota_exceeded",
  "session_limit_reached",
  "permit_expired",
  "permit_invalid",
  "busy",
  "upstream_failed",
  "protocol_error",
  "server_draining",
  "revoked",
  "other",
] as const;
export type DictationEndReason = (typeof DICTATION_END_REASONS)[number];
const DICTATION_END_REASON_SET = new Set<string>(DICTATION_END_REASONS);

/** Closed allowlist for `close_reason`: arbitrary client/upstream strings ALWAYS normalize to `"other"`. */
export const DICTATION_CLOSE_REASONS = [
  "done",
  "client_closed",
  "stream_gone",
  "page_error",
  "start_timeout",
  "stop_timeout",
  "idle_timeout",
  "quota_exceeded",
  "session_limit_reached",
  "permit_expired",
  "permit_invalid",
  "busy",
  "upstream_failed",
  "protocol_error",
  "server_draining",
  "revoked",
  "other",
] as const;
export type DictationCloseReason = (typeof DICTATION_CLOSE_REASONS)[number];
const DICTATION_CLOSE_REASON_SET = new Set<string>(DICTATION_CLOSE_REASONS);

const CLOSE_REASON_ALIASES = new Map<string, DictationCloseReason>([
  ["done", "done"],
  ["normal", "done"],
  ["normal closure", "done"],
  ["client_closed", "client_closed"],
  ["page_closed", "client_closed"],
  ["going away", "client_closed"],
  ["stream gone", "stream_gone"],
  ["stream_gone", "stream_gone"],
  ["page error", "page_error"],
  ["page_error", "page_error"],
  ["start_timeout", "start_timeout"],
  ["stop_timeout", "stop_timeout"],
  ["idle_timeout", "idle_timeout"],
  ["quota_exceeded", "quota_exceeded"],
  ["daily_quota_exceeded", "quota_exceeded"],
  ["session_limit_reached", "session_limit_reached"],
  ["text_limit_reached", "session_limit_reached"],
  ["permit_expired", "permit_expired"],
  ["permit_invalid", "permit_invalid"],
  ["permit_replayed", "permit_invalid"],
  ["busy", "busy"],
  ["busy_concurrency", "busy"],
  ["rate_limited", "busy"],
  ["upstream_failed", "upstream_failed"],
  ["protocol_error", "protocol_error"],
  ["server_draining", "server_draining"],
  ["draining", "server_draining"],
  ["revoked", "revoked"],
  ["other", "other"],
]);

/** Closed allowlist of attribute keys permitted on `slock.voice.dictation_summary`. */
export const VOICE_DICTATION_SUMMARY_ALLOWED_KEYS = [
  "kind",
  "transport",
  "pv",
  "reusable",
  "input_mode",
  "audio_codec",
  "sample_rate",
  "provider",
  "model",
  "soniox_region",
  "country",
  "ingress",
  "scope_hash",
  "user_hash",
  "language",
  "dur_s",
  "audio_s",
  "wire_audio_bytes",
  "connect_ms",
  "claim_ms",
  "quota_ms",
  "wait_for_start_ms",
  "start_to_ready_ms",
  "first_partial_ms",
  "first_final_ms",
  "stop_to_asr_finished_ms",
  "stop_to_done_ms",
  "finals_count",
  "partials_count",
  "retries",
  "asr_starts",
  "ctx_est_tokens",
  "ctx_text_chars",
  "ctx_terms_count",
  "transcript_chars",
  "refine_mode",
  "refine_provider",
  "refine_model",
  "refine_calls",
  "refine_tokens_in",
  "refine_tokens_out",
  "refine_tokens_cached",
  "refine_ok_count",
  "refine_changed_count",
  "refine_failed_count",
  "refine_p50_ms",
  "refine_max_ms",
  "client_permit_ms",
  "client_connect_ms",
  "client_mic_start_ms",
  "client_first_partial_ms",
  "client_finishing_ms",
  "grant_s",
  "charged_s",
  "ok",
  "end_reason",
  "end_by",
  "close_code",
  "close_reason",
  "outcome",
  "short_hangup",
  "quota_degraded",
  "supersede_outcome",
  "fallback_reason",
] as const;

export type VoiceDictationSummaryAttrKey = (typeof VOICE_DICTATION_SUMMARY_ALLOWED_KEYS)[number];
export type VoiceDictationSummaryAttrs = Partial<Record<VoiceDictationSummaryAttrKey, string | number | boolean>>;

export interface VoiceDictationSummaryInput {
  transport: DictationTransport;
  pv: 1 | 2;
  reusable?: boolean;
  inputMode?: DictationInputMode | null;
  audioCodec: DictationAudioCodec;
  sampleRate: number;
  provider?: string | null;
  model?: string | null;
  sonioxRegion?: SonioxRegion | null;
  country?: string | null;
  ingress?: string | null;
  serverId?: string | null;
  userId?: string | null;
  /** Pre-hashed opaque scope/user digest (e.g. from `@holtjs/live` `VoiceSummary`), used as-is without double-hashing. */
  scopeHash?: string | null;
  userHash?: string | null;
  language?: string | null;
  durationSeconds: number;
  audioSeconds: number;
  wireAudioBytes: number;
  connectMs?: number | null;
  claimMs?: number | null;
  quotaMs?: number | null;
  waitForStartMs?: number | null;
  startToReadyMs?: number | null;
  firstPartialMs?: number | null;
  firstFinalMs?: number | null;
  stopToAsrFinishedMs?: number | null;
  stopToDoneMs?: number | null;
  finalsCount: number;
  partialsCount: number;
  retries?: number;
  asrStarts?: number;
  ctxEstTokens?: number;
  ctxTextChars?: number;
  ctxTermsCount?: number;
  transcriptChars?: number;
  refineMode?: string | null;
  refineProvider?: string | null;
  refineModel?: string | null;
  refineCalls?: number;
  refineTokensIn?: number;
  refineTokensOut?: number;
  refineTokensCached?: number;
  refineOkCount?: number;
  refineChangedCount?: number;
  refineFailedCount?: number;
  refineDurationsMs?: readonly number[];
  clientMetrics?: {
    client_permit_ms?: number;
    client_connect_ms?: number;
    client_mic_start_ms?: number;
    client_first_partial_ms?: number;
    client_finishing_ms?: number;
  };
  grantSeconds?: number;
  chargedSeconds?: number;
  endReason: DictationEndReason;
  endBy: DictationEndBy;
  closeCode?: number | null;
  closeReason?: DictationCloseReason | string | null;
  outcome?: DictateOutcome | null;
  quotaDegraded?: boolean;
  supersedeOutcome?: DictationSupersedeOutcome | null;
  fallbackReason?: string | null;
}

const REDACT_PATTERNS: readonly [RegExp, string][] = [
  [/Bearer\s+\S+/gi, "Bearer [redacted]"],
  [/([?&](?:permit|key|api_key|token)=)[^&\s"]+/gi, "$1[redacted]"],
  [/("(?:api_key|apiKey|token|permit|secret|authorization)"\s*:\s*")[^"]+(")/gi, "$1[redacted]$2"],
  [/\brl1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted_permit]"],
  [/\bhv[12]\.[A-Za-z0-9_.-]+\b/g, "[redacted_permit]"],
  [/\bsk-[A-Za-z0-9_-]{6,}/g, "sk-[redacted]"],
  [/\bsnx_[A-Za-z0-9_-]{6,}/gi, "snx_[redacted]"],
  [/\bAIza[A-Za-z0-9_-]{10,}/g, "AIza[redacted]"],
];

/** Scrub accidental secret or permit tokens out of diagnostic log lines (never used to pass free-form text to telemetry). */
export function redactVoiceLiveSecrets(raw: string): string {
  let out = raw;
  for (const [pattern, replacement] of REDACT_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Privacy-safe 16-hex-char SHA-256 prefix for cardinality without emitting raw IDs. */
export function hashVoiceLiveId(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  return createHash("sha256").update(s, "utf8").digest("hex").slice(0, 16);
}

/** Generate a valid W3C 32-hex-char trace ID (never all zeros). */
export function newVoiceLiveTraceId(): string {
  for (;;) {
    const hex = randomBytes(16).toString("hex");
    if (!/^0+$/.test(hex)) return hex;
  }
}

/**
 * Normalize an arbitrary close reason into the closed `DictationCloseReason` enum.
 * Unknown or free-form strings (including raw client/upstream JSON errors) ALWAYS become `"other"`.
 */
export function normalizeVoiceLiveCloseReason(raw: string | null | undefined): DictationCloseReason | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  if (DICTATION_CLOSE_REASON_SET.has(key)) return key as DictationCloseReason;
  return CLOSE_REASON_ALIASES.get(key) ?? "other";
}

export function normalizeDictationEndReason(
  by: DictationEndBy,
  code: number,
  reason: string,
  detail?: string,
): DictationEndReason {
  const d = (detail ?? "").trim().toLowerCase();
  if (d) {
    if (d === "stop_timeout") return "stop_timeout";
    if (d === "start_timeout") return "start_timeout";
    if (d === "quota_exceeded" || d === "daily_quota_exceeded") return "quota_exceeded";
    if (d === "session_limit_reached" || d === "text_limit_reached") return "session_limit_reached";
    if (d === "permit_expired") return "permit_expired";
    if (d.startsWith("permit_invalid") || d === "permit_replayed" || d.startsWith("renew_changed")) {
      return "permit_invalid";
    }
    if (d === "server_draining") return "server_draining";
    if (d === "revoked") return "revoked";
    if (d.startsWith("busy") || d === "rate_limited") return "busy";
    if (d.startsWith("upstream_failed")) return "upstream_failed";
    if (d.includes("quota")) return "quota_exceeded";
  }
  const r = reason.trim().toLowerCase();
  if (by === "server") return "server_draining";
  if (by === "upstream" && code === 1000) return "done";
  if (by === "page") {
    if (r === "stream gone") return "page_closed";
    return code === 1011 || r === "page error" ? "page_error" : "page_closed";
  }
  if (by === "protocol") return "protocol_error";
  if (by === "lease") {
    if (r.includes("quota")) return "quota_exceeded";
    if (r.includes("too long") || r.includes("maximum")) return "session_limit_reached";
    return "permit_expired";
  }
  if (by === "upstream") return "upstream_failed";
  return "other";
}

export function isDictationOk(endReason: DictationEndReason, closeCode?: number | null): boolean {
  if (endReason === "done") return true;
  if (endReason === "page_closed") {
    return closeCode === undefined || closeCode === null || closeCode === 1000 || closeCode === 1001 || closeCode === 1005 || closeCode === 1011;
  }
  return false;
}

export function percentile50(values: readonly number[]): number | null {
  const clean = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  return Math.round(clean[Math.floor((clean.length - 1) / 2)]!);
}

export function maxNum(values: readonly number[]): number | null {
  let max = -1;
  for (const v of values) {
    if (Number.isFinite(v) && v >= 0 && v > max) max = v;
  }
  return max < 0 ? null : Math.round(max);
}

function round1(n: number): number {
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 10) / 10;
}

function nonNegInt(n: number | null | undefined): number | undefined {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return undefined;
  return Math.round(n);
}

function boundedShortToken(raw: string | null | undefined, pattern: RegExp): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return pattern.test(trimmed) ? trimmed : undefined;
}

function validatedEnum<T extends string>(raw: unknown, allowlist: ReadonlySet<string>): T | undefined {
  if (typeof raw !== "string") return undefined;
  return allowlist.has(raw) ? (raw as T) : undefined;
}

/**
 * Build the strictly allowlisted OTel attribute bag for `slock.voice.dictation_summary`.
 * Extra/unknown fields on the input object are ignored by construction, and EVERY
 * categorical field is runtime-validated against its closed allowlist.
 */
export function buildVoiceDictationSummaryAttrs(input: VoiceDictationSummaryInput): VoiceDictationSummaryAttrs {
  const transport = validatedEnum<DictationTransport>(input.transport, DICTATION_TRANSPORT_SET);
  const pv = input.pv === 1 || input.pv === 2 ? input.pv : undefined;
  const inputMode = validatedEnum<DictationInputMode>(input.inputMode, DICTATION_INPUT_MODE_SET);
  const audioCodec = validatedEnum<DictationAudioCodec>(input.audioCodec, DICTATION_AUDIO_CODEC_SET);
  const sonioxRegion = validatedEnum<SonioxRegion>(input.sonioxRegion, SONIOX_REGION_SET);
  const endReason = validatedEnum<DictationEndReason>(input.endReason, DICTATION_END_REASON_SET) ?? "other";
  const endBy = validatedEnum<DictationEndBy>(input.endBy, DICTATION_END_BY_SET) ?? "server";
  const supersedeOutcome = validatedEnum<DictationSupersedeOutcome>(input.supersedeOutcome, DICTATION_SUPERSEDE_OUTCOME_SET);
  const closeReason = normalizeVoiceLiveCloseReason(input.closeReason);

  const scopeHash = boundedShortToken(input.scopeHash, /^[A-Za-z0-9_-]{8,32}$/) ?? hashVoiceLiveId(input.serverId);
  const userHash = boundedShortToken(input.userHash, /^[A-Za-z0-9_-]{8,32}$/) ?? hashVoiceLiveId(input.userId);
  const country = boundedShortToken(input.country?.toUpperCase(), /^[A-Z]{2}$/);
  const language = boundedShortToken(input.language, /^[a-z]{2}(?:-[A-Za-z]{2,4})?$/);
  const ingress = boundedShortToken(input.ingress?.toLowerCase(), /^[a-z0-9_-]{1,24}$/);
  const provider = boundedShortToken(input.provider?.toLowerCase(), /^[a-z0-9_.-]{1,32}$/);
  const model = boundedShortToken(input.model, /^[A-Za-z0-9_.:/-]{1,64}$/);
  const refineMode = boundedShortToken(input.refineMode?.toLowerCase(), /^(?:utterance|session|both|none)$/);
  const refineProvider = boundedShortToken(input.refineProvider?.toLowerCase(), /^[a-z0-9_.-]{1,32}$/);
  const refineModel = boundedShortToken(input.refineModel, /^[A-Za-z0-9_.:/-]{1,80}$/);
  const outcome = boundedShortToken(input.outcome?.toLowerCase(), /^(?:ok|quota|duration_exceeded|too_large|invalid|busy|asr_error|timeout|other)$/);
  const fallbackReason = boundedShortToken(input.fallbackReason?.toLowerCase(), /^[a-z0-9_-]{1,32}$/);

  const refineP50 = input.refineDurationsMs?.length ? percentile50(input.refineDurationsMs) : null;
  const refineMax = input.refineDurationsMs?.length ? maxNum(input.refineDurationsMs) : null;
  const ok = isDictationOk(endReason, input.closeCode);
  const durS = round1(input.durationSeconds);
  const audioS = round1(input.audioSeconds);

  const attrs: VoiceDictationSummaryAttrs = {
    kind: "dictation",
    ...(transport ? { transport } : {}),
    ...(pv !== undefined ? { pv } : {}),
    ...(input.reusable === true ? { reusable: true } : {}),
    ...(inputMode ? { input_mode: inputMode } : {}),
    ...(audioCodec ? { audio_codec: audioCodec } : {}),
    sample_rate: Math.max(0, Math.round(Number.isFinite(input.sampleRate) ? input.sampleRate : 0)),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(sonioxRegion ? { soniox_region: sonioxRegion } : {}),
    ...(country ? { country } : {}),
    ...(ingress ? { ingress } : {}),
    ...(scopeHash ? { scope_hash: scopeHash } : {}),
    ...(userHash ? { user_hash: userHash } : {}),
    ...(language ? { language } : {}),
    dur_s: durS,
    audio_s: audioS,
    wire_audio_bytes: Math.max(0, Math.round(Number.isFinite(input.wireAudioBytes) ? input.wireAudioBytes : 0)),
    ...(nonNegInt(input.connectMs) !== undefined ? { connect_ms: nonNegInt(input.connectMs)! } : {}),
    ...(nonNegInt(input.claimMs) !== undefined ? { claim_ms: nonNegInt(input.claimMs)! } : {}),
    ...(nonNegInt(input.quotaMs) !== undefined ? { quota_ms: nonNegInt(input.quotaMs)! } : {}),
    ...(nonNegInt(input.waitForStartMs) !== undefined ? { wait_for_start_ms: nonNegInt(input.waitForStartMs)! } : {}),
    ...(nonNegInt(input.startToReadyMs) !== undefined ? { start_to_ready_ms: nonNegInt(input.startToReadyMs)! } : {}),
    ...(nonNegInt(input.firstPartialMs) !== undefined ? { first_partial_ms: nonNegInt(input.firstPartialMs)! } : {}),
    ...(nonNegInt(input.firstFinalMs) !== undefined ? { first_final_ms: nonNegInt(input.firstFinalMs)! } : {}),
    ...(nonNegInt(input.stopToAsrFinishedMs) !== undefined ? { stop_to_asr_finished_ms: nonNegInt(input.stopToAsrFinishedMs)! } : {}),
    ...(nonNegInt(input.stopToDoneMs) !== undefined ? { stop_to_done_ms: nonNegInt(input.stopToDoneMs)! } : {}),
    finals_count: Math.max(0, Math.round(Number.isFinite(input.finalsCount) ? input.finalsCount : 0)),
    partials_count: Math.max(0, Math.round(Number.isFinite(input.partialsCount) ? input.partialsCount : 0)),
    ...(nonNegInt(input.retries) !== undefined ? { retries: nonNegInt(input.retries)! } : {}),
    ...(nonNegInt(input.asrStarts) !== undefined ? { asr_starts: nonNegInt(input.asrStarts)! } : {}),
    ...(nonNegInt(input.ctxEstTokens) !== undefined ? { ctx_est_tokens: nonNegInt(input.ctxEstTokens)! } : {}),
    ...(nonNegInt(input.ctxTextChars) !== undefined ? { ctx_text_chars: nonNegInt(input.ctxTextChars)! } : {}),
    ...(nonNegInt(input.ctxTermsCount) !== undefined ? { ctx_terms_count: nonNegInt(input.ctxTermsCount)! } : {}),
    ...(nonNegInt(input.transcriptChars) !== undefined ? { transcript_chars: nonNegInt(input.transcriptChars)! } : {}),
    ...(refineMode ? { refine_mode: refineMode } : {}),
    ...(refineProvider ? { refine_provider: refineProvider } : {}),
    ...(refineModel ? { refine_model: refineModel } : {}),
    ...(nonNegInt(input.refineCalls) !== undefined ? { refine_calls: nonNegInt(input.refineCalls)! } : {}),
    ...(nonNegInt(input.refineTokensIn) !== undefined ? { refine_tokens_in: nonNegInt(input.refineTokensIn)! } : {}),
    ...(nonNegInt(input.refineTokensOut) !== undefined ? { refine_tokens_out: nonNegInt(input.refineTokensOut)! } : {}),
    ...(nonNegInt(input.refineTokensCached) !== undefined ? { refine_tokens_cached: nonNegInt(input.refineTokensCached)! } : {}),
    ...(nonNegInt(input.refineOkCount) !== undefined ? { refine_ok_count: nonNegInt(input.refineOkCount)! } : {}),
    ...(nonNegInt(input.refineChangedCount) !== undefined ? { refine_changed_count: nonNegInt(input.refineChangedCount)! } : {}),
    ...(nonNegInt(input.refineFailedCount) !== undefined ? { refine_failed_count: nonNegInt(input.refineFailedCount)! } : {}),
    ...(refineP50 !== null ? { refine_p50_ms: refineP50 } : {}),
    ...(refineMax !== null ? { refine_max_ms: refineMax } : {}),
    ...(nonNegInt(input.clientMetrics?.client_permit_ms) !== undefined ? { client_permit_ms: nonNegInt(input.clientMetrics?.client_permit_ms)! } : {}),
    ...(nonNegInt(input.clientMetrics?.client_connect_ms) !== undefined ? { client_connect_ms: nonNegInt(input.clientMetrics?.client_connect_ms)! } : {}),
    ...(nonNegInt(input.clientMetrics?.client_mic_start_ms) !== undefined ? { client_mic_start_ms: nonNegInt(input.clientMetrics?.client_mic_start_ms)! } : {}),
    ...(nonNegInt(input.clientMetrics?.client_first_partial_ms) !== undefined ? { client_first_partial_ms: nonNegInt(input.clientMetrics?.client_first_partial_ms)! } : {}),
    ...(nonNegInt(input.clientMetrics?.client_finishing_ms) !== undefined ? { client_finishing_ms: nonNegInt(input.clientMetrics?.client_finishing_ms)! } : {}),
    ...(nonNegInt(input.grantSeconds) !== undefined ? { grant_s: nonNegInt(input.grantSeconds)! } : {}),
    ...(nonNegInt(input.chargedSeconds) !== undefined ? { charged_s: nonNegInt(input.chargedSeconds)! } : {}),
    ok,
    end_reason: endReason,
    end_by: endBy,
    ...(typeof input.closeCode === "number" && Number.isInteger(input.closeCode) ? { close_code: input.closeCode } : {}),
    ...(closeReason ? { close_reason: closeReason } : {}),
    ...(outcome ? { outcome } : {}),
    short_hangup: durS < SHORT_HANGUP_SECONDS,
    ...(input.quotaDegraded === true ? { quota_degraded: true } : {}),
    ...(supersedeOutcome ? { supersede_outcome: supersedeOutcome } : {}),
    ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
  };

  return attrs;
}

const LIVE_END_REASON_MAP = new Map<EndReason, DictationEndReason>([
  ["done", "done"],
  ["stop_timeout", "stop_timeout"],
  ["client_closed", "page_closed"],
  ["client_error", "page_error"],
  ["protocol_error", "protocol_error"],
  ["start_timeout", "start_timeout"],
  ["invalid_opus_packet", "protocol_error"],
  ["opus_unavailable", "other"],
  ["quota_exceeded", "quota_exceeded"],
  ["session_limit_reached", "session_limit_reached"],
  ["text_limit_reached", "session_limit_reached"],
  ["busy", "busy"],
  ["rate_limited", "busy"],
  ["upstream_failed", "upstream_failed"],
  ["revoked", "revoked"],
  ["server_draining", "server_draining"],
  ["origin", "permit_invalid"],
  ["other", "other"],
]);

/** Convert a `@holtjs/live/server/core` `VoiceSummary` into strictly allowlisted `slock.voice.dictation_summary` attrs. */
export function buildVoiceDictationSummaryAttrsFromLiveSummary(summary: VoiceSummary): VoiceDictationSummaryAttrs {
  const endReason = LIVE_END_REASON_MAP.get(summary.end_reason) ?? "other";
  const endBy: DictationEndBy = summary.end_by === "client" ? "page" : summary.end_by;
  return buildVoiceDictationSummaryAttrs({
    transport: summary.transport === "http_fallback" ? "http" : "ws",
    pv: summary.pv,
    reusable: summary.ru === 1,
    inputMode: summary.input_mode,
    audioCodec: summary.audio_codec,
    sampleRate: summary.sample_rate ?? 0,
    provider: summary.provider,
    sonioxRegion: summary.soniox_region as SonioxRegion | null,
    country: summary.country,
    ingress: summary.ingress,
    scopeHash: summary.scope_hash,
    userHash: summary.user_hash,
    durationSeconds: summary.dur_s,
    audioSeconds: summary.audio_s,
    wireAudioBytes: summary.wire_audio_bytes,
    connectMs: summary.connect_ms,
    waitForStartMs: summary.wait_for_start_ms,
    firstPartialMs: summary.first_partial_ms,
    firstFinalMs: summary.first_final_ms,
    stopToDoneMs: summary.stop_to_done_ms,
    finalsCount: summary.finals,
    partialsCount: summary.partials,
    retries: summary.retries,
    asrStarts: summary.asr_starts,
    ctxEstTokens: summary.ctx_est_tokens,
    ctxTextChars: summary.ctx_text_chars,
    ctxTermsCount: summary.ctx_terms_count,
    transcriptChars: summary.transcript_chars,
    refineMode: summary.refine_mode,
    refineProvider: summary.refine_provider,
    refineModel: summary.refine_model,
    refineCalls: summary.refine_calls,
    refineTokensIn: summary.refine_tokens_in,
    refineTokensOut: summary.refine_tokens_out,
    refineTokensCached: summary.refine_tokens_cached,
    refineOkCount: summary.refine_ok,
    refineChangedCount: summary.refine_changed,
    refineFailedCount: summary.refine_failed,
    clientMetrics: summary.client,
    grantSeconds: summary.grant_s,
    chargedSeconds: summary.charged_s,
    endReason,
    endBy,
    closeCode: summary.close_code,
    closeReason: summary.end_reason,
    outcome: summary.outcome ?? null,
    quotaDegraded: summary.quota_degraded,
    supersedeOutcome: summary.supersede ?? null,
    fallbackReason: summary.fallback_reason ?? null,
  });
}

/** Emit one privacy-safe `slock.voice.dictation_summary` event via Raft's server tracer. */
export function emitVoiceDictationSummary(
  tracer: Pick<Tracer, "emitEvent">,
  input: VoiceDictationSummaryInput,
): VoiceDictationSummaryAttrs {
  const attrs = buildVoiceDictationSummaryAttrs(input);
  tracer.emitEvent(VOICE_DICTATION_SUMMARY_EVENT, {
    surface: "server",
    attrs,
  });
  return attrs;
}

const W3C_TRACE_ID_RE = /^[0-9a-f]{32}$/i;

function traceContextForSummary(traceId: string | null | undefined): TraceContext | undefined {
  if (typeof traceId !== "string") return undefined;
  const trimmed = traceId.trim().toLowerCase();
  if (!W3C_TRACE_ID_RE.test(trimmed) || /^0+$/.test(trimmed)) return undefined;
  const rawSpanId = randomBytes(8).toString("hex");
  const spanId = /^0+$/.test(rawSpanId) ? "0000000000000001" : rawSpanId;
  return { traceId: trimmed, spanId, parentSpanId: null, traceFlags: "01" };
}

/** Emit one privacy-safe `slock.voice.dictation_summary` event directly from `@holtjs/live` `VoiceSummary`. */
export function emitVoiceDictationSummaryFromLiveSummary(
  tracer: Pick<Tracer, "emitEvent">,
  summary: VoiceSummary,
): VoiceDictationSummaryAttrs {
  const attrs = buildVoiceDictationSummaryAttrsFromLiveSummary(summary);
  const parent = traceContextForSummary(summary.trace_id);
  tracer.emitEvent(VOICE_DICTATION_SUMMARY_EVENT, {
    surface: "server",
    attrs,
    ...(parent ? { parent } : {}),
  });
  return attrs;
}
