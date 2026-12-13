/**
 * Country- and session-split routing policy for composer voice dictation via
 * an accelerator origin configured directly in the `dictation_via_accel_v0`
 * feature-flag variant (`#wg-live:#26`, `#wg-live:#66`).
 *
 * Security & fail-closed invariants:
 * - Viewer country MUST come from `requestIngress(req).country` (never raw
 *   untrusted request headers).
 * - Target URL comes directly from the `dictation_via_accel_v0` variant without
 *   domain/port/path allowlists so self-hosted and Raft operators can switch
 *   origins via feature flag alone; only values that are not parseable `ws://`
 *   or `wss://` URLs fail closed to the direct holt-live stream URL so broken
 *   config cannot break dictation.
 * - `kill_switch`, `missing_flag`, disabled flag, missing/unparseable variant,
 *   or missing country for country-scoped policies all fail closed to direct.
 * - Whenever `accel` is selected and differs from the direct URL, the permit
 *   includes `fallbackUrl` carrying that direct URL for client-side fallback.
 */
import { createHash } from "node:crypto";
import type {
  VoiceDictationClientPolicy,
  VoiceDictationPermitMode,
  VoiceDictationQuotaWarningLevel,
  VoiceStreamUrlSource,
} from "@botiverse/raft-shared";

const ISO_COUNTRY_CODE_RE = /^[A-Z]{2}$/;
const ACCEL_SCOPE_RE = /^(all|[a-z]{2}(?:,[a-z]{2})*)(?::(\d{1,3}))?$/i;
const ACCEL_WS_SCHEME_PREFIX_RE = /^wss?:\/\/[^/]/i;
const ACCEL_WS_FORBIDDEN_RAW_CHAR_RE = /[\u0000-\u001f\u007f\s#]/;
const ACCEL_WS_STREAM_PATH_SUFFIX = "/v1/stream";
const ACCEL_HTTP_DICTATE_PATH_SUFFIX = "/v1/dictate";
const URL_FORBIDDEN_RAW_CHAR_RE = /[\u0000-\u001f\u007f\\?#]/;

/**
 * Parse an accelerator WebSocket URL supplied by a `dictation_via_accel_v0`
 * variant (`#wg-live:#66`).
 *
 * Intentionally imposes NO hostname, port, path, credential, or query checks:
 * operators configure whichever WebSocket origin they run. Rejects only values
 * that cannot be parsed as a valid `ws://` or `wss://` WebSocket URL (including
 * `#` fragments, which WHATWG `new WebSocket()` rejects with `SyntaxError`),
 * returning the trimmed URL verbatim.
 */
export function parseDictationAccelUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || ACCEL_WS_FORBIDDEN_RAW_CHAR_RE.test(trimmed)) return null;
  if (!ACCEL_WS_SCHEME_PREFIX_RE.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return null;
  if (!parsed.hostname) return null;
  return trimmed;
}

/**
 * Strictly derive the HTTP fallback upload URL (`https://.../v1/dictate`) from
 * a `dictation_via_accel_v0` variant's `wss://.../v1/stream` URL using
 * `new URL(...)` (never raw string replacement; #wg-live:#42, Tenny msg=05d779f2).
 *
 * Requires `protocol === "wss:"`, no credentials/query/fragment/backslashes/control
 * characters, no empty path segments (`//`), and a pathname ending in `/v1/stream`.
 * Any parse failure, wrong scheme, extra URL components, or non-`/v1/stream`
 * pathname fails closed (`null`) so routing falls back to `holt-live`'s baseline
 * `https://.../v1/dictate` URL (`streamUrlSource: "direct"`).
 */
export function deriveDictationAccelHttpUrl(accelStreamUrl: string | null | undefined): string | null {
  if (typeof accelStreamUrl !== "string") return null;
  const trimmed = accelStreamUrl.trim();
  if (trimmed.length === 0 || URL_FORBIDDEN_RAW_CHAR_RE.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "wss:") return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname.includes("//") || !parsed.pathname.endsWith(ACCEL_WS_STREAM_PATH_SUFFIX)) return null;

  parsed.protocol = "https:";
  parsed.pathname = `${parsed.pathname.slice(0, -ACCEL_WS_STREAM_PATH_SUFFIX.length)}${ACCEL_HTTP_DICTATE_PATH_SUFFIX}`;
  if (parsed.protocol !== "https:") return null;
  return parsed.toString();
}

