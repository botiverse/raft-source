import { computeMediaCacheTag, type MediaBucketTag } from "@botiverse/raft-shared/src/mediaSignedUrl";
import {
  mediaCdnPurgeFailuresTotal,
  mediaCdnPurgeRetriesTotal,
} from "../metrics";
import { resolvePublicAssetUrl } from "./storageService";

export const IMMUTABLE_PUBLIC_ASSET_CACHE_CONTROL = "public, max-age=31536000, s-maxage=86400, immutable";
export const MEDIA_CDN_SECOND_PURGE_DELAY_MS = 30_000;

const CF_PURGE_MAX_FILES_PER_REQUEST = 100;
export const CF_PURGE_MAX_TAGS_PER_REQUEST = 30;
const CF_PURGE_DEFAULT_TIMEOUT_MS = 5_000;
export const CF_PURGE_DEFAULT_MAX_RATE_LIMIT_RETRIES = 3;
const CF_PURGE_DEFAULT_BASE_RETRY_DELAY_MS = 1_000;
export const CF_PURGE_MAX_RETRY_AFTER_MS = 60_000;
const CF_ZONE_ID_RE = /^[a-f0-9]{32}$/i;
const CF_TOKEN_RE = /^[\x21-\x7e]+$/;

export type PublicCdnPurgeConfig =
  | { kind: "disabled" }
  | { kind: "incomplete"; missing: string[] }
  | { kind: "invalid"; reason: string }
  | { kind: "configured"; zoneId: string; token: string };

const _loggedConfigWarnings = new Set<string>();

function warnConfigOnce(key: string, message: string, details: Record<string, unknown>): void {
  if (_loggedConfigWarnings.has(key)) return;
  _loggedConfigWarnings.add(key);
  console.warn(message, details);
}

/**
 * Configuration for purging objects from the public CDN zone (`CDN_BASE_URL`).
 * Both `CF_CDN_ZONE_ID` and `CF_CDN_PURGE_TOKEN` are required; partial or
 * invalid settings fail closed so we never emit 1-year `immutable` caching
 * without working deletion purge (#raft-architecture:#56).
 */
export function resolvePublicCdnPurgeConfig(env: NodeJS.ProcessEnv = process.env): PublicCdnPurgeConfig {
  const zoneId = env.CF_CDN_ZONE_ID?.trim() || undefined;
  const token = env.CF_CDN_PURGE_TOKEN?.trim() || undefined;
  if (!zoneId && !token) return { kind: "disabled" };
  if (!zoneId || !token) {
    const missing = [
      ...(!zoneId ? ["CF_CDN_ZONE_ID"] : []),
      ...(!token ? ["CF_CDN_PURGE_TOKEN"] : []),
    ];
    warnConfigOnce(
      `incomplete:${missing.join(",")}`,
      "[CDN Purge] Public CDN purge configuration is incomplete; immutable cache headers and purge remain off",
      { missing },
    );
    return { kind: "incomplete", missing };
  }
  if (!CF_ZONE_ID_RE.test(zoneId)) {
    warnConfigOnce(
      "invalid:zone_id",
      "[CDN Purge] CF_CDN_ZONE_ID is not a valid 32-hex Cloudflare zone id; immutable cache headers and purge remain off",
      {},
    );
    return { kind: "invalid", reason: "invalid_zone_id" };
  }
  if (!CF_TOKEN_RE.test(token)) {
    warnConfigOnce(
      "invalid:purge_token",
      "[CDN Purge] CF_CDN_PURGE_TOKEN must be printable non-whitespace ASCII; immutable cache headers and purge remain off",
      {},
    );
    return { kind: "invalid", reason: "invalid_purge_token" };
  }
  return { kind: "configured", zoneId, token };
}

function hasHttpsCdnBaseUrl(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CDN_BASE_URL?.trim();
  if (!raw) return false;
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}

export function isPublicCdnPurgeConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolvePublicCdnPurgeConfig(env).kind === "configured" && hasHttpsCdnBaseUrl(env);
}

/**
 * `Cache-Control` header for immutable public hash-path assets (user/agent
 * avatars, server icons, integration logos). Splits browser cache (1 year,
 * `immutable`) from CDN edge cache (`s-maxage=86400`, 1 day) so a best-effort
 * Cloudflare purge failure is capped at 1 day rather than 1 year.
 * Returns `undefined` until public CDN deletion purge is configured so replaced
 * or deleted avatars cannot linger at the edge without purge.
 *
 * Attachment thumbnails (`thumbs/`, `content/v2/thumbs/`) and DB-gated
 * external avatars (`/api/external-avatars/`) must NEVER use this.
 */
