// Composer voice dictation (#raft-feature-flag:#24): streaming speech-to-text
// via holt-live (`POST /v1/permits` + `wss://.../v1/stream`). The server mints
// a single-use 60 s permit bound to the authenticated human user (`sub`),
// `"dictation"` purpose, and server-assembled `hot` (fixed Raft glossary +
// visible conversation terms), metered per (user, server, UTC day) against
// daily permit limits. Audio streams directly from the browser to holt-live.
import { z } from "zod";
import { lazySchema } from "./lazySchema";
import type { VoiceStreamUrlSource } from "./voiceFeedback";

/** ISO-639-1 language hints accepted by POST /api/voice/dictation/permits. */
export const VOICE_DICTATION_LANGUAGES = ["zh", "en", "ja", "ko", "es", "pt", "ru", "fr", "de"] as const;
export type VoiceDictationLanguage = (typeof VOICE_DICTATION_LANGUAGES)[number];

/** Upper-bound seconds recorded per issued 60 s permit (until stream-end actual-seconds callback lands). */
export const VOICE_DICTATION_PERMIT_METERED_SECONDS = 60;

/** Daily permit limits per person per Server (UTC day, v1): Free (~2 h) vs Paid (~10 h) plans. */
export const VOICE_DICTATION_DAILY_PERMIT_LIMITS = {
  free: 240,
  paid: 1200,
} as const;

/** Per-session duration cap in seconds for thin-client dictation v2 (10 min). */
export const VOICE_DICTATION_SESSION_MAX_SECONDS = 600;

/**
 * Daily dictation allowance in seconds per `(server, user, UTC day)` for v2
 * (metered by holt-live; matches v1's effective `240/1200 × 30 s` allowance).
 */
export const VOICE_DICTATION_DAILY_SECONDS_LIMITS = {
  free: 7200,
  paid: 36000,
} as const;

/** Short-window burst limit per person per Server (prevents client retry loops from burning a day's quota). */
export const VOICE_DICTATION_BURST_LIMIT = {
  max: 10,
  windowSeconds: 60,
} as const;

/**
 * Fixed Raft product glossary sent on every dictation permit (<= 40 entries,
 * each <= 20 chars). Never trimmed when merging with conversation-specific
 * hotwords; maintained in one place for Web, Desktop, and Mobile.
 */
export const VOICE_DICTATION_FIXED_GLOSSARY = [
  "Raft",
  "Server",
  "Computer",
  "Agent",
  "Worker",
  "Artifact",
  "joint channel",
  "外部频道",
  "联合频道",
  "thread",
  "Action Card",
  "Labs",
  "Vault",
  "Stamp",
  "Canary",
  "Raft App",
  "Claude Code",
  "Codex",
  "OpenCode",
  "Antigravity",
  "Cursor",
  "Grok",
  "Kimi",
  "feature flag",
  "MCP",
] as const;

/** holt-live `permit.hot` limits: max 100 entries, <= 20 chars each, <= 3.5 KiB UTF-8 JSON (stays inside 6 KiB signed permit cap). */
export const VOICE_DICTATION_HOTWORD_LIMITS = {
  maxCount: 100,
  maxLength: 20,
  maxBytes: 3584,
} as const;

/** holt-live `/v1/stream` `start.context` limits (matches holt-live `normalizeAsrContext()`). */
export const VOICE_DICTATION_CONTEXT_LIMITS = {
  maxGeneral: 12,
  maxGeneralKeyLength: 40,
  maxGeneralValueLength: 120,
  maxTextLength: 2000,
  maxTerms: 150,
  maxTermLength: 60,
} as const;

/**
 * Caller-supplied composer draft & local contact hint limits (#wg-call:#9, #wg-call:#19).
 * Wire caps are generous DoS bounds: values exceeding the normalized limits
 * (`500` Unicode code points for `draftBefore`, `200` Unicode code points for
 * `draftAfter`, `20` items / `64` Unicode code points per item for
 * `contactHints`) are silently normalized rather than rejected with HTTP 400.
 */