export type DictationAccelPolicy = (
  | { scope: "all"; percentage: number }
  | { scope: "countries"; countries: readonly string[]; percentage: number }
) & {
  /** Parseable `ws://` or `wss://` accelerator stream URL from the flag variant. */
  url: string;
};

function parseDictationAccelScope(
  raw: string,
): { scope: "all"; percentage: number } | { scope: "countries"; countries: readonly string[]; percentage: number } | null {
  const match = ACCEL_SCOPE_RE.exec(raw);
  if (!match) return null;

  const targetPart = match[1]!.toLowerCase();
  const pctRaw = match[2];
  const percentage = pctRaw === undefined ? 100 : Number(pctRaw);
  if (!Number.isInteger(percentage) || percentage < 0 || percentage > 100) {
    return null;
  }

  if (targetPart === "all") {
    return { scope: "all", percentage };
  }

  const countries = Array.from(new Set(targetPart.split(",").map((code) => code.toUpperCase())));
  if (countries.length === 0 || countries.some((code) => !ISO_COUNTRY_CODE_RE.test(code))) {
    return null;
  }
  return { scope: "countries", countries, percentage };
}

/**
 * Parse a `dictation_via_accel_v0` feature-flag variant string (`#wg-live:#66`).
 *
 * Accepted forms (trimmed):
 * - `<ws:// or wss:// url>` -> routes all countries at 100% to that URL verbatim
 * - `<scope> <ws:// or wss:// url>` -> where `<scope>` is case-insensitive:
 *   - `cn` / `cn:50` / `cn,hk:50` -> ISO-3166-1 alpha-2 country list + optional `%` (default 100)
 *   - `all` / `all:50` / `all:100` -> any country + optional `%`
 *
 * Missing/blank variants, variants without a parseable `ws://`/`wss://` URL,
 * out-of-range `%`, invalid country tokens, or extra tokens return `null` so
 * callers fail closed to the direct holt-live stream URL.
 */
export function parseDictationAccelPolicy(raw: string | null | undefined): DictationAccelPolicy | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const tokens = trimmed.split(/\s+/);
  if (tokens.length === 1) {
    const url = parseDictationAccelUrl(tokens[0]);
    if (!url) return null;
    return { scope: "all", percentage: 100, url };
  }

  if (tokens.length === 2) {
    const scope = parseDictationAccelScope(tokens[0]!);
    const url = parseDictationAccelUrl(tokens[1]);
    if (!scope || !url) return null;
    return { ...scope, url };
  }

  return null;
}

export function normalizeViewerCountry(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toUpperCase();
  return ISO_COUNTRY_CODE_RE.test(normalized) ? normalized : null;
}

/** Deterministic per-session bucket in `[0, 99]` from a permit `jti` (or random session key). */
export function computeDictationAccelSessionBucket(sessionKey: string): number {
  const digest = createHash("sha256")
    .update(`dictation_via_accel_v0:${sessionKey}`, "utf8")
    .digest();
  return digest.readUInt32BE(0) % 100;
}

export type DictationAccelFlagEvaluation = {
  enabled: boolean;
  reason?: string;
  variant?: string | null;
};

export type DictationStreamRoute = {
  url: string;
  fallbackUrl?: string;
  streamUrlSource: VoiceStreamUrlSource;
  viewerCountry: string | null;
};

export function selectDictationStreamRoute(input: {
  accelFlag: DictationAccelFlagEvaluation;
  viewerCountry: string | null | undefined;
  baselineUrl: string;
  sessionKey: string;
  /** Permit transport mode (`"ws"` default, or `"http"` for POST /v1/dictate; #wg-live:#42). */
  mode?: VoiceDictationPermitMode;
}): DictationStreamRoute {
  const viewerCountry = normalizeViewerCountry(input.viewerCountry);
  const baseline: DictationStreamRoute = {
    url: input.baselineUrl,
    streamUrlSource: "direct",
    viewerCountry,
  };

  if (
    input.accelFlag.reason === "kill_switch"
    || input.accelFlag.reason === "missing_flag"
    || !input.accelFlag.enabled
  ) {
    return baseline;
  }

  const policy = parseDictationAccelPolicy(input.accelFlag.variant);
  if (!policy || policy.percentage <= 0) {
    return baseline;
  }

  const mode: VoiceDictationPermitMode = input.mode ?? "ws";
  const targetAccelUrl = mode === "http"
    ? deriveDictationAccelHttpUrl(policy.url)
    : policy.url;

  if (!targetAccelUrl) {
    return baseline;
  }

  if (policy.scope === "countries") {
    if (!viewerCountry || !policy.countries.includes(viewerCountry)) {
      return baseline;
    }
  }

  if (policy.percentage < 100) {
    const bucket = computeDictationAccelSessionBucket(input.sessionKey);
    if (bucket >= policy.percentage) {
      return baseline;
    }
  }

  return {
    url: targetAccelUrl,
    ...(input.baselineUrl !== targetAccelUrl ? { fallbackUrl: input.baselineUrl } : {}),
    streamUrlSource: "accel",
    viewerCountry,
  };
}