export function publicImmutableAssetCacheControl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return isPublicCdnPurgeConfigured(env) ? IMMUTABLE_PUBLIC_ASSET_CACHE_CONTROL : undefined;
}

type PurgeFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type PurgeSleep = (ms: number) => Promise<void>;

const defaultPurgeSleep: PurgeSleep = (ms) => (
  ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms))
);

let _testFetchImpl: PurgeFetch | null = null;
let _testTwoPassScheduler: TwoPassMediaPurgeScheduler | null = null;
let _testSleepImpl: PurgeSleep | null = null;

export function __setPublicCdnPurgeFetchForTests(fetchImpl: PurgeFetch | null): void {
  _testFetchImpl = fetchImpl;
}

export function __setMediaCdnTwoPassSchedulerForTests(scheduler: TwoPassMediaPurgeScheduler | null): void {
  _testTwoPassScheduler = scheduler;
}

export function __setMediaCdnPurgeSleepForTests(sleepImpl: PurgeSleep | null): void {
  _testSleepImpl = sleepImpl;
}

export function resetPublicCdnPurgeForTests(): void {
  _testFetchImpl = null;
  _testTwoPassScheduler = null;
  _testSleepImpl = null;
  _loggedConfigWarnings.clear();
}

export type PublicCdnPurgeResult =
  | { ok: true; purgedCount: number; skipped?: boolean; reason?: string }
  | { ok: false; purgedCount: number; reason: string; status?: number };

export interface MediaCdnTagPurgeBatchFailure {
  readonly batchSize: number;
  readonly reason: string;
  readonly status?: number;
}

export type MediaCdnTagPurgeResult =
  | {
    ok: true;
    purgedCount: number;
    batchCount: number;
    skipped?: boolean;
    reason?: string;
    failedBatches: readonly MediaCdnTagPurgeBatchFailure[];
  }
  | {
    ok: false;
    purgedCount: number;
    batchCount: number;
    reason: string;
    status?: number;
    failedBatches: readonly MediaCdnTagPurgeBatchFailure[];
  };

/**
 * Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) into a
 * clamped delay in milliseconds (`0..CF_PURGE_MAX_RETRY_AFTER_MS`), or `null`
 * if missing/unparseable.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(CF_PURGE_MAX_RETRY_AFTER_MS, seconds * 1_000);
  }
  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedDateMs)) return null;
  return Math.max(0, Math.min(CF_PURGE_MAX_RETRY_AFTER_MS, parsedDateMs - nowMs));
}

/**
 * Purge public CDN URLs for the given storage keys via Cloudflare's single-file
 * purge API (`POST /zones/:zoneId/purge_cache` with `{ files }`). Callers must
 * delete the R2 object BEFORE invoking this so concurrent cache misses cannot
 * refill the edge cache.
 */
export async function purgePublicCdnAssetKeys(
  keys: readonly (string | null | undefined)[],
  options: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: PurgeFetch;
    timeoutMs?: number;
  } = {},
): Promise<PublicCdnPurgeResult> {
  const env = options.env ?? process.env;
  const config = resolvePublicCdnPurgeConfig(env);
  if (config.kind !== "configured") {
    return { ok: true, purgedCount: 0, skipped: true, reason: config.kind };
  }

  const urls = [...new Set(
    keys
      .map((key) => resolvePublicAssetUrl(key, env))
      .filter((url): url is string => typeof url === "string" && url.startsWith("https://")),
  )];
  if (urls.length === 0) {
    return { ok: true, purgedCount: 0, skipped: true, reason: "no_public_urls" };
  }

  const fetchImpl = options.fetchImpl ?? _testFetchImpl ?? (globalThis.fetch.bind(globalThis) as PurgeFetch);
  const timeoutMs = options.timeoutMs ?? CF_PURGE_DEFAULT_TIMEOUT_MS;
  const endpoint = `https://api.cloudflare.com/client/v4/zones/${config.zoneId}/purge_cache`;

  let purgedCount = 0;
  for (let start = 0; start < urls.length; start += CF_PURGE_MAX_FILES_PER_REQUEST) {
    const batch = urls.slice(start, start + CF_PURGE_MAX_FILES_PER_REQUEST);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ files: batch }),
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        console.warn("[CDN Purge] Cloudflare purge_cache returned non-OK status", {
          status: response.status,
          batchSize: batch.length,
        });
        return { ok: false, purgedCount, reason: "http_error", status: response.status };
      }
      const payload = await response.json().catch(() => null) as { success?: unknown } | null;
      if (payload?.success !== true) {
        console.warn("[CDN Purge] Cloudflare purge_cache reported unsuccessful response", {
          batchSize: batch.length,
        });
        return { ok: false, purgedCount, reason: "api_error" };
      }
      purgedCount += batch.length;
    } catch (error) {
      const timedOut = controller.signal.aborted;
      console.warn("[CDN Purge] Cloudflare purge_cache request failed", {
        timedOut,
        batchSize: batch.length,
        errorName: error instanceof Error ? error.name : "unknown",
      });
      return { ok: false, purgedCount, reason: timedOut ? "timeout" : "network_error" };
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: true, purgedCount };
}

