// Composer voice dictation (#raft-feature-flag:#24): streaming speech-to-text
// via holt-live (`POST /v1/permits` + `wss://.../v1/stream`). The server mints
// a single-use 60 s permit bound to the authenticated human user (`sub`),
// `"dictation"` purpose, and server-assembled `hot` (fixed Raft glossary +
// visible conversation terms), metered per (user, server, UTC day) against
// daily permit limits. Audio streams directly from the browser to holt-live.
import { z } from "zod";
import { lazySchema } from "./lazySchema";
import type { VoiceDictationClientPolicy } from "./voiceDictationPolicy";

/** ISO-639-1 language hints accepted by holt-live dictation; unsupported tags are silently ignored by Raft server (#raft-feature-flag:#35). */
export const VOICE_DICTATION_LANGUAGES = ["zh", "en", "ja", "ko", "es", "pt", "ru", "fr", "de"] as const;
export type VoiceDictationLanguage = (typeof VOICE_DICTATION_LANGUAGES)[number];

/** Wire DoS cap on raw `language` hint strings sent to POST /api/voice/dictation/permits (#raft-feature-flag:#35). */
export const VOICE_DICTATION_LANGUAGE_MAX_WIRE_CHARS = 32;

const SUPPORTED_VOICE_DICTATION_LANGUAGES: ReadonlySet<string> = new Set(VOICE_DICTATION_LANGUAGES);
/**
 * Strict BCP-47 language tag shape: primary (2-3 letters), optional 4-letter
 * script, optional 2-letter or 3-digit region (e.g. `vi`, `fil`, `th-th`,
 * `ar-001`, `zh-hans-cn`). Validated BEFORE splitting or logging so malformed
 * tokens, phone numbers, SSNs, secrets, or arbitrary text are never echoed
 * into server traces or accepted as a language hint (#raft-feature-flag:#35).
 */
const BCP47_LANGUAGE_TAG_RE = /^[a-z]{2,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|[0-9]{3}))?$/;

/**
 * Normalize a client-supplied `language` hint leniently:
 * - Empty / whitespace-only -> omitted (auto-detect, nothing ignored).
 * - Non-BCP-47 strings -> silently dropped and logged as `"invalid"` (never
 *   echoed verbatim into traces).
 * - Valid BCP-47 tags whose primary subtag is in `VOICE_DICTATION_LANGUAGES`
 *   (e.g. `"zh"`, `"zh-CN"`, `"EN_US"`) -> `{ language }`.
 * - Valid BCP-47 tags for unsupported languages (e.g. `"vi"`, `"th-TH"`) ->
 *   silently dropped (`language: undefined`) and logged via `ignoredLanguage`.
 */
export function normalizeVoiceDictationLanguage(raw: string | undefined): {
  language?: VoiceDictationLanguage;
  ignoredLanguage?: string;
} {
  if (typeof raw !== "string") return {};
  const trimmed = raw.trim();
  if (trimmed.length === 0) return {};
  const normalized = trimmed.toLowerCase().replace(/_/g, "-");
  if (!BCP47_LANGUAGE_TAG_RE.test(normalized)) {
    return { ignoredLanguage: "invalid" };
  }
  const primary = normalized.split("-")[0] ?? "";
  if (SUPPORTED_VOICE_DICTATION_LANGUAGES.has(primary)) {
    return { language: primary as VoiceDictationLanguage };
  }
  return { ignoredLanguage: normalized };
}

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

import { VOICE_DICTATION_FIXED_GLOSSARY } from "./voiceDictationDictionary";
export { VOICE_DICTATION_FIXED_GLOSSARY };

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

/** Permit transport modes for `POST /api/voice/dictation/permits` (`"http"` requires `v: 2`, #wg-live:#42). */
export const VOICE_DICTATION_PERMIT_MODES = ["ws", "http"] as const;
export type VoiceDictationPermitMode = (typeof VOICE_DICTATION_PERMIT_MODES)[number];

export const voiceDictationPermitModeSchema = lazySchema("voiceDictationPermitModeSchema", () => z.enum(VOICE_DICTATION_PERMIT_MODES).meta({
  id: "VoiceDictationPermitMode",
  description: "Permit transport mode: 'ws' (default, realtime WebSocket stream on wss://.../v1/stream) or 'http' (v2-only weak-network whole-utterance upload on https://.../v1/dictate).",
}));