export type DictationRouteTimingPolicy = Readonly<{
  connectTimeoutMs: number;
  fallbackAfterMs?: number;
  stopDrainTimeoutMs: number;
  stopPostRollMs: number;
  /** Logical pre-ready audio buffer window (ms) when dialing a single route without `fallbackUrl`. */
  preReadyBufferMs: number;
  /** Logical pre-ready audio buffer window (ms) when a distinct `fallbackUrl` is present. */
  fallbackPreReadyBufferMs?: number;
}>;

const DEFAULT_V1_STOP_DRAIN_TIMEOUT_MS = 6_500;
const BASE_SINGLE_ROUTE_TIMINGS: DictationRouteTimingPolicy = Object.freeze({
  connectTimeoutMs: 10_000,
  stopDrainTimeoutMs: 10_500,
  stopPostRollMs: 300,
  preReadyBufferMs: 10_000,
});

/**
 * Per-route client timing constants (#raft-feature-flag:#35).
 * Owned in code right alongside route selection (no per-field feature flags)
 * so Raft-managed routes and holt direct routes can tune timeouts independently.
 * Routes with a distinct `fallbackUrl` guarantee
 * `fallbackAfterMs <= connectTimeoutMs` and
 * `fallbackAfterMs + connectTimeoutMs <= fallbackPreReadyBufferMs` (4 s + 10 s <= 15 s).
 */
export const DICTATION_ROUTE_TIMING_POLICIES: Readonly<Record<VoiceStreamUrlSource, DictationRouteTimingPolicy>> = Object.freeze({
  direct: BASE_SINGLE_ROUTE_TIMINGS,
  internal: BASE_SINGLE_ROUTE_TIMINGS,
  accel: Object.freeze({
    connectTimeoutMs: 10_000,
    fallbackAfterMs: 4_000,
    stopDrainTimeoutMs: 10_500,
    stopPostRollMs: 300,
    preReadyBufferMs: 10_000,
    fallbackPreReadyBufferMs: 15_000,
  }),
});

export function buildDictationRouteClientPolicy(
  route: Pick<DictationStreamRoute, "streamUrlSource" | "fallbackUrl">,
  options: {
    version: 1 | 2;
    quotaWarning: VoiceDictationQuotaWarningLevel;
    opusEnabled?: boolean;
    httpFallbackEnabled?: boolean;
    reusablePermitEnabled?: boolean;
  },
): VoiceDictationClientPolicy {
  const base = DICTATION_ROUTE_TIMING_POLICIES[route.streamUrlSource];
  const hasFallbackUrl = Boolean(route.fallbackUrl);
  const fallbackAfterMs = hasFallbackUrl ? Math.min(base.fallbackAfterMs ?? 4_000, base.connectTimeoutMs) : undefined;
  const preReadyBufferMs = hasFallbackUrl
    ? Math.max(base.fallbackPreReadyBufferMs ?? base.preReadyBufferMs, (fallbackAfterMs ?? 0) + base.connectTimeoutMs)
    : Math.max(base.preReadyBufferMs, base.connectTimeoutMs);
  return {
    connectTimeoutMs: base.connectTimeoutMs,
    ...(fallbackAfterMs !== undefined ? { fallbackAfterMs } : {}),
    stopDrainTimeoutMs: options.version === 1 ? DEFAULT_V1_STOP_DRAIN_TIMEOUT_MS : base.stopDrainTimeoutMs,
    stopPostRollMs: base.stopPostRollMs,
    preReadyBufferMs,
    quotaWarning: options.quotaWarning,
    audioCodecs: options.opusEnabled === true ? ["opus", "pcm16"] : ["pcm16"],
    httpFallback: options.version === 2 && options.httpFallbackEnabled === true,
    reusablePermit: options.version === 2 && options.reusablePermitEnabled === true,
  };
}
