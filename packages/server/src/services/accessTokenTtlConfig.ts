/**
 * Server-side lifetime configuration for `full`-session access tokens (#proj-desktop:#54).
 *
 * Security invariants:
 * - Default is `15m` (900 s), matching historical behavior.
 * - Only `scope === "full"` sessions whose `session_families.issued_client_platform`
 *   is `"desktop_app"` consult this config; `device` sessions, mobile (`ios`/`android`/
 *   `harmonyos`), web (`browser`/`pwa`), and legacy/unknown (`null`) sessions stay pinned
 *   to `DEFAULT_ACCESS_TOKEN_TTL_SECONDS` (`15m`). `issued_client_platform` is client
 *   self-declared at sign-in (`X-Raft-Client-Platform`, not verified identity) and
 *   immutable across refreshes; it is used solely for TTL scoping and must NEVER be
 *   treated as a permission or authorization basis.
 * - Can roll back to `15m` without a deploy via Feature Flag Admin (`kill_switch`,
 *   disabling `full_session_access_token_ttl_v0`, or setting variant `"15m"`).
 *   Rollback applies both to newly minted tokens AND to already-issued long
 *   tokens past the active TTL window on verification (clients auto-refresh on 401).
 * - Managed cloud deployments (`DEPLOYMENT_ENV=production|staging|release-qa`,
 *   matching Terraform's `infra/aws-server/envs`) NEVER read the self-hosted
 *   env fallback; only Feature Flag Admin can widen TTL there.
 * - `missing_flag` is checked before `evaluation.enabled` so even removing the
 *   key from `FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS` can never turn a missing row
 *   into 24h on staging.
 * - Any missing, disabled, kill-switched, out-of-range, malformed, or failed
 *   flag evaluation fails closed to `15m`.
 * - Every issued token's `exp` is clamped so it never exceeds its backing
 *   `sessions.expires_at`.
 */
import type { DatabaseExecutor } from "../db/index";
import type { SessionScope } from "../db/schema";
import {
  FLAG_READ_CACHE_TTL_MS,
  onCachedFlagForgotten,
} from "./featureFlagReadCache";
import {
  evaluateFeatureFlag,
  FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY,
} from "./featureFlagService";

export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const MIN_FULL_SESSION_ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const MAX_FULL_SESSION_ACCESS_TOKEN_TTL_SECONDS = 24 * 60 * 60;
export const ENABLED_DEFAULT_FULL_SESSION_ACCESS_TOKEN_TTL_SECONDS = 24 * 60 * 60;
export const RETIREMENT_ACCESS_TOKEN_MAX_AGE_SECONDS = 15 * 60;
export const FULL_SESSION_ACCESS_TOKEN_TTL_ENV = "FULL_SESSION_ACCESS_TOKEN_TTL_SECONDS";
/**
 * Sign-in client platform value eligible for extended access-token TTLs (#proj-desktop:#54).
 * `issued_client_platform` is client self-declared at sign-in (not verified identity),
 * immutable on refresh, used solely for TTL scoping, and never an authorization basis.
 */
export const EXTENDED_ACCESS_TOKEN_TTL_CLIENT_PLATFORM = "desktop_app" as const;

export function isEligibleForExtendedAccessTokenTtl(
  scope: SessionScope,
  issuedClientPlatform: string | null | undefined,
): boolean {
  return scope === "full" && issuedClientPlatform === EXTENDED_ACCESS_TOKEN_TTL_CLIENT_PLATFORM;
}

// The deployment names Terraform sets in `DEPLOYMENT_ENV` (`infra/aws-server/envs`).
// Defined locally rather than importing `apps/artifacts/contentWorker` so core
// services respect `app-module-boundaries`.
const MANAGED_CLOUD_DEPLOYMENTS: ReadonlySet<string> = new Set(["production", "staging", "release-qa"]);
const MAX_CACHED_USER_TTLS = 50_000;

let ttlCacheMs = process.env.NODE_ENV === "test" ? 0 : FLAG_READ_CACHE_TTL_MS;
let ttlCacheGeneration = 0;
const cachedTtlByUserId = new Map<string, { ttlSeconds: number; expiresAt: number }>();

