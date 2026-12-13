import {
  buildInternalMediaCacheUrl,
  buildMediaContentDisposition,
  computeMediaCacheTag,
  parseMediaSignedUrlKeys,
  verifyMediaSignedUrl,
  type MediaBucketTag,
  type MediaSignedUrlClaims,
  type MediaSignedUrlKey,
} from "@botiverse/raft-shared/src/mediaSignedUrl";
import {
  R2ReadError,
  normalizeSingleByteRange,
  r2Get,
  type R2GetOptions,
  type R2ReadSettings,
} from "@botiverse/raft-shared/src/r2Read";
import { isValidHttpsOrigin, parseOriginConfig } from "./frameAncestors";

export const MEDIA_EDGE_CACHE_TTL_SECONDS = 86_400; // 24 hours
export const MEDIA_MAX_CACHEABLE_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MEDIA_CACHE_FILL_TIMEOUT_MS = 15_000; // 15s total (R2 TTFB + fill) so slow pre-delete fills never outlive Purge #2 (+30s)

const R2_ENDPOINT_RE = /^https:\/\/[0-9a-f]{32}(?:\.[a-z]+)?\.r2\.cloudflarestorage\.com$/;
const R2_BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const DECIMAL_INT_RE = /^\d+$/;

export interface MediaWorkerEnv {
  readonly MEDIA_ORIGIN?: string;
  readonly APP_ORIGIN?: string;
  readonly EXTRA_APP_ORIGINS?: string;
  readonly FRAMED_BY_ORIGINS?: string;
  readonly R2_ENDPOINT?: string;
  readonly R2_DIRECT_BUCKET?: string;
  readonly R2_LEGACY_BUCKET?: string;
  readonly R2_PRIVATE_THUMBS_BUCKET?: string;
  readonly MEDIA_SIGNING_KEYS?: string;
  readonly R2_READ_ACCESS_KEY_ID?: string;
  readonly R2_READ_SECRET_ACCESS_KEY?: string;
}

export interface MediaEdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface MediaWaitUntilContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface MediaHandlerDeps {
  readonly cache?: MediaEdgeCache | null;
  readonly nowMs?: () => number;
  readonly r2GetImpl?: (
    settings: R2ReadSettings,
    key: string,
    now?: Date,
    options?: R2GetOptions,
  ) => Promise<Response | null>;
  readonly maxCacheableBytes?: number;
  readonly cacheFillTimeoutMs?: number;
}

interface ResolvedConfig {
  readonly mediaOrigin: string;
  /** Configured Raft app origins (`APP_ORIGIN` + `EXTRA_APP_ORIGINS`) allowed for CORS. */
  readonly appOrigins: ReadonlySet<string>;
  readonly frameAncestors: readonly string[];
  readonly r2Endpoint: string;
  readonly directBucket: string;
  readonly legacyBucket: string;
  readonly privateThumbsBucket: string;
  readonly r2AccessKeyId: string;
  readonly r2SecretAccessKey: string;
  readonly signingKeysRaw: string;
}

let cachedKeyBundle: { raw: string; keys: Promise<MediaSignedUrlKey[]> } | null = null;

function signingKeysFor(raw: string): Promise<MediaSignedUrlKey[]> {
  if (cachedKeyBundle && cachedKeyBundle.raw === raw) return cachedKeyBundle.keys;
  const promise = parseMediaSignedUrlKeys(raw).catch((err) => {
    if (cachedKeyBundle?.keys === promise) cachedKeyBundle = null;
    throw err;
  });
  cachedKeyBundle = { raw, keys: promise };
  return promise;
}

export function __resetMediaWorkerKeyCacheForTests(): void {
  cachedKeyBundle = null;
}