/** Request body for POST /api/voice/dictation/permits (v1 start/renewal or v2 thin-client start/HTTP fallback). */
export const voiceDictationPermitRequestSchema = lazySchema("voiceDictationPermitRequestSchema", () => z.strictObject({
  /**
   * Optional language hint (ISO-639-1 or BCP-47 tag, <= 32 chars).
   * Unsupported language tags are silently ignored server-side rather than
   * rejected with 400 so clients do not need a closed whitelist (#raft-feature-flag:#35).
   */
  language: z.string().max(VOICE_DICTATION_LANGUAGE_MAX_WIRE_CHARS).optional().meta({
    description: "Optional ISO-639-1 or BCP-47 language hint (<= 32 chars). Unsupported tags are silently ignored server-side rather than returning 400.",
  }),
  /** Optional current conversation UUID (channel, DM, thread, or task conversation). */
  channelId: z.uuid().optional().meta({
    description: "Optional accessible conversation UUID for server-side hotword/context assembly.",
  }),
  /** Protocol version: `1` (default, legacy renewal flow) or `2` (thin-client full-session flow). */
  v: z.int().min(1).max(2).optional().meta({
    description: "Protocol version: 1 (legacy 60 s renewal flow) or 2 (thin-client full-session flow).",
  }),
  /** Optional permit transport mode: `"ws"` (default) or `"http"` (valid ONLY when `v === 2`; #wg-live:#42). */
  mode: voiceDictationPermitModeSchema.optional(),
  /**
   * Optional dictation v3 reusable 1-hour WebSocket token request (#wg-live:#62).
   * Valid ONLY when `v === 2`, `mode !== "http"`, and no per-conversation /
   * per-utterance context fields (`channelId`, `draftBefore`, `draftAfter`,
   * `contactHints`) are provided — each stream carries its own context in its
   * `{deck:"start"}` frame.
   */
  reusable: z.boolean().optional().meta({
    description: "Optional dictation v3 reusable 1-hour WebSocket token request (valid ONLY when v === 2, mode !== 'http', and channelId / draftBefore / draftAfter / contactHints are omitted; #wg-live:#62).",
  }),
  /**
   * Optional read-only composer text before the caret (#wg-call:#9).
   * Wire length is DoS-bounded; inputs > 500 Unicode code points are silently
   * normalized to their tail rather than rejected with 400.
   */
  draftBefore: z.string().max(VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxDraftBeforeWireChars).optional().meta({
    description: "Optional read-only composer text before the caret (silently tail-truncated to 500 code points server-side).",
  }),
  /**
   * Optional read-only composer text immediately after the caret/selection (#wg-call:#19).
   * Wire length is DoS-bounded; inputs > 200 Unicode code points are silently
   * normalized to their head (preserving leading newlines) rather than rejected with 400.
   */
  draftAfter: z.string().max(VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxDraftAfterWireChars).optional().meta({
    description: "Optional read-only composer text after the caret/selection (silently head-truncated to 200 code points server-side).",
  }),
  /**
   * Optional caller-visible recent/frequent contact & channel names scoped to
   * the current Server (#wg-call:#9). Vocabulary hints only — never used for
   * ACL, membership, or @mention resolution. Oversized lists/entries are
   * silently normalized rather than rejected with 400.
   */
  contactHints: z.array(
    z.string().max(VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxContactHintWireChars),
  ).max(VOICE_DICTATION_CALLER_CONTEXT_LIMITS.maxContactHintsWireCount).optional().meta({
    description: "Optional Server-scoped contact/channel vocabulary hints (silently capped to 20 entries <= 64 code points server-side).",
  }),
}).refine((data) => data.mode !== "http" || data.v === 2, {
  message: "Permit mode 'http' requires v: 2.",
  path: ["mode"],
}).refine((data) => !data.reusable || (data.v === 2 && data.mode !== "http"), {
  message: "Reusable dictation permits require v: 2 and WS mode (not 'http').",
  path: ["reusable"],
}).refine(
  (data) => !data.reusable || (
    data.channelId === undefined
    && data.draftBefore === undefined
    && data.draftAfter === undefined
    && data.contactHints === undefined
  ),
  {
    message: "Reusable dictation permits must omit channelId, draftBefore, draftAfter, and contactHints (send context in each stream's start frame).",
    path: ["reusable"],
  },
).meta({ id: "VoiceDictationPermitRequest" }));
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
  /** Present when `url` is routed via `accel`: direct holt-live URL for client connect/TLS timeout fallback (#wg-live:#26). */
  fallbackUrl?: string;
  ttlMs: number;
  expiresAt: string;
  quota: VoiceDictationQuota;
  /** Present when an accessible `channelId` was supplied; forward verbatim in WS `start.context`. */
  context?: VoiceDictationContext;
  /** Server-authoritative dictation session ID (`permit.jti`) for feedback correlation (#wg-call:#6). */
  sessionId?: string;
  /** Server-generated 32-hex W3C trace ID forwarded via `?tp=` on `/v1/stream` (#wg-call:#6). */
  traceId?: string;
  /** Server-issued stream route label (`^[a-z0-9_]{1,32}$`, e.g. `direct`, `accel`); clients treat this as an open string (#raft-feature-flag:#34). */
  streamUrlSource?: string;
  /** Optional server-issued client timing & low-quota hint policy (#raft-feature-flag:#35). */
  clientPolicy?: VoiceDictationClientPolicy;
};