export const VOICE_DICTATION_CALLER_CONTEXT_LIMITS = {
  maxDraftBeforeCodePoints: 500,
  maxDraftAfterCodePoints: 200,
  maxContactHints: 20,
  maxContactHintCodePoints: 64,
  maxDraftBeforeWireChars: 16_000,
  maxDraftAfterWireChars: 2_000,
  maxContactHintsWireCount: 100,
  maxContactHintWireChars: 2_048,
} as const;

const DRAFT_BEFORE_STRIP_RE = /(?!\n)[\p{Cc}\p{Cf}]/gu;
const DRAFT_AFTER_STRIP_RE = /(?!\n|\t)[\p{Cc}\p{Cf}]/gu;
const CONTROL_AND_FORMAT_RE = /[\p{Cc}\p{Cf}]/gu;

/**
 * Normalize read-only composer text before the caret (#wg-call:#9):
 * strip Unicode control/format chars (`[\p{Cc}\p{Cf}]`) except `\n`, trim,
 * and retain the tail near the cursor up to `500` Unicode code points without
 * splitting surrogate pairs. Returns `undefined` when empty.
 */
export function normalizeVoiceDictationDraftBefore(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  const cleaned = raw.replace(DRAFT_BEFORE_STRIP_RE, "").trim();
  if (cleaned.length === 0) return undefined;
  const codePoints = Array.from(cleaned);
  const maxLen = VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxDraftBeforeCodePoints;
  if (codePoints.length <= maxLen) return cleaned;
  const tail = codePoints.slice(-maxLen).join("").trim();
  return tail.length > 0 ? tail : undefined;
}

/**
 * Extract and normalize the read-only composer prefix immediately before
 * `selectionStart` (UTF-16 index into `value`). Avoids splitting a surrogate
 * pair if `selectionStart` ever falls between a high and low surrogate.
 */
export function extractVoiceDictationDraftBefore(value: string, selectionStart: number): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  let end = Number.isFinite(selectionStart) ? Math.max(0, Math.min(Math.floor(selectionStart), value.length)) : value.length;
  if (end > 0 && end < value.length) {
    const prevCode = value.charCodeAt(end - 1);
    const nextCode = value.charCodeAt(end);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      end -= 1;
    }
  }
  return normalizeVoiceDictationDraftBefore(value.slice(0, end));
}

/**
 * Normalize read-only composer text immediately after the caret/selection
 * (#wg-call:#19): normalize CRLF/CR to `\n`, strip Unicode control/format chars
 * (`[\p{Cc}\p{Cf}]`) except `\n` and `\t`, preserve leading newlines/horizontal
 * whitespace so downstream models can distinguish same-line continuation from
 * end-of-line before a new paragraph, trim trailing whitespace, and retain the
 * head near the cursor up to `200` Unicode code points without splitting
 * surrogate pairs. Returns `undefined` when empty or whitespace-only.
 */
export function normalizeVoiceDictationDraftAfter(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    .replace(DRAFT_AFTER_STRIP_RE, "")
    .trimEnd();
  if (cleaned.trim().length === 0) return undefined;
  const codePoints = Array.from(cleaned);
  const maxLen = VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxDraftAfterCodePoints;
  const head = codePoints.length <= maxLen ? cleaned : codePoints.slice(0, maxLen).join("").trimEnd();
  return head.trim().length > 0 ? head : undefined;
}

/**
 * Extract and normalize the read-only composer suffix immediately after
 * `selectionEnd` (UTF-16 index into `value`). Emitted only when `selectionEnd`
 * is strictly before `value.length` and non-whitespace text follows; avoids
 * splitting a surrogate pair if `selectionEnd` falls between a high and low
 * surrogate (#wg-call:#19).
 */
export function extractVoiceDictationDraftAfter(value: string, selectionEnd: number): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (!Number.isFinite(selectionEnd)) return undefined;
  let start = Math.max(0, Math.min(Math.floor(selectionEnd), value.length));
  if (start >= value.length) return undefined;
  if (start > 0) {
    const prevCode = value.charCodeAt(start - 1);
    const nextCode = value.charCodeAt(start);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      start += 1;
      if (start >= value.length) return undefined;
    }
  }
  return normalizeVoiceDictationDraftAfter(value.slice(start));
}

