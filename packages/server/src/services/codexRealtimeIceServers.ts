/**
 * Server-side ephemeral WebRTC ICE/TURN server issuance for Codex Realtime
 * voice calls (#proj-mobile:#611, #wg-live:9ab73720).
 *
 * Phase 1 uses Cloudflare Realtime TURN (`CF_TURN_TOKEN_ID` + `CF_TURN_API_TOKEN`)
 * to mint short-lived credentials (max call duration + 10 min margin = 70 min)
 * via `generate-ice-servers`.
 * Designed to stay extensible so an optional secondary self-hosted coturn
 * provider (e.g. JP/SG) can be appended into the same `iceServers[]` response
 * with zero client changes if needed.
 *
 * Security & resilience invariants:
 * - Never logs `CF_TURN_API_TOKEN`, TURN `username`, or TURN `credential`.
 * - Always normalizes `urls` to `string[]` and accepts only `stun:` / `turn:` /
 *   `turns:` schemes (no whitespace or control chars) for Web/Kotlin/Swift parity.
 * - Fails open to `{ iceServers: [], expiresAt: null }` when unconfigured,
 *   misconfigured, or when Cloudflare's API times out / errors, so direct WebRTC
 *   calls are never blocked.
 */
import {
  CODEX_REALTIME_TURN_FETCH_TIMEOUT_MS,
  CODEX_REALTIME_TURN_TTL_SECONDS,
  type AgentCodexRealtimeIceServer,
  type AgentCodexRealtimeIceServersResponse,
} from "@botiverse/raft-shared";
import { codexRealtimeIceServersTotal, observeMetricSafely } from "../metrics";
import { serializeErrorForLog } from "../tracing/safeErrorLog";

const CF_RTC_TURN_BASE = "https://rtc.live.cloudflare.com/v1/turn/keys";
const CF_TOKEN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ICE_URL_SCHEME_RE = /^(?:stun|turns?):/i;
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f]/;
const MAX_ICE_SERVERS = 8;
const MAX_URLS_PER_SERVER = 16;
const MAX_URL_CHARS = 512;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 86_400;

export type CloudflareTurnConfigResult =
  | { readonly kind: "disabled" }
  | { readonly kind: "invalid"; readonly missingOrInvalid: readonly string[] }
  | { readonly kind: "configured"; readonly tokenId: string; readonly apiToken: string };

export function resolveCloudflareTurnConfig(
  env: NodeJS.ProcessEnv = process.env,
): CloudflareTurnConfigResult {
  const tokenId = (env.CF_TURN_TOKEN_ID ?? "").trim();
  const apiToken = (env.CF_TURN_API_TOKEN ?? "").trim();
  if (!tokenId && !apiToken) return { kind: "disabled" };

  const issues: string[] = [];
  if (!tokenId || !CF_TOKEN_ID_RE.test(tokenId)) issues.push("CF_TURN_TOKEN_ID");
  if (!apiToken || apiToken.length < 16 || CONTROL_OR_SPACE_RE.test(apiToken)) {
    issues.push("CF_TURN_API_TOKEN");
  }
  if (issues.length > 0) return { kind: "invalid", missingOrInvalid: issues };

  return { kind: "configured", tokenId, apiToken };
}

function isSafeIceUrl(raw: unknown): raw is string {
  return (
    typeof raw === "string"
    && raw.length > 0
    && raw.length <= MAX_URL_CHARS
    && ICE_URL_SCHEME_RE.test(raw)
    && !CONTROL_OR_SPACE_RE.test(raw)
  );
}

/**
 * Normalize Cloudflare's `iceServers` field (either a single object or an array)
 * into a bounded array of strict `{ urls: string[], username?, credential? }`
 * entries containing only `stun:` / `turn:` / `turns:` URLs.
 */