function resolveConfig(env: MediaWorkerEnv): ResolvedConfig | null {
  const mediaOrigin = env.MEDIA_ORIGIN?.trim() ?? "";
  if (!isValidHttpsOrigin(mediaOrigin)) return null;

  const r2Endpoint = env.R2_ENDPOINT?.trim() ?? "";
  if (!R2_ENDPOINT_RE.test(r2Endpoint)) return null;

  const directBucket = env.R2_DIRECT_BUCKET?.trim() ?? "";
  const legacyBucket = env.R2_LEGACY_BUCKET?.trim() ?? "";
  const privateThumbsBucket = env.R2_PRIVATE_THUMBS_BUCKET?.trim() ?? "";
  if (
    !R2_BUCKET_RE.test(directBucket)
    || !R2_BUCKET_RE.test(legacyBucket)
    || !R2_BUCKET_RE.test(privateThumbsBucket)
  ) {
    return null;
  }

  const r2AccessKeyId = env.R2_READ_ACCESS_KEY_ID?.trim() ?? "";
  const r2SecretAccessKey = env.R2_READ_SECRET_ACCESS_KEY?.trim() ?? "";
  const signingKeysRaw = env.MEDIA_SIGNING_KEYS?.trim() ?? "";
  if (!r2AccessKeyId || !r2SecretAccessKey || !signingKeysRaw) return null;

  let originConfig: ReturnType<typeof parseOriginConfig>;
  try {
    originConfig = parseOriginConfig(env);
  } catch {
    return null;
  }

  return {
    mediaOrigin,
    appOrigins: new Set(originConfig.hostOrigins),
    frameAncestors: originConfig.frameAncestors,
    r2Endpoint,
    directBucket,
    legacyBucket,
    privateThumbsBucket,
    r2AccessKeyId,
    r2SecretAccessKey,
    signingKeysRaw,
  };
}

function defaultEdgeCache(): MediaEdgeCache | null {
  const globalCaches = (globalThis as unknown as { caches?: { default?: MediaEdgeCache } }).caches;
  return globalCaches?.default ?? null;
}

function bucketForTag(config: ResolvedConfig, tag: MediaBucketTag): string {
  if (tag === "d") return config.directBucket;
  if (tag === "l") return config.legacyBucket;
  return config.privateThumbsBucket;
}

function parseStrictContentLength(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!DECIMAL_INT_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function corsHeadersForOrigin(
  config: ResolvedConfig | null,
  requestOrigin: string | null,
): Record<string, string> {
  if (!config) return {};
  if (requestOrigin && config.appOrigins.has(requestOrigin)) {
    return {
      vary: "Origin",
      "access-control-allow-origin": requestOrigin,
    };
  }
  return { vary: "Origin" };
}

function errorResponse(status: number, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...extraHeaders,
  });
  return new Response(null, { status, headers });
}

function buildClientResponseHeaders(
  claims: MediaSignedUrlClaims,
  config: ResolvedConfig,
  nowSec: number,
  requestOrigin: string | null,
  framing: {
    readonly contentLength?: string | null;
    readonly contentRange?: string | null;
    readonly etag?: string | null;
  },
): Headers {
  const remainingSec = Math.max(0, claims.exp - nowSec);
  const csp = claims.cd === "i" && claims.ct === "application/pdf"
    ? `frame-ancestors 'self' ${config.frameAncestors.join(" ")}`
    : "default-src 'none'; sandbox";

  const headers = new Headers();
  // Content-Type MUST come from the signed `ct` claim, never R2 metadata or cached entries.
  headers.set("content-type", claims.ct);
  headers.set("content-disposition", buildMediaContentDisposition(claims.cd, claims.fn));
  headers.set("cache-control", `private, max-age=${remainingSec}, immutable`);
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "no-referrer");
  headers.set("cross-origin-resource-policy", "cross-origin");
  headers.set("content-security-policy", csp);
  headers.set("accept-ranges", "bytes");
  // Strict App-origin-only CORS (rebuilt per request, NEVER stored in caches.default,
  // NEVER reflects untrusted origins, NEVER sends Access-Control-Allow-Credentials).
  headers.set("vary", "Origin");
  if (requestOrigin && config.appOrigins.has(requestOrigin)) {
    headers.set("access-control-allow-origin", requestOrigin);
  }
  if (framing.contentLength) headers.set("content-length", framing.contentLength);
  if (framing.contentRange) headers.set("content-range", framing.contentRange);
  if (framing.etag) headers.set("etag", framing.etag);
  return headers;
}

/**
 * Stream a tee'd R2 body directly into `caches.default.put` without double-buffering
 * 50 MiB in Worker memory. Enforces one deadline timer, exact `expectedBytes` match
 * (refusing truncated streams), and `maxBytes` ceiling; any failure aborts the stream
 * so `cache.put` never commits a partial entry.
 */
