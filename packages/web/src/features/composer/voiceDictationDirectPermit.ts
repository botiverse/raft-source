// Permit request/response validation, URL construction, and error classification
// for direct-to-holt-live composer voice dictation (#raft-feature-flag:#24).
// Supports thin-client v2 primary permits with automatic single-retry fallback
// to v1 when a rolled-back Raft server or pre-v2 holt-live returns 400 or 503.
import {
  normalizeVoiceDictationContactHints,
  normalizeVoiceDictationDraftAfter,
  normalizeVoiceDictationDraftBefore,
  VOICE_DICTATION_LANGUAGES,
} from "@botiverse/raft-shared";
import type {
  VoiceDictationContext,
  VoiceDictationLanguage,
  VoiceDictationPermitIssued,
  VoiceDictationPermitRequest,
  VoiceDictationRefusalCode,
  VoiceDictationV2PermitIssued,
  VoiceStreamUrlSource,
} from "@botiverse/raft-shared";
import api from "../../api/client";
import { VOICE_DICTATION_ERROR_CODES } from "./voiceDictationTransport";
import type { VoiceDictationError } from "./voiceDictationTransport";

export type {
  VoiceDictationContext,
  VoiceDictationLanguage,
  VoiceDictationPermitIssued,
  VoiceDictationPermitRequest,
  VoiceDictationV2PermitIssued,
};

export type AnyVoiceDictationPermitIssued = VoiceDictationPermitIssued | VoiceDictationV2PermitIssued;

const PERMIT_ACCEPTED_LANGUAGES: ReadonlySet<string> = new Set(VOICE_DICTATION_LANGUAGES);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_639_1_RE = /^[a-z]{2}$/;

const REFUSAL_CODE_TO_ERROR: Record<VoiceDictationRefusalCode, VoiceDictationError["code"]> = {
  voice_dictation_disabled: "disabled",
  invalid_request: "invalid_request",
  dictation_quota_exceeded: "quota_exceeded",
  dictation_rate_limited: "rate_limited",
  voice_dictation_unavailable: "unavailable",
};

function isAcceptedDictationLanguage(lang: string): lang is VoiceDictationLanguage {
  return PERMIT_ACCEPTED_LANGUAGES.has(lang);
}

/** Normalize BCP-47 / ISO locale strings (e.g. `"zh-CN"` -> `"zh"`) to 2-letter ISO-639-1. */
export function normalizeDictationLanguage(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const primary = raw.trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return ISO_639_1_RE.test(primary) ? primary : undefined;
}

/**
 * Build the strict permit request body (omits non-UUID provisional draft keys,
 * unsupported language hints, and empty draft/contact hints). Omit `v` for v1
 * fallback so pre-`#17150` rolled-back servers whose strict schema rejects `v`
 * still accept the request.
 */
export function buildPermitRequestPayload(params: {
  channelId?: string;
  language?: string;
  v?: 1 | 2;
  draftBefore?: string;
  draftAfter?: string;
  contactHints?: readonly string[];
}): VoiceDictationPermitRequest {
  const payload: VoiceDictationPermitRequest = {};
  const normalizedLang = normalizeDictationLanguage(params.language);
  if (normalizedLang && isAcceptedDictationLanguage(normalizedLang)) {
    payload.language = normalizedLang;
  }
  const trimmedChannelId = params.channelId?.trim();
  if (trimmedChannelId && UUID_RE.test(trimmedChannelId)) {
    payload.channelId = trimmedChannelId;
  }
  if (params.v !== undefined) {
    payload.v = params.v;
  }
  const normalizedDraftBefore = normalizeVoiceDictationDraftBefore(params.draftBefore);
  if (normalizedDraftBefore) {
    payload.draftBefore = normalizedDraftBefore;
  }
  const normalizedDraftAfter = normalizeVoiceDictationDraftAfter(params.draftAfter);
  if (normalizedDraftAfter) {
    payload.draftAfter = normalizedDraftAfter;
  }
  const normalizedContactHints = normalizeVoiceDictationContactHints(params.contactHints);
  if (normalizedContactHints) {
    payload.contactHints = normalizedContactHints;
  }
  return payload;
}

/** True when a permit payload carries caller-supplied `draftBefore`, `draftAfter`, or `contactHints` (#wg-call:#9, #wg-call:#19). */
export function hasPermitCallerContext(payload: VoiceDictationPermitRequest): boolean {
  return payload.draftBefore !== undefined
    || payload.draftAfter !== undefined
    || (payload.contactHints !== undefined && payload.contactHints.length > 0);
}

/** Return a copy of `payload` without `draftBefore`, `draftAfter`, and `contactHints` for rolled-back server compatibility. */
export function stripPermitCallerContext(payload: VoiceDictationPermitRequest): VoiceDictationPermitRequest {
  const { draftBefore: _draftBefore, draftAfter: _draftAfter, contactHints: _hints, ...rest } = payload;
  return rest;
}

function isValidWssUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length === 0) return false;
  try {
    return new URL(raw).protocol === "wss:";
  } catch {
    return false;
  }
}