export function clearAccessTokenTtlCache(): void {
  ttlCacheGeneration++;
  cachedTtlByUserId.clear();
}

export function __setAccessTokenTtlCacheTtlForTest(ms: number): void {
  ttlCacheMs = ms;
  clearAccessTokenTtlCache();
}

// Drop cached user TTLs immediately when Feature Flag Admin updates or
// kill-switches `full_session_access_token_ttl_v0` (featureFlagChangeNotifier.ts).
onCachedFlagForgotten(FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY, () => {
  clearAccessTokenTtlCache();
});

const NAMED_TTL_SECONDS: Readonly<Record<string, number>> = {
  "15m": 15 * 60,
  "30m": 30 * 60,
  "1h": 60 * 60,
  "2h": 2 * 60 * 60,
  "4h": 4 * 60 * 60,
  "6h": 6 * 60 * 60,
  "12h": 12 * 60 * 60,
  "24h": 24 * 60 * 60,
};

function isManagedCloudDeployment(env: NodeJS.ProcessEnv): boolean {
  const deployment = env.DEPLOYMENT_ENV?.trim().toLowerCase();
  return deployment ? MANAGED_CLOUD_DEPLOYMENTS.has(deployment) : false;
}

/**
 * Parse a configured full-session access token TTL into bounded seconds within
 * `[15m, 24h]`, or null for anything empty, malformed, or out of bounds.
 */
export function parseAccessTokenTtlSeconds(raw: string | null | undefined): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (Object.prototype.hasOwnProperty.call(NAMED_TTL_SECONDS, trimmed)) {
    return NAMED_TTL_SECONDS[trimmed]!;
  }
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (
    !Number.isSafeInteger(parsed)
    || parsed < MIN_FULL_SESSION_ACCESS_TOKEN_TTL_SECONDS
    || parsed > MAX_FULL_SESSION_ACCESS_TOKEN_TTL_SECONDS
  ) {
    return null;
  }
  return parsed;
}

/**
 * Resolve the configured TTL (seconds) for a `full`-scope session access token.
 *
 * Precedence:
 * 1. `kill_switch` always forces `15m`.
 * 2. `missing_flag` is checked BEFORE `evaluation.enabled`:
 *    - On managed cloud deployments (`DEPLOYMENT_ENV=production|staging`),
 *      always returns `15m` (never reads the env var and never inherits a
 *      staging default-on fallback).
 *    - On self-hosted/local deployments without a Flag Admin row, reads
 *      optional `FULL_SESSION_ACCESS_TOKEN_TTL_SECONDS` within `[900, 86400]`,
 *      otherwise `15m`.
 * 3. Existing Flag Admin row with `enabled: true` uses the parsed bounded
 *    `variant` (or `24h` when no variant is set; an invalid variant fails
 *    closed to `15m`).
 * 4. Any disabled flag or evaluation error fails closed to `15m`.
 */
export async function resolveFullSessionAccessTokenTtlSeconds(
  userId: string,
  options?: { env?: NodeJS.ProcessEnv; executor?: DatabaseExecutor },
): Promise<number> {
  const env = options?.env ?? process.env;
  try {
    const evaluation = await evaluateFeatureFlag(
      { key: FULL_SESSION_ACCESS_TOKEN_TTL_FEATURE_FLAG_KEY, userId },
      options?.executor,
      env,
    );
    if (evaluation.reason === "kill_switch") {
      return DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
    }
    if (evaluation.reason === "missing_flag") {
      if (isManagedCloudDeployment(env)) {
        return DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
      }
      return parseAccessTokenTtlSeconds(env[FULL_SESSION_ACCESS_TOKEN_TTL_ENV]) ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
    }
    if (evaluation.enabled) {
      if (typeof evaluation.variant === "string" && evaluation.variant.trim().length > 0) {
        return parseAccessTokenTtlSeconds(evaluation.variant) ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
      }
      return ENABLED_DEFAULT_FULL_SESSION_ACCESS_TOKEN_TTL_SECONDS;
    }
    return DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  } catch {
    return DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  }
}