/** 201 from POST /api/voice/dictation/permits (`v: 2`, thin-client protocol; includes `reusable: true` & `ttlMs` for dictation v3 reusable tokens). */
export type VoiceDictationV2PermitIssued = {
  permit: string;
  url: string;
  /** Present when `url` is routed via `accel`: direct holt-live URL for client connect/TLS timeout fallback (#wg-live:#26). */
  fallbackUrl?: string;
  /** Token lifetime in ms (present on reusable v3 permits, e.g. `3600000`). */
  ttlMs?: number;
  /** Token expiry deadline (~60 s for single-use, ~1 h for reusable, ISO 8601). */
  expiresAt: string;
  /** Admitted hard session duration cap in seconds (`<= 600`, clamped by remaining quota or 180 s fail-open; re-checked per stream on `start` for reusable tokens). */
  maxDurationSeconds: number;
  quota: VoiceDictationV2Quota;
  /** Server-authoritative dictation session ID (`permit.jti`) for feedback correlation (#wg-call:#6); on reusable tokens this is the token's `jti` while each stream receives its own `session_id` in `ready`. */
  sessionId?: string;
  /** Server-generated 32-hex W3C trace ID forwarded via `?tp=` on `/v1/stream` or `traceparent` on `POST /v1/dictate` (#wg-call:#6, #wg-live:#42). */
  traceId?: string;
  /** Server-issued stream route label (`^[a-z0-9_]{1,32}$`, e.g. `direct`, `accel`); clients treat this as an open string (#raft-feature-flag:#34). */
  streamUrlSource?: string;
  /** Optional server-issued client timing & low-quota hint policy (#raft-feature-flag:#35). */
  clientPolicy?: VoiceDictationClientPolicy;
  /** Present and `true` ONLY when a dictation v3 reusable 1-hour WebSocket token was minted and confirmed by `holt-live` (#wg-live:#62). */
  reusable?: true;
};

/**
 * Canonical HTTP contract for `POST /api/voice/dictation/permits`
 * (v1 start/30 s renewals or v2 thin-client full-session / v3 reusable start; always `Cache-Control: no-store`):
 *
 * - `201` (`v: 1` or omitted) -> {@link VoiceDictationPermitIssued} (`{ permit, url, ttlMs, expiresAt, quota, context?, clientPolicy? }`)
 * - `201` (`v: 2`, `mode: "ws"` default or `mode: "http"`, optional `reusable: true`) -> {@link VoiceDictationV2PermitIssued} (`{ permit, url, ttlMs?, expiresAt, maxDurationSeconds, quota, clientPolicy?, reusable? }`)
 * - `400` `invalid_request` -> invalid `language` type/length, invalid `channelId`, unsupported `v` or `mode`, `mode: "http"` without `v: 2`, `reusable: true` without `v: 2` / with `mode: "http"` / with per-utterance context (`channelId`, `draftBefore`, `draftAfter`, `contactHints`), or unexpected body fields (strict object); unsupported language strings are silently ignored rather than 400 (#raft-feature-flag:#35)
 * - `404` `voice_dictation_disabled` -> `voice_dictation_v1` flag is off OR caller is a guest
 *   (intentionally unified so guests cannot probe feature availability)
 * - `404` `voice_dictation_http_fallback_disabled` -> `mode: "http"` requested while `dictation_http_fallback_v0` is off, missing, kill-switched, or errored (distinct from `voice_dictation_disabled` so clients only abandon fallback and never hide the dictation button; #wg-live:#42)
 * - `404` `voice_dictation_reusable_disabled` -> `reusable: true` requested while `dictation_reusable_permit_v0` is off, missing, kill-switched, or errored (distinct from `voice_dictation_disabled` so clients smoothly fall back to single-use `v: 2` permits and never hide the dictation button; #wg-live:#62)
 * - `429` `dictation_rate_limited` -> burst guard exceeded (`10 / 60 s`); includes `Retry-After` + `retryAfterSeconds`
 * - `429` `dictation_quota_exceeded` -> daily UTC limit reached:
 *   - `v: 1`: Free `240` / Paid `1200` permits; `Retry-After` + `retryAfterSeconds` + `details: { used, limit, resetsAt }`
 *   - `v: 2`: Free `7200 s` / Paid `36000 s` (metered by `holt-live`); `Retry-After` + `retryAfterSeconds` + `details: { usedSeconds, limitSeconds, resetsAt }`
 * - `503` `voice_dictation_unavailable` -> server unconfigured, `holt-live` upstream failed, `v: 2` / `mode: "http"` / `reusable: true` requested while `holt-live` lacks support (fail-closed when upstream omits `reusable: true`), or `holt-live` returned a mismatched URL scheme
 *
 * When `channelId` is omitted or not accessible to the caller, the server still
 * issues the permit with {@link VOICE_DICTATION_FIXED_GLOSSARY} (plus any
 * caller-supplied `contactHints` / `draftBefore` / `draftAfter`, never revealing
 * unauthorized channel data).
 */
export type VoiceDictationRefusalCode =
  | "voice_dictation_disabled"
  | "voice_dictation_http_fallback_disabled"
  | "voice_dictation_reusable_disabled"
  | "invalid_request"
  | "dictation_quota_exceeded"
  | "dictation_rate_limited"
  | "voice_dictation_unavailable";