const TRACE_ID_RE = /^[0-9a-f]{32}$/i;

function parsePermitTrackingMeta(record: Record<string, unknown>): {
  sessionId?: string;
  traceId?: string;
  streamUrlSource?: VoiceStreamUrlSource;
} {
  const sessionId = typeof record.sessionId === "string" && record.sessionId.length > 0 && record.sessionId.length <= 128
    ? record.sessionId
    : undefined;
  const traceId = typeof record.traceId === "string" && TRACE_ID_RE.test(record.traceId)
    ? record.traceId.toLowerCase()
    : undefined;
  const streamUrlSource = record.streamUrlSource === "direct" || record.streamUrlSource === "raft_edge"
    ? record.streamUrlSource
    : undefined;
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(traceId ? { traceId } : {}),
    ...(streamUrlSource ? { streamUrlSource } : {}),
  };
}

function randomSpanIdHex(): string {
  const bytes = new Uint8Array(8);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex === "0000000000000000" ? "0000000000000001" : hex;
}

/** Validate and parse a `v: 1` `201` permit response at the trust boundary. */
export function parsePermitIssued(body: unknown): VoiceDictationPermitIssued | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const { permit, url, ttlMs, expiresAt, quota: quotaRaw, context: contextRaw } = record;
  if (typeof permit !== "string" || permit.length === 0 || !isValidWssUrl(url)) return null;
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) return null;
  if (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt))) return null;
  if (!quotaRaw || typeof quotaRaw !== "object" || Array.isArray(quotaRaw)) return null;
  const q = quotaRaw as Record<string, unknown>;
  if (
    typeof q.used !== "number" || !Number.isFinite(q.used)
    || typeof q.limit !== "number" || !Number.isFinite(q.limit)
    || typeof q.remaining !== "number" || !Number.isFinite(q.remaining)
    || typeof q.resetsAt !== "string" || q.resetsAt.length === 0
  ) {
    return null;
  }
  const context = contextRaw && typeof contextRaw === "object" && !Array.isArray(contextRaw)
    ? (contextRaw as VoiceDictationContext)
    : undefined;
  return {
    permit,
    url,
    ttlMs,
    expiresAt,
    quota: { used: q.used, limit: q.limit, remaining: q.remaining, resetsAt: q.resetsAt },
    ...(context ? { context } : {}),
    ...parsePermitTrackingMeta(record),
  };
}

/** Validate and parse a `v: 2` `201` thin-client permit response at the trust boundary. */
export function parseV2PermitIssued(body: unknown): VoiceDictationV2PermitIssued | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const { permit, url, expiresAt, maxDurationSeconds, quota: quotaRaw } = record;
  if (typeof permit !== "string" || permit.length === 0 || !isValidWssUrl(url)) return null;
  if (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt))) return null;
  if (typeof maxDurationSeconds !== "number" || !Number.isFinite(maxDurationSeconds) || maxDurationSeconds <= 0) {
    return null;
  }
  if (!quotaRaw || typeof quotaRaw !== "object" || Array.isArray(quotaRaw)) return null;
  const q = quotaRaw as Record<string, unknown>;
  if (
    typeof q.usedSeconds !== "number" || !Number.isFinite(q.usedSeconds)
    || typeof q.limitSeconds !== "number" || !Number.isFinite(q.limitSeconds)
    || typeof q.remainingSeconds !== "number" || !Number.isFinite(q.remainingSeconds)
    || typeof q.resetsAt !== "string" || q.resetsAt.length === 0
  ) {
    return null;
  }
  return {
    permit,
    url,
    expiresAt,
    maxDurationSeconds,
    quota: {
      usedSeconds: q.usedSeconds,
      limitSeconds: q.limitSeconds,
      remainingSeconds: q.remainingSeconds,
      resetsAt: q.resetsAt,
    },
    ...parsePermitTrackingMeta(record),
  };
}

/** Runtime type guard distinguishing a `v: 2` permit from a legacy `v: 1` permit. */
export function isV2PermitIssued(
  permit: AnyVoiceDictationPermitIssued,
): permit is VoiceDictationV2PermitIssued {
  return "maxDurationSeconds" in permit && typeof permit.maxDurationSeconds === "number";
}

/** Construct the authenticated `wss://.../v1/stream?permit=...` URL, rejecting non-`wss:` schemes. */
export function buildDictationStreamUrl(baseUrl: string, permit: string, traceId?: string): string {
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== "wss:") {
    throw new Error("Dictation stream URL must use wss:");
  }
  parsed.searchParams.set("permit", permit);
  if (traceId && TRACE_ID_RE.test(traceId)) {
    parsed.searchParams.set("tp", `00-${traceId.toLowerCase()}-${randomSpanIdHex()}-01`);
  }
  return parsed.toString();
}