/**
 * Normalize caller-supplied recent/frequent contact & channel vocabulary hints
 * (#wg-call:#9): per item, collapse whitespace/newlines to a single line and
 * strip Unicode control/format chars (`[\p{Cc}\p{Cf}]`); drop empty items and
 * items exceeding `64` Unicode code points; deduplicate case-insensitively
 * keeping the first occurrence; keep at most the first `20` items. Returns
 * `undefined` when empty.
 */
export function normalizeVoiceDictationContactHints(
  raw: readonly string[] | null | undefined,
): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  const maxCount = VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxContactHints;
  const maxCodePoints = VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxContactHintCodePoints;
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const cleaned = entry
      .replace(/\s+/g, " ")
      .replace(CONTROL_AND_FORMAT_RE, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length === 0) continue;
    if (Array.from(cleaned).length > maxCodePoints) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= maxCount) break;
  }
  return out.length > 0 ? out : undefined;
}

/** Request body for POST /api/voice/dictation/permits (v1 start/renewal or v2 thin-client start). */
export const voiceDictationPermitRequestSchema = lazySchema("voiceDictationPermitRequestSchema", () => z.strictObject({
  language: z.enum(VOICE_DICTATION_LANGUAGES).optional(),
  /** Optional current conversation UUID (channel, DM, thread, or task conversation). */
  channelId: z.string().uuid().optional(),
  /** Protocol version: `1` (default, legacy renewal flow) or `2` (thin-client full-session flow). */
  v: z.union([z.literal(1), z.literal(2)]).optional(),
  /**
   * Optional read-only composer text before the caret (#wg-call:#9).
   * Wire length is DoS-bounded; inputs > 500 Unicode code points are silently
   * normalized to their tail rather than rejected with 400.
   */
  draftBefore: z.string().max(VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxDraftBeforeWireChars).optional(),
  /**
   * Optional read-only composer text immediately after the caret/selection (#wg-call:#19).
   * Wire length is DoS-bounded; inputs > 200 Unicode code points are silently
   * normalized to their head (preserving leading newlines) rather than rejected with 400.
   */
  draftAfter: z.string().max(VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxDraftAfterWireChars).optional(),
  /**
   * Optional caller-visible recent/frequent contact & channel names scoped to
   * the current Server (#wg-call:#9). Vocabulary hints only — never used for
   * ACL, membership, or @mention resolution. Oversized lists/entries are
   * silently normalized rather than rejected with 400.
   */
  contactHints: z.array(
    z.string().max(VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxContactHintWireChars),
  ).max(VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxContactHintsWireCount).optional(),
}));
export type VoiceDictationPermitRequest = z.infer<typeof voiceDictationPermitRequestSchema>;

/** Caller's remaining daily dictation quota on this Server, in permits (v1). */
export type VoiceDictationQuota = {
  used: number;
  limit: number;
  remaining: number;
  /** Next UTC midnight (ISO 8601). */
  resetsAt: string;
};

/** Caller's remaining daily dictation quota on this Server, in seconds (v2, metered by holt-live). */
export type VoiceDictationV2Quota = {
  usedSeconds: number;
  limitSeconds: number;
  remainingSeconds: number;
  /** Next UTC midnight (ISO 8601). */
  resetsAt: string;
};

export type VoiceDictationContextGeneralItem = {
  key: string;
  value: string;
};

/**
 * Server-assembled structured ASR context matching holt-live `/v1/stream`
 * `start.context`. Clients pass this verbatim in the `start` frame without
 * modifying it (v1 only; on v2 holt-live binds context server-side by `jti`).
 */
export type VoiceDictationContext = {
  general?: VoiceDictationContextGeneralItem[];
  text?: string;
  terms?: string[];
  /** Optional read-only composer text before the caret (<= 500 Unicode code points; #wg-call:#9). */
  draft_before?: string;
  /** Optional read-only composer text after the caret/selection (<= 200 Unicode code points, preserving leading newline; #wg-call:#19). */
  draft_after?: string;
  /** Optional caller-supplied contact/channel vocabulary hints (<= 20 single-line entries, <= 64 Unicode code points; #wg-call:#9). */
  contact_hints?: string[];
};