/**
 * Cached variant of `resolveFullSessionAccessTokenTtlSeconds` for hot
 * verification paths. Shares the same 30s TTL and immediate
 * `forgetCachedFlags` invalidation as `featureFlagReadCache.ts`.
 */
export async function resolveCachedFullSessionAccessTokenTtlSeconds(
  userId: string,
  options?: { env?: NodeJS.ProcessEnv; executor?: DatabaseExecutor },
): Promise<number> {
  if (ttlCacheMs <= 0 || options?.env !== undefined || options?.executor !== undefined) {
    return resolveFullSessionAccessTokenTtlSeconds(userId, options);
  }
  const now = Date.now();
  const cached = cachedTtlByUserId.get(userId);
  if (cached && cached.expiresAt > now) {
    return cached.ttlSeconds;
  }
  const startedGen = ttlCacheGeneration;
  const ttlSeconds = await resolveFullSessionAccessTokenTtlSeconds(userId);
  if (ttlCacheGeneration === startedGen) {
    if (cachedTtlByUserId.size >= MAX_CACHED_USER_TTLS) {
      cachedTtlByUserId.clear();
    }
    cachedTtlByUserId.set(userId, { ttlSeconds, expiresAt: Date.now() + ttlCacheMs });
  }
  return ttlSeconds;
}

/**
 * Enforce active TTL caps on already-issued long-lived access tokens so
 * disabling or kill-switching `full_session_access_token_ttl_v0` takes effect
 * immediately on the next request instead of waiting up to 24h for existing
 * JWTs to expire (clients receive 401 and auto-refresh into a 15m token).
 *
 * Fast path: tokens whose lifetime (`exp - iat`) or current age (`now - iat`)
 * is within `15m` return `true` synchronously with zero cache or DB reads.
 */
export async function isAccessTokenWithinActiveTtlWindow(
  payload: { iat?: number; exp?: number },
  scope: SessionScope,
  issuedClientPlatform: string | null | undefined,
  userId: string,
  options?: { nowMs?: number; env?: NodeJS.ProcessEnv; executor?: DatabaseExecutor },
): Promise<boolean> {
  if (
    typeof payload.iat !== "number"
    || typeof payload.exp !== "number"
    || !Number.isFinite(payload.iat)
    || !Number.isFinite(payload.exp)
  ) {
    return true;
  }
  const tokenLifetimeSec = payload.exp - payload.iat;
  if (tokenLifetimeSec <= DEFAULT_ACCESS_TOKEN_TTL_SECONDS) {
    return true;
  }
  const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
  const ageSec = nowSec - payload.iat;
  if (ageSec <= DEFAULT_ACCESS_TOKEN_TTL_SECONDS) {
    return true;
  }
  if (!isEligibleForExtendedAccessTokenTtl(scope, issuedClientPlatform)) {
    return false;
  }
  const allowedTtlSeconds = await resolveCachedFullSessionAccessTokenTtlSeconds(userId, options);
  return ageSec <= allowedTtlSeconds;
}

/**
 * Bound a requested TTL so it stays within `[1, 24h]` and the resulting JWT `exp`
 * (`floor(nowMs / 1000) + ttlSeconds`) never exceeds `floor(sessionExpiresAt / 1000)`.
 */
export function clampAccessTokenTtlSeconds(
  requestedTtlSeconds: number,
  sessionExpiresAt?: Date,
  nowMs: number = Date.now(),
): number {
  const bounded = Number.isFinite(requestedTtlSeconds)
    ? Math.max(1, Math.min(MAX_FULL_SESSION_ACCESS_TOKEN_TTL_SECONDS, Math.floor(requestedTtlSeconds)))
    : DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  if (!sessionExpiresAt) return bounded;
  const sessionExpMs = sessionExpiresAt.getTime();
  if (!Number.isFinite(sessionExpMs)) return Math.min(bounded, DEFAULT_ACCESS_TOKEN_TTL_SECONDS);
  const nowSec = Math.floor(nowMs / 1000);
  const sessionExpSec = Math.floor(sessionExpMs / 1000);
  const remainingSec = Math.max(1, sessionExpSec - nowSec);
  return Math.min(bounded, remainingSec);
}