export async function purgePublicCdnAssetKeyBestEffort(key: string | null | undefined): Promise<void> {
  if (!key) return;
  try {
    await purgePublicCdnAssetKeys([key]);
  } catch (error) {
    console.warn("[CDN Purge] Unexpected error purging public CDN asset", {
      errorName: error instanceof Error ? error.name : "unknown",
    });
  }
}

/**
 * Configuration for purging private edge-signed media entries from the
 * `raft-media` Cloudflare zone via `Cache-Tag` (`CF_MEDIA_ZONE_ID` +
 * `CF_MEDIA_PURGE_TOKEN`). Fails closed if either variable is missing or invalid.
 */
export function resolveMediaCdnPurgeConfig(env: NodeJS.ProcessEnv = process.env): PublicCdnPurgeConfig {
  const zoneId = env.CF_MEDIA_ZONE_ID?.trim() || undefined;
  const token = env.CF_MEDIA_PURGE_TOKEN?.trim() || undefined;
  if (!zoneId && !token) return { kind: "disabled" };
  if (!zoneId || !token) {
    const missing = [
      ...(!zoneId ? ["CF_MEDIA_ZONE_ID"] : []),
      ...(!token ? ["CF_MEDIA_PURGE_TOKEN"] : []),
    ];
    warnConfigOnce(
      `media:incomplete:${missing.join(",")}`,
      "[Media CDN Purge] Media CDN purge configuration is incomplete; edge Cache-Tag purge remains off",
      { missing },
    );
    return { kind: "incomplete", missing };
  }
  if (!CF_ZONE_ID_RE.test(zoneId)) {
    warnConfigOnce(
      "media:invalid:zone_id",
      "[Media CDN Purge] CF_MEDIA_ZONE_ID is not a valid 32-hex Cloudflare zone id; edge Cache-Tag purge remains off",
      {},
    );
    return { kind: "invalid", reason: "invalid_zone_id" };
  }
  if (!CF_TOKEN_RE.test(token)) {
    warnConfigOnce(
      "media:invalid:purge_token",
      "[Media CDN Purge] CF_MEDIA_PURGE_TOKEN must be printable non-whitespace ASCII; edge Cache-Tag purge remains off",
      {},
    );
    return { kind: "invalid", reason: "invalid_purge_token" };
  }
  return { kind: "configured", zoneId, token };
}

export function isMediaCdnPurgeConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveMediaCdnPurgeConfig(env).kind === "configured";
}

/**
 * Purge `raft-media` edge cache entries by deterministic `Cache-Tag`
 * (`POST /zones/:zoneId/purge_cache` with `{ tags }`, max 30 tags/request).
 *
 * Each 30-tag batch runs independently so one failure never skips subsequent
 * batches. On HTTP 429, backs off according to `Retry-After` (or exponential
 * backoff if absent) and retries up to `maxRateLimitRetries` times before
 * recording a failure.
 */