async function fillEdgeCacheStreaming(
  cache: MediaEdgeCache,
  cacheKeyUrl: string,
  cacheTag: string,
  stream: ReadableStream<Uint8Array>,
  etag: string | null,
  expectedBytes: number,
  maxBytes: number,
  timeoutMs: number,
): Promise<void> {
  if (timeoutMs <= 0) {
    await stream.cancel().catch(() => undefined);
    return;
  }

  const reader = stream.getReader();
  let total = 0;
  let aborted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const boundedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setTimeout(() => {
        aborted = true;
        controller.error(new Error("cache_fill_timeout"));
        void reader.cancel().catch(() => undefined);
      }, timeoutMs);
    },
    async pull(controller) {
      if (aborted) return;
      try {
        const { done, value } = await reader.read();
        if (aborted) return;
        if (done) {
          clearTimer();
          if (total !== expectedBytes) {
            aborted = true;
            controller.error(new Error("cache_fill_truncated"));
            return;
          }
          controller.close();
          return;
        }
        if (!value) return;
        total += value.byteLength;
        if (total > maxBytes || total > expectedBytes) {
          aborted = true;
          clearTimer();
          controller.error(new Error("cache_fill_overflow"));
          await reader.cancel().catch(() => undefined);
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        clearTimer();
        if (!aborted) {
          aborted = true;
          controller.error(err);
        }
        await reader.cancel().catch(() => undefined);
      }
    },
    async cancel() {
      aborted = true;
      clearTimer();
      await reader.cancel().catch(() => undefined);
    },
  });

  // Strip ALL presentation, security, and client-cache headers before writing to
  // `caches.default`. Client headers are always rebuilt fresh per verified request.
  const headers = new Headers();
  headers.set("content-type", "application/octet-stream");
  headers.set("content-length", String(expectedBytes));
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", `public, max-age=${MEDIA_EDGE_CACHE_TTL_SECONDS}`);
  headers.set("cache-tag", cacheTag);
  if (etag) headers.set("etag", etag);

  try {
    await cache.put(
      new Request(cacheKeyUrl, { method: "GET" }),
      new Response(boundedStream, { status: 200, headers }),
    );
  } catch {
    // Cache fill is best-effort; never fail the request or log URLs/secrets.
  } finally {
    clearTimer();
    await reader.cancel().catch(() => undefined);
  }
}