function parsePositiveSeconds(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.ceil(value);
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

/**
 * True when a permit request failed with HTTP `400 invalid_request` (e.g.,
 * Desktop talking to a rolled-back/older Raft server whose `z.strictObject`
 * does not yet accept `draftBefore`, `draftAfter`, or `contactHints`).
 */
export function shouldStripPermitCallerContextOnError(error: unknown): boolean {
  if (isVoiceDictationError(error)) {
    return error.code === "invalid_request";
  }
  const response = (error as { response?: { status?: unknown; data?: Record<string, unknown> } } | null)?.response;
  if (!response) return false;
  if (response.status === 400) return true;
  return response.data?.code === "invalid_request";
}

/**
 * True when a `v: 2` permit request failed with `400` (rolled-back server
 * rejecting `v: 2`) or `503` (holt-live v2 unavailable / fail-closed guard),
 * triggering a single silent fallback retry without `v`.
 */
export function shouldFallbackToV1Permit(error: unknown): boolean {
  if (isVoiceDictationError(error)) {
    return error.code === "invalid_request" || error.code === "unavailable";
  }
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  return status === 400 || status === 503;
}

/** Map Axios / server refusal responses from `POST /api/voice/dictation/permits` to `VoiceDictationError`. */
export function classifyPermitError(error: unknown): VoiceDictationError {
  const response = (error as {
    response?: {
      status?: unknown;
      data?: Record<string, unknown>;
      headers?: Record<string, unknown>;
    };
  } | null)?.response;

  if (!response) return { code: "connection_lost" };
  const status = typeof response.status === "number" ? response.status : 0;
  const data = response.data && typeof response.data === "object" ? response.data : {};
  const code = typeof data.code === "string" ? data.code : "";
  const retryAfterSeconds = parsePositiveSeconds(data.retryAfterSeconds)
    ?? parsePositiveSeconds(response.headers?.["retry-after"]);

  const mappedCode = Object.hasOwn(REFUSAL_CODE_TO_ERROR, code)
    ? REFUSAL_CODE_TO_ERROR[code as VoiceDictationRefusalCode]
    : undefined;

  if (mappedCode === "disabled" || status === 404) {
    return { code: "disabled" };
  }
  if (mappedCode === "invalid_request" || status === 400) {
    return { code: "invalid_request" };
  }
  if (mappedCode === "quota_exceeded") {
    const details = data.details && typeof data.details === "object"
      ? (data.details as Record<string, unknown>)
      : null;
    const quota = details && typeof details.resetsAt === "string"
      ? typeof details.usedSeconds === "number" && typeof details.limitSeconds === "number"
        ? { used: details.usedSeconds, limit: details.limitSeconds, resetsAt: details.resetsAt, unit: "seconds" as const }
        : typeof details.used === "number" && typeof details.limit === "number"
          ? { used: details.used, limit: details.limit, resetsAt: details.resetsAt }
          : undefined
      : undefined;
    return {
      code: "quota_exceeded",
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      ...(quota ? { quota } : {}),
    };
  }
  if (mappedCode === "rate_limited" || status === 429) {
    return {
      code: "rate_limited",
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    };
  }
  if (mappedCode === "unavailable" || status === 503) {
    return { code: "unavailable" };
  }
  return { code: "failed" };
}

/** Map upstream WS `{ deck: "error" | "failed", code }` frames (v2 closed set + v1 legacy). */
export function classifyUpstreamFrameError(codeRaw: unknown): VoiceDictationError {
  const code = typeof codeRaw === "string" ? codeRaw.toLowerCase() : "";
  if (code === "session_limit_reached") return { code: "session_limit_reached" };
  if (code === "busy") return { code: "busy" };
  if (code.includes("quota")) return { code: "quota_exceeded" };
  if (code.includes("rate")) return { code: "rate_limited" };
  if (code.includes("unavailable") || code.includes("upstream")) return { code: "unavailable" };
  return { code: "connection_lost" };
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; code?: unknown };
  return err.name === "AbortError" || err.name === "CanceledError" || err.code === "ERR_CANCELED";
}

const VOICE_DICTATION_ERROR_CODE_SET: ReadonlySet<string> = new Set(VOICE_DICTATION_ERROR_CODES);

export function isVoiceDictationError(value: unknown): value is VoiceDictationError {
  if (typeof value !== "object" || value === null) return false;
  if ("isAxiosError" in value && (value as { isAxiosError?: unknown }).isAxiosError) return false;
  if ("response" in value && (value as { response?: unknown }).response !== undefined) return false;
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" && VOICE_DICTATION_ERROR_CODE_SET.has(code);
}

export async function defaultRequestPermit(
  serverId: string,
  payload: VoiceDictationPermitRequest,
  signal: AbortSignal,
): Promise<AnyVoiceDictationPermitIssued> {
  const response = await api.post<unknown>("/voice/dictation/permits", payload, {
    headers: { "X-Server-Id": serverId },
    signal,
  });
  const issued = payload.v === 2
    ? parseV2PermitIssued(response.data)
    : parsePermitIssued(response.data);
  if (!issued) {
    const invalidError: VoiceDictationError = { code: "failed" };
    throw invalidError;
  }
  return issued;
}