export async function purgeMediaCdnCacheTags(
  tags: readonly (string | null | undefined)[],
  options: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: PurgeFetch;
    timeoutMs?: number;
    maxRateLimitRetries?: number;
    baseRetryDelayMs?: number;
    sleepImpl?: PurgeSleep;
    nowMs?: () => number;
    pass?: "first" | "second";
  } = {},
): Promise<MediaCdnTagPurgeResult> {
  const env = options.env ?? process.env;
  const config = resolveMediaCdnPurgeConfig(env);
  if (config.kind !== "configured") {
    return { ok: true, purgedCount: 0, batchCount: 0, skipped: true, reason: config.kind, failedBatches: [] };
  }

  const uniqueTags = [...new Set(
    tags.map((t) => (t ?? "").trim()).filter((t) => t.length > 0),
  )];
  if (uniqueTags.length === 0) {
    return { ok: true, purgedCount: 0, batchCount: 0, skipped: true, reason: "no_tags", failedBatches: [] };
  }

  const fetchImpl = options.fetchImpl ?? _testFetchImpl ?? (globalThis.fetch.bind(globalThis) as PurgeFetch);
  const sleepImpl = options.sleepImpl ?? _testSleepImpl ?? defaultPurgeSleep;
  const timeoutMs = options.timeoutMs ?? CF_PURGE_DEFAULT_TIMEOUT_MS;
  const maxRateLimitRetries = options.maxRateLimitRetries ?? CF_PURGE_DEFAULT_MAX_RATE_LIMIT_RETRIES;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? CF_PURGE_DEFAULT_BASE_RETRY_DELAY_MS;
  const nowMs = options.nowMs ?? Date.now;
  const endpoint = `https://api.cloudflare.com/client/v4/zones/${config.zoneId}/purge_cache`;

  let purgedCount = 0;
  let batchCount = 0;
  const failedBatches: MediaCdnTagPurgeBatchFailure[] = [];

  for (let start = 0; start < uniqueTags.length; start += CF_PURGE_MAX_TAGS_PER_REQUEST) {
    const batch = uniqueTags.slice(start, start + CF_PURGE_MAX_TAGS_PER_REQUEST);
    batchCount += 1;

    for (let attempt = 0; attempt <= maxRateLimitRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let retryDelayMs: number | null = null;
      try {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ tags: batch }),
          signal: controller.signal,
        });
        if (response.status === 429) {
          await response.body?.cancel().catch(() => undefined);
          if (attempt < maxRateLimitRetries) {
            mediaCdnPurgeRetriesTotal.inc({ pass: options.pass ?? "first", reason: "rate_limited" });
            retryDelayMs = parseRetryAfterMs(response.headers.get("retry-after"), nowMs())
              ?? Math.min(CF_PURGE_MAX_RETRY_AFTER_MS, baseRetryDelayMs * (2 ** attempt));
          } else {
            console.warn("[Media CDN Purge] Cloudflare purge_cache(tags) remained rate-limited after retries", {
              status: 429,
              batchSize: batch.length,
              attempts: attempt + 1,
            });
            failedBatches.push({ batchSize: batch.length, reason: "rate_limited", status: 429 });
          }
        } else if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          console.warn("[Media CDN Purge] Cloudflare purge_cache(tags) returned non-OK status", {
            status: response.status,
            batchSize: batch.length,
          });
          failedBatches.push({ batchSize: batch.length, reason: "http_error", status: response.status });
        } else {
          const payload = await response.json().catch(() => null) as { success?: unknown } | null;
          if (payload?.success !== true) {
            console.warn("[Media CDN Purge] Cloudflare purge_cache(tags) reported unsuccessful response", {
              batchSize: batch.length,
            });
            failedBatches.push({ batchSize: batch.length, reason: "api_error" });
          } else {
            purgedCount += batch.length;
          }
        }
      } catch (error) {
        const timedOut = controller.signal.aborted;
        console.warn("[Media CDN Purge] Cloudflare purge_cache(tags) request failed", {
          timedOut,
          batchSize: batch.length,
          errorName: error instanceof Error ? error.name : "unknown",
        });
        failedBatches.push({ batchSize: batch.length, reason: timedOut ? "timeout" : "network_error" });
      } finally {
        clearTimeout(timer);
      }

      if (retryDelayMs !== null) {
        await sleepImpl(retryDelayMs);
        continue;
      }
      break;
    }
  }

  if (failedBatches.length > 0) {
    const firstFailure = failedBatches[0]!;
    return {
      ok: false,
      purgedCount,
      batchCount,
      reason: firstFailure.reason,
      ...(firstFailure.status !== undefined ? { status: firstFailure.status } : {}),
      failedBatches,
    };
  }

  return { ok: true, purgedCount, batchCount, failedBatches: [] };
}

export type TwoPassMediaPurgeScheduler = (fn: () => void, delayMs: number) => void;

const defaultTwoPassScheduler: TwoPassMediaPurgeScheduler = (fn, delayMs) => {
  const timer = setTimeout(fn, delayMs);
  timer.unref?.();
};