export function normalizeIceServers(raw: unknown): AgentCodexRealtimeIceServer[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : [];
  const out: AgentCodexRealtimeIceServer[] = [];
  for (const item of list) {
    if (out.length >= MAX_ICE_SERVERS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const rawUrls = typeof record.urls === "string"
      ? [record.urls]
      : Array.isArray(record.urls)
        ? record.urls
        : [];
    const urls: string[] = [];
    for (const candidate of rawUrls) {
      if (urls.length >= MAX_URLS_PER_SERVER) break;
      if (isSafeIceUrl(candidate)) urls.push(candidate);
    }
    if (urls.length === 0) continue;

    const entry: AgentCodexRealtimeIceServer = { urls };
    if (typeof record.username === "string" && record.username.length > 0) {
      entry.username = record.username;
    }
    if (typeof record.credential === "string" && record.credential.length > 0) {
      entry.credential = record.credential;
    }
    out.push(entry);
  }
  return out;
}

export function hasTurnServer(servers: readonly AgentCodexRealtimeIceServer[]): boolean {
  return servers.some((server) => server.urls.some((u) => /^turns?:/i.test(u)));
}

export interface FetchCloudflareTurnOptions {
  readonly ttlSeconds?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

const EMPTY_ICE_SERVERS: AgentCodexRealtimeIceServersResponse = {
  iceServers: [],
  expiresAt: null,
};

type IceServersMetricOutcome = "issued" | "degraded_empty";
type IceServersMetricReason =
  | "cloudflare"
  | "unconfigured"
  | "config_invalid"
  | "upstream_http_error"
  | "upstream_empty"
  | "fetch_error";

function recordIceServersOutcome(outcome: IceServersMetricOutcome, reason: IceServersMetricReason): void {
  observeMetricSafely(() => {
    codexRealtimeIceServersTotal.inc({ outcome, reason });
  });
}

/**
 * Mint ephemeral Cloudflare Realtime TURN credentials via `generate-ice-servers`.
 * Never throws: degrades cleanly to `{ iceServers: [], expiresAt: null }` on
 * unconfigured/invalid env, non-2xx responses, timeouts, or network errors.
 */
export async function fetchCloudflareTurnIceServers(
  env: NodeJS.ProcessEnv = process.env,
  options: FetchCloudflareTurnOptions = {},
): Promise<AgentCodexRealtimeIceServersResponse> {
  const cfg = resolveCloudflareTurnConfig(env);
  if (cfg.kind === "disabled") {
    recordIceServersOutcome("degraded_empty", "unconfigured");
    return { ...EMPTY_ICE_SERVERS, iceServers: [] };
  }
  if (cfg.kind === "invalid") {
    console.warn("[codex-realtime] Cloudflare TURN config invalid; degrading to direct WebRTC", {
      fields: cfg.missingOrInvalid,
    });
    recordIceServersOutcome("degraded_empty", "config_invalid");
    return { ...EMPTY_ICE_SERVERS, iceServers: [] };
  }

  const ttl = Math.max(
    MIN_TTL_SECONDS,
    Math.min(MAX_TTL_SECONDS, Math.floor(options.ttlSeconds ?? CODEX_REALTIME_TURN_TTL_SECONDS)),
  );
  const timeoutMs = Math.max(500, Math.floor(options.timeoutMs ?? CODEX_REALTIME_TURN_FETCH_TIMEOUT_MS));
  const fetchFn = options.fetchImpl ?? fetch;
  const nowFn = options.now ?? (() => Date.now());
  const issuedAtMs = nowFn();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchFn(`${CF_RTC_TURN_BASE}/${encodeURIComponent(cfg.tokenId)}/credentials/generate-ice-servers`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttl }),
      redirect: "error",
      signal: controller.signal,
    });
    if (!res.ok) {
      console.warn("[codex-realtime] Cloudflare TURN credential mint failed; degrading to direct WebRTC", {
        status: res.status,
      });
      recordIceServersOutcome("degraded_empty", "upstream_http_error");
      return { ...EMPTY_ICE_SERVERS, iceServers: [] };
    }
    const payload = (await res.json()) as { iceServers?: unknown } | null;
    const iceServers = normalizeIceServers(payload?.iceServers);
    if (iceServers.length === 0) {
      console.warn("[codex-realtime] Cloudflare TURN returned no valid iceServers; degrading to direct WebRTC");
      recordIceServersOutcome("degraded_empty", "upstream_empty");
      return { ...EMPTY_ICE_SERVERS, iceServers: [] };
    }
    const expiresAt = hasTurnServer(iceServers)
      ? new Date(issuedAtMs + ttl * 1_000).toISOString()
      : null;
    recordIceServersOutcome("issued", "cloudflare");
    return { iceServers, expiresAt };
  } catch (err) {
    console.warn(
      "[codex-realtime] Cloudflare TURN credential fetch error; degrading to direct WebRTC",
      serializeErrorForLog(err),
    );
    recordIceServersOutcome("degraded_empty", "fetch_error");
    return { ...EMPTY_ICE_SERVERS, iceServers: [] };
  } finally {
    clearTimeout(timer);
  }
}

export type IceServersProvider = () => Promise<AgentCodexRealtimeIceServersResponse>;

let testIceServersProvider: IceServersProvider | null = null;

/** Test seam: override the ICE/TURN server provider in API integration tests. */
export function setCodexRealtimeIceServersProviderForTests(provider: IceServersProvider | null): void {
  testIceServersProvider = provider;
}

export async function issueCodexRealtimeIceServers(
  env: NodeJS.ProcessEnv = process.env,
): Promise<AgentCodexRealtimeIceServersResponse> {
  if (testIceServersProvider) return testIceServersProvider();
  return fetchCloudflareTurnIceServers(env);
}