export async function handleMediaRequest(
  request: Request,
  env: MediaWorkerEnv,
  ctx: MediaWaitUntilContext,
  deps: MediaHandlerDeps = {},
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return errorResponse(405, { allow: "GET, HEAD" });
  }

  const config = resolveConfig(env);
  if (!config) {
    return errorResponse(503);
  }

  let keys: MediaSignedUrlKey[];
  try {
    keys = await signingKeysFor(config.signingKeysRaw);
    if (keys.length === 0) return errorResponse(503);
  } catch {
    return errorResponse(503);
  }

  const clock = deps.nowMs ?? Date.now;
  const nowMs = clock();
  const nowSec = Math.floor(nowMs / 1_000);

  const requestOrigin = request.headers.get("origin")?.trim() || null;
  const errCors = corsHeadersForOrigin(config, requestOrigin);

  // Path checks run BEFORE signature/cache; `origin` is always pinned to MEDIA_ORIGIN.
  const verification = await verifyMediaSignedUrl(request.url, keys, {
    nowMs,
    origin: config.mediaOrigin,
  });
  if (!verification.ok) {
    return errorResponse(verification.reason === "forbidden-path" ? 404 : 403, errCors);
  }
  const { claims } = verification;

  // Validate Range ONCE up front so cache HIT and MISS handle invalid/multi-range identically
  // and `Content-Type: claims.ct` can never corrupt a `multipart/byteranges` response.
  let validatedRange: string | undefined;
  try {
    validatedRange = normalizeSingleByteRange(request.headers.get("range"));
  } catch {
    return errorResponse(416, errCors);
  }

  const cache = deps.cache !== undefined ? deps.cache : defaultEdgeCache();
  const cacheKeyUrl = buildInternalMediaCacheUrl(config.mediaOrigin, claims.bucketTag, claims.storageKey);

  if (cache) {
    try {
      const cacheReq = new Request(cacheKeyUrl, {
        method: "GET",
        ...(validatedRange ? { headers: { range: validatedRange } } : {}),
      });
      const cached = await cache.match(cacheReq);
      if (cached) {
        if (cached.status === 200 || cached.status === 206) {
          const headers = buildClientResponseHeaders(claims, config, nowSec, requestOrigin, {
            contentLength: cached.headers.get("content-length"),
            contentRange: cached.status === 206 ? cached.headers.get("content-range") : null,
            etag: cached.headers.get("etag"),
          });
          if (method === "HEAD") {
            await cached.body?.cancel().catch(() => undefined);
            return new Response(null, { status: cached.status, headers });
          }
          return new Response(cached.body, { status: cached.status, headers });
        }
        if (cached.status === 416) {
          const contentRange = cached.headers.get("content-range");
          await cached.body?.cancel().catch(() => undefined);
          return errorResponse(416, {
            ...errCors,
            ...(contentRange ? { "content-range": contentRange } : {}),
          });
        }
        await cached.body?.cancel().catch(() => undefined);
      }
    } catch {
      // Cache lookup failed; fall through to R2 origin read.
    }
  }

  const r2Read = deps.r2GetImpl ?? r2Get;
  const r2Settings: R2ReadSettings = {
    endpoint: config.r2Endpoint,
    bucket: bucketForTag(config, claims.bucketTag),
    accessKeyId: config.r2AccessKeyId,
    secretAccessKey: config.r2SecretAccessKey,
  };

  // Start the 15s fill deadline BEFORE r2Read so R2 TTFB stalls are counted toward
  // the Purge #2 (+30s) safety budget.
  const fetchStartedAtMs = clock();
  let originResponse: Response | null;
  try {
    originResponse = await r2Read(
      r2Settings,
      claims.storageKey,
      new Date(nowMs),
      validatedRange ? { range: validatedRange } : {},
    );
  } catch (err) {
    if (err instanceof R2ReadError && err.status === 416) {
      return errorResponse(416, {
        ...errCors,
        ...(err.contentRange ? { "content-range": err.contentRange } : {}),
      });
    }
    return errorResponse(502, errCors);
  }

  // Never cache 404 NoSuchKey.
  if (originResponse === null) {
    return errorResponse(404, errCors);
  }

  const contentLengthHeader = originResponse.headers.get("content-length");
  const etag = originResponse.headers.get("etag");
  const headers = buildClientResponseHeaders(claims, config, nowSec, requestOrigin, {
    contentLength: contentLengthHeader,
    contentRange: originResponse.status === 206 ? originResponse.headers.get("content-range") : null,
    etag,
  });

  if (method === "HEAD") {
    await originResponse.body?.cancel().catch(() => undefined);
    return new Response(null, { status: originResponse.status, headers });
  }

  // Never put 206 Partial Content into caches.default (Cloudflare rejects 206 in cache.put).
  if (validatedRange || originResponse.status !== 200 || !cache || !originResponse.body) {
    return new Response(originResponse.body, { status: originResponse.status, headers });
  }

  const maxCacheableBytes = deps.maxCacheableBytes ?? MEDIA_MAX_CACHEABLE_BYTES;
  const expectedBytes = parseStrictContentLength(contentLengthHeader);
  const fillTimeoutMs = deps.cacheFillTimeoutMs ?? MEDIA_CACHE_FILL_TIMEOUT_MS;
  const remainingFillMs = fillTimeoutMs - Math.max(0, clock() - fetchStartedAtMs);

  // Skip caching if Content-Length is missing/invalid, exceeds maxCacheableBytes, or
  // R2 TTFB already exhausted the fill deadline.
  if (expectedBytes === null || expectedBytes > maxCacheableBytes || remainingFillMs <= 0) {
    return new Response(originResponse.body, { status: 200, headers });
  }

  const cacheTag = await computeMediaCacheTag(claims.bucketTag, claims.storageKey);
  const [clientStream, cacheStream] = originResponse.body.tee();
  ctx.waitUntil(
    fillEdgeCacheStreaming(
      cache,
      cacheKeyUrl,
      cacheTag,
      cacheStream,
      etag,
      expectedBytes,
      maxCacheableBytes,
      remainingFillMs,
    ),
  );
  return new Response(clientStream, { status: 200, headers });
}