/**
 * Two-pass Cloudflare Cache-Tag purge for a batch of deleted private attachment
 * tags (Design v6 §4.2, cross-object 30-tag batching + 429 Retry-After backoff):
 * - Pass #1 runs immediately in 30-tag batches after deleting active bytes.
 * - Pass #2 runs +30s later in a single scheduled batched pass (closing the
 *   Worker's <=15s in-flight `caches.default.put` race window).
 *
 * `slock_media_cdn_purge_failures_total` is incremented only when a batch still
 * fails after exhausting 429 retries.
 *
 * Pass #2 uses an in-process timer (`setTimeout` + `unref`) and is lost if the
 * server restarts during that 30-second window. That tradeoff is acceptable
 * because `raft-media` serves a cached copy only when presented with a valid
 * signed URL (max ~1 hour TTL, never re-signed after revocation).
 */
export async function purgeMediaCdnTagsTwoPass(params: {
  tags: readonly (string | null | undefined)[];
  env?: NodeJS.ProcessEnv;
  fetchImpl?: PurgeFetch;
  timeoutMs?: number;
  secondPassDelayMs?: number;
  scheduleSecondPass?: TwoPassMediaPurgeScheduler;
  maxRateLimitRetries?: number;
  baseRetryDelayMs?: number;
  sleepImpl?: PurgeSleep;
  nowMs?: () => number;
}): Promise<{
  tags: string[];
  firstPass: MediaCdnTagPurgeResult;
  secondPassScheduled: boolean;
}> {
  const env = params.env ?? process.env;
  const uniqueTags = [...new Set(
    params.tags.map((t) => (t ?? "").trim()).filter((t) => t.length > 0),
  )];
  const purgeOptions = {
    env,
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
    maxRateLimitRetries: params.maxRateLimitRetries,
    baseRetryDelayMs: params.baseRetryDelayMs,
    sleepImpl: params.sleepImpl,
    nowMs: params.nowMs,
  };
  const firstPass = await purgeMediaCdnCacheTags(uniqueTags, { ...purgeOptions, pass: "first" });
  for (const failed of firstPass.failedBatches) {
    mediaCdnPurgeFailuresTotal.inc({ pass: "first", reason: failed.reason });
  }

  if (!isMediaCdnPurgeConfigured(env) || uniqueTags.length === 0) {
    return { tags: uniqueTags, firstPass, secondPassScheduled: false };
  }

  const schedule = params.scheduleSecondPass ?? _testTwoPassScheduler ?? defaultTwoPassScheduler;
  const delayMs = params.secondPassDelayMs ?? MEDIA_CDN_SECOND_PURGE_DELAY_MS;
  schedule(() => {
    void purgeMediaCdnCacheTags(uniqueTags, { ...purgeOptions, pass: "second" }).then((result) => {
      for (const failed of result.failedBatches) {
        mediaCdnPurgeFailuresTotal.inc({ pass: "second", reason: failed.reason });
      }
      if (!result.ok) {
        console.warn("[Media CDN Purge] Second-pass Cache-Tag purge reported failure", {
          reason: result.reason,
          status: result.status,
          failedBatchCount: result.failedBatches.length,
        });
      }
    }).catch((error) => {
      mediaCdnPurgeFailuresTotal.inc({ pass: "second", reason: "unexpected_error" });
      console.warn("[Media CDN Purge] Second-pass Cache-Tag purge threw", {
        errorName: error instanceof Error ? error.name : "unknown",
      });
    });
  }, delayMs);

  return { tags: uniqueTags, firstPass, secondPassScheduled: true };
}

/**
 * Convenience wrapper for purging a single private attachment object in two
 * passes (delegates to `purgeMediaCdnTagsTwoPass`).
 */
export async function purgeMediaCdnObjectTwoPass(params: {
  bucketTag: MediaBucketTag;
  storageKey: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: PurgeFetch;
  timeoutMs?: number;
  secondPassDelayMs?: number;
  scheduleSecondPass?: TwoPassMediaPurgeScheduler;
  maxRateLimitRetries?: number;
  baseRetryDelayMs?: number;
  sleepImpl?: PurgeSleep;
  nowMs?: () => number;
}): Promise<{
  tag: string;
  firstPass: MediaCdnTagPurgeResult;
  secondPassScheduled: boolean;
}> {
  const tag = await computeMediaCacheTag(params.bucketTag, params.storageKey);
  const result = await purgeMediaCdnTagsTwoPass({
    tags: [tag],
    env: params.env,
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
    secondPassDelayMs: params.secondPassDelayMs,
    scheduleSecondPass: params.scheduleSecondPass,
    maxRateLimitRetries: params.maxRateLimitRetries,
    baseRetryDelayMs: params.baseRetryDelayMs,
    sleepImpl: params.sleepImpl,
    nowMs: params.nowMs,
  });
  return {
    tag,
    firstPass: result.firstPass,
    secondPassScheduled: result.secondPassScheduled,
  };
}