/** 201 from POST /api/voice/dictation/permits (`v: 1` or omitted). */
export type VoiceDictationPermitIssued = {
  permit: string;
  url: string;
  ttlMs: number;
  expiresAt: string;
  quota: VoiceDictationQuota;
  /** Present when an accessible `channelId` was supplied; forward verbatim in WS `start.context`. */
  context?: VoiceDictationContext;
  /** Server-authoritative dictation session ID (`permit.jti`) for feedback correlation (#wg-call:#6). */
  sessionId?: string;
  /** Server-generated 32-hex W3C trace ID forwarded via `?tp=` on `/v1/stream` (#wg-call:#6). */
  traceId?: string;
  /** Which stream route the server issued (`direct` vs `raft_edge`). */
  streamUrlSource?: VoiceStreamUrlSource;
};

/** 201 from POST /api/voice/dictation/permits (`v: 2`, thin-client protocol; no `context` or `ttlMs`). */
export type VoiceDictationV2PermitIssued = {
  permit: string;
  url: string;
  /** Connect deadline (~60 s from issuance, ISO 8601). */
  expiresAt: string;
  /** Admitted hard session duration cap in seconds (`<= 600`, clamped by remaining quota or 180 s fail-open). */
  maxDurationSeconds: number;
  quota: VoiceDictationV2Quota;
  /** Server-authoritative dictation session ID (`permit.jti`) for feedback correlation (#wg-call:#6). */
  sessionId?: string;
  /** Server-generated 32-hex W3C trace ID forwarded via `?tp=` on `/v1/stream` (#wg-call:#6). */
  traceId?: string;
  /** Which stream route the server issued (`direct` vs `raft_edge`). */
  streamUrlSource?: VoiceStreamUrlSource;
};

/**
 * Canonical HTTP contract for `POST /api/voice/dictation/permits`
 * (v1 start/30 s renewals or v2 thin-client full-session start; always `Cache-Control: no-store`):
 *
 * - `201` (`v: 1` or omitted) -> {@link VoiceDictationPermitIssued} (`{ permit, url, ttlMs, expiresAt, quota, context? }`)
 * - `201` (`v: 2`) -> {@link VoiceDictationV2PermitIssued} (`{ permit, url, expiresAt, maxDurationSeconds, quota }`)
 * - `400` `invalid_request` -> unsupported language, invalid `channelId`, unsupported `v`, or unexpected body fields (strict object)
 * - `404` `voice_dictation_disabled` -> `voice_dictation_v1` flag is off OR caller is a guest
 *   (intentionally unified so guests cannot probe feature availability)
 * - `429` `dictation_rate_limited` -> burst guard exceeded (`10 / 60 s`); includes `Retry-After` + `retryAfterSeconds`
 * - `429` `dictation_quota_exceeded` -> daily UTC limit reached:
 *   - `v: 1`: Free `240` / Paid `1200` permits; `Retry-After` + `retryAfterSeconds` + `details: { used, limit, resetsAt }`
 *   - `v: 2`: Free `7200 s` / Paid `36000 s` (metered by `holt-live`); `Retry-After` + `retryAfterSeconds` + `details: { usedSeconds, limitSeconds, resetsAt }`
 * - `503` `voice_dictation_unavailable` -> server unconfigured, `holt-live` upstream failed, or `v: 2` requested while `holt-live` lacks v2 support
 *
 * When `channelId` is omitted or not accessible to the caller, the server still
 * issues the permit with {@link VOICE_DICTATION_FIXED_GLOSSARY} (plus any
 * caller-supplied `contactHints` / `draftBefore` / `draftAfter`, never revealing
 * unauthorized channel data).
 */
export type VoiceDictationRefusalCode =
  | "voice_dictation_disabled"
  | "invalid_request"
  | "dictation_quota_exceeded"
  | "dictation_rate_limited"
  | "voice_dictation_unavailable";
