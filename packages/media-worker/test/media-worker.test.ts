import assert from "node:assert/strict";
import test from "node:test";
import {
  buildInternalMediaCacheUrl,
  computeMediaCacheTag,
  computeMediaSignedUrlExpiry,
  mediaSignedUrlKey,
  signMediaUrl,
} from "@botiverse/raft-shared/src/mediaSignedUrl";
import { R2ReadError, type R2GetOptions, type R2ReadSettings } from "@botiverse/raft-shared/src/r2Read";
import {
  __resetMediaWorkerKeyCacheForTests,
  handleMediaRequest,
  type MediaEdgeCache,
  type MediaWaitUntilContext,
  type MediaWorkerEnv,
} from "../src/handler";

const SECRET_A = "media-worker-test-secret-alpha-0123456789";
const SECRET_B = "media-worker-test-secret-bravo-9876543210";
const MEDIA_ORIGIN = "https://media.raftusercontent.com";
const R2_ENDPOINT = "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
const NOW_MS = 1_765_000_000_000;
const LEGACY_SERVER_ID = "11111111-1111-4111-8111-111111111111";
const LEGACY_ATT_ID = "22222222-2222-4222-8222-222222222222";

function baseEnv(overrides: Partial<MediaWorkerEnv> = {}): MediaWorkerEnv {
  return {
    MEDIA_ORIGIN,
    APP_ORIGIN: "https://app.raft.build",
    EXTRA_APP_ORIGINS: "app://raft",
    FRAMED_BY_ORIGINS: "https://deck.example.com",
    R2_ENDPOINT,
    R2_DIRECT_BUCKET: "raft-direct-private",
    R2_LEGACY_BUCKET: "raft-legacy-private",
    R2_PRIVATE_THUMBS_BUCKET: "raft-thumbs-private",
    MEDIA_SIGNING_KEYS: SECRET_A,
    R2_READ_ACCESS_KEY_ID: "read-key-id",
    R2_READ_SECRET_ACCESS_KEY: "read-secret-key",
    ...overrides,
  };
}

function createFakeCache() {
  const store = new Map<string, { body: Uint8Array; headers: Headers }>();
  let putCount = 0;
  let matchCount = 0;
  const cache: MediaEdgeCache = {
    async match(request: Request): Promise<Response | undefined> {
      matchCount += 1;
      const entry = store.get(request.url);
      if (!entry) return undefined;
      const range = request.headers.get("range");
      if (range) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (match) {
          const start = Number(match[1]);
          if (start >= entry.body.byteLength) {
            return new Response(null, {
              status: 416,
              headers: { "content-range": `bytes */${entry.body.byteLength}` },
            });
          }
          const end = match[2] ? Math.min(Number(match[2]), entry.body.byteLength - 1) : entry.body.byteLength - 1;
          const slice = entry.body.slice(start, end + 1);
          const headers = new Headers(entry.headers);
          headers.set("content-length", String(slice.byteLength));
          headers.set("content-range", `bytes ${start}-${end}/${entry.body.byteLength}`);
          return new Response(slice, { status: 206, headers });
        }
      }
      return new Response(entry.body.slice(), { status: 200, headers: new Headers(entry.headers) });
    },
    async put(request: Request, response: Response): Promise<void> {
      // Streaming cache.put only commits if reading the response body succeeds without error.
      const body = new Uint8Array(await response.arrayBuffer());
      putCount += 1;
      store.set(request.url, { body, headers: new Headers(response.headers) });
    },
  };
  return {
    cache,
    store,
    get putCount() { return putCount; },
    get matchCount() { return matchCount; },
  };
}

function createWaitUntil() {
  const pending: Promise<unknown>[] = [];
  const ctx: MediaWaitUntilContext = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
  };
  return {
    ctx,
    async flush() {
      await Promise.all(pending.splice(0));
    },
  };
}

test("Warden Condition 1 & #2: strips headers before caches.default.put and rebuilds headers per verified request (zero bleed between inline PDF and attachment download)", async () => {
  __resetMediaWorkerKeyCacheForTests();
  const key = await mediaSignedUrlKey(SECRET_A);
  const exp = computeMediaSignedUrlExpiry(NOW_MS);
  const storageKey = "attachments/v2/srv-1/obj-shared";
  const payload = Buffer.from("%PDF-1.7 test-bytes");

  const urlA = await signMediaUrl(key, MEDIA_ORIGIN, {
    bucketTag: "d",
    storageKey,
    exp,
    cd: "i",
    ct: "application/pdf",
    fn: "spec.pdf",
  });
  const urlB = await signMediaUrl(key, MEDIA_ORIGIN, {
    bucketTag: "d",
    storageKey,
    exp,
    cd: "a",
    ct: "application/octet-stream",
    fn: "raw.bin",
  });

  const fakeCache = createFakeCache();
  const bg = createWaitUntil();
  let r2Calls = 0;
  const r2GetImpl = async (settings: R2ReadSettings, keyArg: string) => {
    r2Calls += 1;
    assert.equal(settings.bucket, "raft-direct-private");
    assert.equal(keyArg, storageKey);
    // Simulate hostile R2 object metadata: Worker MUST ignore R2's Content-Type & Cache-Control.
    return new Response(payload, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=31536000",
        "content-length": String(payload.byteLength),
        etag: '"etag-123"',
      },
    });
  };

  // Request A: cache miss -> populates caches.default with stripped raw entry.
  const resA = await handleMediaRequest(new Request(urlA), baseEnv(), bg.ctx, {
    cache: fakeCache.cache,
    nowMs: () => NOW_MS,
    r2GetImpl,
  });
  assert.equal(resA.status, 200);
  assert.equal(Buffer.from(await resA.arrayBuffer()).toString(), payload.toString());
  await bg.flush();

  assert.equal(r2Calls, 1);
  assert.equal(resA.headers.get("content-type"), "application/pdf");
  assert.match(resA.headers.get("content-disposition") ?? "", /^inline; filename="spec\.pdf"/);
  assert.equal(
    resA.headers.get("content-security-policy"),
    "frame-ancestors 'self' https://app.raft.build app://raft https://deck.example.com",
  );
  assert.equal(resA.headers.get("x-content-type-options"), "nosniff");
  assert.equal(resA.headers.get("referrer-policy"), "no-referrer");
  assert.equal(resA.headers.get("cross-origin-resource-policy"), "cross-origin");
  assert.equal(resA.headers.get("cache-control"), `private, max-age=${exp - Math.floor(NOW_MS / 1000)}, immutable`);

  // Inspect stripped cache entry stored under internal `/_cache/` key.
  const internalKey = buildInternalMediaCacheUrl(MEDIA_ORIGIN, "d", storageKey);
  const stored = fakeCache.store.get(internalKey);
  assert.ok(stored, "expected stripped entry under internal /_cache/ key");
  assert.equal(stored.headers.get("content-type"), "application/octet-stream");
  assert.equal(stored.headers.get("cache-control"), "public, max-age=86400");
  assert.equal(stored.headers.get("cache-tag"), await computeMediaCacheTag("d", storageKey));
  assert.equal(stored.headers.get("content-disposition"), null);
  assert.equal(stored.headers.get("content-security-policy"), null);
  assert.equal(stored.headers.get("access-control-allow-origin"), null);
  assert.equal(stored.headers.get("vary"), null);

  // Request B: cache HIT on the same entry -> rebuilds attachment headers with zero bleed from A.
  const resB = await handleMediaRequest(new Request(urlB), baseEnv(), bg.ctx, {
    cache: fakeCache.cache,
    nowMs: () => NOW_MS + 10_000,
    r2GetImpl,
  });
  assert.equal(resB.status, 200);
  assert.equal(Buffer.from(await resB.arrayBuffer()).toString(), payload.toString());
  assert.equal(r2Calls, 1, "Request B must hit caches.default without calling R2");
  assert.equal(resB.headers.get("content-type"), "application/octet-stream");
  assert.match(resB.headers.get("content-disposition") ?? "", /^attachment; filename="raw\.bin"/);
  assert.equal(resB.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(resB.headers.get("x-content-type-options"), "nosniff");
  assert.equal(resB.headers.get("vary"), "Origin");
  assert.equal(resB.headers.get("access-control-allow-origin"), null);
  assert.equal(resB.headers.get("access-control-allow-credentials"), null);
  assert.equal(resB.headers.get("cache-control"), `private, max-age=${exp - Math.floor((NOW_MS + 10_000) / 1000)}, immutable`);

  // Strict App-origin-only CORS: configured APP_ORIGIN & EXTRA_APP_ORIGINS get ACAO without ACAC;
  // FRAMED_BY_ORIGINS and untrusted origins never get ACAO, and cache HIT never bleeds ACAO.
  const appCorsHit = await handleMediaRequest(
    new Request(urlB, { headers: { Origin: "https://app.raft.build" } }),
    baseEnv(),
    bg.ctx,
    { cache: fakeCache.cache, nowMs: () => NOW_MS + 10_000, r2GetImpl },
  );
  assert.equal(appCorsHit.headers.get("access-control-allow-origin"), "https://app.raft.build");
  assert.equal(appCorsHit.headers.get("vary"), "Origin");
  assert.equal(appCorsHit.headers.get("access-control-allow-credentials"), null);

  const desktopCorsHit = await handleMediaRequest(
    new Request(urlB, { headers: { Origin: "app://raft" } }),
    baseEnv(),
    bg.ctx,
    { cache: fakeCache.cache, nowMs: () => NOW_MS + 10_000, r2GetImpl },
  );
  assert.equal(desktopCorsHit.headers.get("access-control-allow-origin"), "app://raft");
  assert.equal(desktopCorsHit.headers.get("access-control-allow-credentials"), null);

  for (const disallowedOrigin of ["https://deck.example.com", "https://evil.example.com", "null"]) {
    const blocked = await handleMediaRequest(
      new Request(urlB, { headers: { Origin: disallowedOrigin } }),
      baseEnv(),
      bg.ctx,
      { cache: fakeCache.cache, nowMs: () => NOW_MS + 10_000, r2GetImpl },
    );
    assert.equal(blocked.headers.get("access-control-allow-origin"), null, `must not emit ACAO for ${disallowedOrigin}`);
    assert.equal(blocked.headers.get("access-control-allow-credentials"), null);
    assert.equal(blocked.headers.get("vary"), "Origin");
  }

  // Error responses (e.g. 403 expired) also emit ACAO for configured App origins (so JS fetch can distinguish 403 from network error) and omit it for untrusted origins.
  const expiredAppCors = await handleMediaRequest(
    new Request(urlB, { headers: { Origin: "https://app.raft.build" } }),
    baseEnv(),
    bg.ctx,
    { cache: fakeCache.cache, nowMs: () => (exp + 60) * 1000, r2GetImpl },
  );
  assert.equal(expiredAppCors.status, 403);
  assert.equal(expiredAppCors.headers.get("access-control-allow-origin"), "https://app.raft.build");
  assert.equal(expiredAppCors.headers.get("access-control-allow-credentials"), null);
  assert.equal(expiredAppCors.headers.get("vary"), "Origin");

  const expiredEvilCors = await handleMediaRequest(
    new Request(urlB, { headers: { Origin: "https://evil.example.com" } }),
    baseEnv(),
    bg.ctx,
    { cache: fakeCache.cache, nowMs: () => (exp + 60) * 1000, r2GetImpl },
  );
  assert.equal(expiredEvilCors.status, 403);
  assert.equal(expiredEvilCors.headers.get("access-control-allow-origin"), null);
  assert.equal(expiredEvilCors.headers.get("access-control-allow-credentials"), null);
  assert.equal(expiredEvilCors.headers.get("vary"), "Origin");

  // HEAD on cache HIT returns empty body with rebuilt headers and zero R2 calls.
  const headHit = await handleMediaRequest(new Request(urlB, { method: "HEAD" }), baseEnv(), bg.ctx, {
    cache: fakeCache.cache,
    nowMs: () => NOW_MS + 10_000,
    r2GetImpl,
  });
  assert.equal(r2Calls, 1);
  assert.equal(headHit.status, 200);
  assert.equal(await headHit.text(), "");
  assert.equal(headHit.headers.get("content-length"), String(payload.byteLength));
  assert.equal(headHit.headers.get("content-type"), "application/octet-stream");
});

test("routes d, l, and t tags to their dedicated private buckets and enforces origin pinning + key rotation", async () => {
  __resetMediaWorkerKeyCacheForTests();
  const keyA = await mediaSignedUrlKey(SECRET_A);
  const keyB = await mediaSignedUrlKey(SECRET_B);
  const exp = computeMediaSignedUrlExpiry(NOW_MS);

  const seenBuckets: Array<{ bucket: string; key: string }> = [];
  const r2GetImpl = async (settings: R2ReadSettings, keyArg: string) => {
    seenBuckets.push({ bucket: settings.bucket, key: keyArg });
    return new Response(Buffer.from("ok"), { status: 200, headers: { "content-length": "2" } });
  };

  const cases = [
    { tag: "d" as const, storageKey: "attachments/v2/srv-1/obj-1", expectedBucket: "raft-direct-private" },
    { tag: "l" as const, storageKey: `${LEGACY_SERVER_ID}/${LEGACY_ATT_ID}.webp`, expectedBucket: "raft-legacy-private" },
    { tag: "t" as const, storageKey: "thumbs/srv-1/att-1.webp", expectedBucket: "raft-thumbs-private" },
    { tag: "t" as const, storageKey: "previews/srv-1/att-1.webp", expectedBucket: "raft-thumbs-private" },
  ];

  const env = baseEnv({ MEDIA_SIGNING_KEYS: `${SECRET_B},${SECRET_A}` });
  for (const item of cases) {
    const signed = await signMediaUrl(keyA, MEDIA_ORIGIN, {
      bucketTag: item.tag,
      storageKey: item.storageKey,
      exp,
      cd: "i",
      ct: "image/webp",
      fn: "img.webp",
    });
    const res = await handleMediaRequest(new Request(signed), env, createWaitUntil().ctx, {
      cache: null,
      nowMs: () => NOW_MS,
      r2GetImpl,
    });
    assert.equal(res.status, 200);
  }
  assert.deepEqual(
    seenBuckets,
    cases.map((c) => ({ bucket: c.expectedBucket, key: c.storageKey })),
  );

  // URL signed for another host is rejected 403 even with matching secret (Warden #1).
  const wrongHostUrl = await signMediaUrl(keyB, "https://media-staging.raftusercontent.com", {
    bucketTag: "d",
    storageKey: "attachments/v2/srv-1/obj-1",
    exp,
    cd: "i",
    ct: "image/webp",
    fn: "img.webp",
  });
  const wrongHostRes = await handleMediaRequest(new Request(wrongHostUrl), env, createWaitUntil().ctx, {
    cache: null,
    nowMs: () => NOW_MS,
    r2GetImpl,
  });
  assert.equal(wrongHostRes.status, 403);
  assert.equal(wrongHostRes.headers.get("cache-control"), "no-store");
});

test("rejects /_cache/*, quarantine/, encoded traversal, and non-allowlisted legacy keys with 404 BEFORE touching cache or R2", async () => {
  __resetMediaWorkerKeyCacheForTests();
  const fakeCache = createFakeCache();
  let r2Calls = 0;
  const r2GetImpl = async () => {
    r2Calls += 1;
    return new Response("should-not-read", { status: 200 });
  };

  const forbidden = [
    `${MEDIA_ORIGIN}/_cache/v1/a/d/attachments/v2/srv-1/obj-1`,
    `${MEDIA_ORIGIN}/v1/a/d/attachments/v2/%2e%2e/%2e%2e/quarantine/srv-1/obj-1`,
    `${MEDIA_ORIGIN}//quarantine/srv-1/obj-1`,
    `${MEDIA_ORIGIN}/v1/a/l/quarantine/srv-1/obj-1`,
    `${MEDIA_ORIGIN}/v1/a/l/not-a-uuid/file.png`,
    `${MEDIA_ORIGIN}/v1/a/l/${LEGACY_SERVER_ID}/onboarding/${LEGACY_ATT_ID}.pdf`,
    `${MEDIA_ORIGIN}/v1/a/l/data-exports/export.zip`,
  ];

  for (const url of forbidden) {
    const res = await handleMediaRequest(new Request(url), baseEnv(), createWaitUntil().ctx, {
      cache: fakeCache.cache,
      nowMs: () => NOW_MS,
      r2GetImpl,
    });
    assert.equal(res.status, 404, `expected 404 for ${url}`);
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
  assert.equal(fakeCache.matchCount, 0, "forbidden paths must be rejected before cache.match");
  assert.equal(r2Calls, 0, "forbidden paths must never reach R2");
});

test("handles 404, Range 206/416 consistently on HIT and MISS, rejects invalid/multi-range before cache, and maps fetch TypeError to 502", async () => {
  __resetMediaWorkerKeyCacheForTests();
  const key = await mediaSignedUrlKey(SECRET_A);
  const exp = computeMediaSignedUrlExpiry(NOW_MS);
  const fakeCache = createFakeCache();
  const bg = createWaitUntil();

  // 1. NoSuchKey -> 404 no-store, never cached.
  const goneUrl = await signMediaUrl(key, MEDIA_ORIGIN, {
    bucketTag: "d",
    storageKey: "attachments/v2/srv-1/deleted-obj",
    exp,
    cd: "i",
    ct: "image/png",
    fn: "gone.png",
  });
  const goneRes = await handleMediaRequest(new Request(goneUrl), baseEnv(), bg.ctx, {
    cache: fakeCache.cache,
    nowMs: () => NOW_MS,
    r2GetImpl: async () => null,
  });
  await bg.flush();
  assert.equal(goneRes.status, 404);
  assert.equal(goneRes.headers.get("cache-control"), "no-store");
  assert.equal(fakeCache.putCount, 0);

  // 2. Range MISS -> streams 206 from R2, does NOT write 206 to caches.default.
  const videoUrl = await signMediaUrl(key, MEDIA_ORIGIN, {
    bucketTag: "d",
    storageKey: "attachments/v2/srv-1/clip.mp4",
    exp,
    cd: "i",
    ct: "video/mp4",
    fn: "clip.mp4",
  });
  const rangeMiss = await handleMediaRequest(
    new Request(videoUrl, { headers: { Range: "bytes=0-3" } }),
    baseEnv(),
    bg.ctx,
    {
      cache: fakeCache.cache,
      nowMs: () => NOW_MS,
      r2GetImpl: async (_s, _k, _n, opts?: R2GetOptions) => {
        assert.equal(opts?.range, "bytes=0-3");
        return new Response("0123", {
          status: 206,
          headers: { "content-length": "4", "content-range": "bytes 0-3/10" },
        });
      },
    },
  );
  await bg.flush();
  assert.equal(rangeMiss.status, 206);
  assert.equal(await rangeMiss.text(), "0123");
  assert.equal(rangeMiss.headers.get("content-range"), "bytes 0-3/10");
  assert.equal(fakeCache.putCount, 0, "206 Partial Content must never be written to caches.default");

  // 3. Network TypeError from R2 fetch() on a Range request MUST return 502 (never 416).
  const rangeNetErr = await handleMediaRequest(
    new Request(videoUrl, { headers: { Range: "bytes=0-3" } }),
    baseEnv(),
    bg.ctx,
    {
      cache: fakeCache.cache,
      nowMs: () => NOW_MS,
      r2GetImpl: async () => {
        throw new TypeError("fetch failed");
      },
    },
  );
  assert.equal(rangeNetErr.status, 502);
  assert.equal(rangeNetErr.headers.get("cache-control"), "no-store");

  // 4. Full GET fills cache; subsequent Range HIT serves 206, HEAD Range serves 206 empty body,
  //    unsatisfiable Range HIT returns 416 directly without falling through to R2,
  //    and multi-range / invalid Range is rejected 416 BEFORE touching cache or R2.
  const fullRes = await handleMediaRequest(new Request(videoUrl), baseEnv(), bg.ctx, {
    cache: fakeCache.cache,
    nowMs: () => NOW_MS,
    r2GetImpl: async () => new Response("0123456789", { status: 200, headers: { "content-length": "10" } }),
  });
  assert.equal(await fullRes.text(), "0123456789");
  await bg.flush();
  assert.equal(fakeCache.putCount, 1);

  let r2CalledAfterFill = false;
  const unexpectedR2 = async () => {
    r2CalledAfterFill = true;
    return null;
  };

  const rangeHit = await handleMediaRequest(
    new Request(videoUrl, { headers: { Range: "bytes=2-5" } }),
    baseEnv(),
    bg.ctx,
    { cache: fakeCache.cache, nowMs: () => NOW_MS, r2GetImpl: unexpectedR2 },
  );
  assert.equal(r2CalledAfterFill, false);
  assert.equal(rangeHit.status, 206);
  assert.equal(await rangeHit.text(), "2345");
  assert.equal(rangeHit.headers.get("content-range"), "bytes 2-5/10");
  assert.equal(rangeHit.headers.get("content-type"), "video/mp4");

  const headRangeHit = await handleMediaRequest(
    new Request(videoUrl, { method: "HEAD", headers: { Range: "bytes=2-5" } }),
    baseEnv(),
    bg.ctx,
    { cache: fakeCache.cache, nowMs: () => NOW_MS, r2GetImpl: unexpectedR2 },
  );
  assert.equal(r2CalledAfterFill, false);
  assert.equal(headRangeHit.status, 206);
  assert.equal(await headRangeHit.text(), "");
  assert.equal(headRangeHit.headers.get("content-range"), "bytes 2-5/10");

  const hit416 = await handleMediaRequest(
    new Request(videoUrl, { headers: { Range: "bytes=999-" } }),
    baseEnv(),
    bg.ctx,
    { cache: fakeCache.cache, nowMs: () => NOW_MS, r2GetImpl: unexpectedR2 },
  );
  assert.equal(r2CalledAfterFill, false, "cache HIT 416 must not fall through to R2");
  assert.equal(hit416.status, 416);
  assert.equal(hit416.headers.get("content-range"), "bytes */10");
  assert.equal(hit416.headers.get("cache-control"), "no-store");

  const matchBeforeBadRanges = fakeCache.matchCount;
  for (const badRange of ["bytes=0-1, 4-5", "bytes=abc", "items=0-5"]) {
    const res = await handleMediaRequest(
      new Request(videoUrl, { headers: { Range: badRange } }),
      baseEnv(),
      bg.ctx,
      { cache: fakeCache.cache, nowMs: () => NOW_MS, r2GetImpl: unexpectedR2 },
    );
    assert.equal(res.status, 416, `expected 416 for ${badRange}`);
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
  assert.equal(fakeCache.matchCount, matchBeforeBadRanges, "invalid/multi-range must fail before cache.match");
  assert.equal(r2CalledAfterFill, false);

  // 5. R2 416 on cache MISS preserves Content-Range with no-store.
  const otherUrl = await signMediaUrl(key, MEDIA_ORIGIN, {
    bucketTag: "d",
    storageKey: "attachments/v2/srv-1/other.mp4",
    exp,
    cd: "i",
    ct: "video/mp4",
    fn: "other.mp4",
  });
  const res416 = await handleMediaRequest(
    new Request(otherUrl, { headers: { Range: "bytes=9999-" } }),
    baseEnv(),
    bg.ctx,
    {
      cache: fakeCache.cache,
      nowMs: () => NOW_MS,
      r2GetImpl: async () => {
        throw new R2ReadError(416, "InvalidRange", "bytes */10");
      },
    },
  );
  assert.equal(res416.status, 416);
  assert.equal(res416.headers.get("content-range"), "bytes */10");
  assert.equal(res416.headers.get("cache-control"), "no-store");
});

test("skips caches.default.put on slow fill, slow R2 TTFB, truncated stream, missing Content-Length, or overflow while streaming body to client", async () => {
  __resetMediaWorkerKeyCacheForTests();
  const key = await mediaSignedUrlKey(SECRET_A);
  const exp = computeMediaSignedUrlExpiry(NOW_MS);
  const fakeCache = createFakeCache();
  const bg = createWaitUntil();

  // 1. Slow R2 body exceeding cacheFillTimeoutMs still delivers full body to client, skips cache.put.
  const slowUrl = await signMediaUrl(key, MEDIA_ORIGIN, {
    bucketTag: "d",
    storageKey: "attachments/v2/srv-1/slow.bin",
    exp,
    cd: "a",
    ct: "application/octet-stream",
    fn: "slow.bin",
  });
  const slowStream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode("part1-"));
      await new Promise((resolve) => setTimeout(resolve, 60));
      controller.enqueue(new TextEncoder().encode("part2"));
      controller.close();
    },
  });
  const slowRes = await handleMediaRequest(new Request(slowUrl), baseEnv(), bg.ctx, {
    cache: fakeCache.cache,
    nowMs: () => NOW_MS,
    cacheFillTimeoutMs: 15,
    r2GetImpl: async () => new Response(slowStream, { status: 200, headers: { "content-length": "11" } }),
  });
  assert.equal(slowRes.status, 200);
  assert.equal(await slowRes.text(), "part1-part2");
  await bg.flush();
  assert.equal(fakeCache.putCount, 0, "slow R2 fetch exceeding fill timeout must skip caches.default.put");

  // 2. Slow R2 TTFB exhausting fill deadline skips cache fill immediately.
  let virtualNow = NOW_MS;
  const slowTtfbUrl = await signMediaUrl(key, MEDIA_ORIGIN, {
    bucketTag: "d",
    storageKey: "attachments/v2/srv-1/slow-ttfb.bin",
    exp,
    cd: "a",
    ct: "application/octet-stream",
    fn: "slow-ttfb.bin",
  });
  const slowTtfbRes = await handleMediaRequest(new Request(slowTtfbUrl), baseEnv(), bg.ctx, {
    cache: fakeCache.cache,
    nowMs: () => virtualNow,
    cacheFillTimeoutMs: 15_000,
    r2GetImpl: async () => {
      virtualNow += 16_000;
      return new Response("late-body", { status: 200, headers: { "content-length": "9" } });
    },
  });
  assert.equal(slowTtfbRes.status, 200);
  assert.equal(await slowTtfbRes.text(), "late-body");
  await bg.flush();
  assert.equal(fakeCache.putCount, 0, "R2 TTFB exceeding fill deadline must skip caches.default.put");

  // 3. Truncated stream (actual bytes < Content-Length) aborts cache.put.
  const truncUrl = await signMediaUrl(key, MEDIA_ORIGIN, {
    bucketTag: "d",
    storageKey: "attachments/v2/srv-1/trunc.bin",
    exp,
    cd: "a",
    ct: "application/octet-stream",
    fn: "trunc.bin",
  });
  const truncRes = await handleMediaRequest(new Request(truncUrl), baseEnv(), bg.ctx, {
    cache: fakeCache.cache,
    nowMs: () => NOW_MS,
    r2GetImpl: async () => new Response("abc", { status: 200, headers: { "content-length": "10" } }),
  });
  assert.equal(await truncRes.text(), "abc");
  await bg.flush();
  assert.equal(fakeCache.putCount, 0, "truncated stream must never commit to caches.default");

  // 4. Streaming overflow (declared Content-Length <= max, actual stream > declared/max) aborts cache.put.
  const overflowUrl = await signMediaUrl(key, MEDIA_ORIGIN, {
    bucketTag: "d",
    storageKey: "attachments/v2/srv-1/overflow.bin",
    exp,
    cd: "a",
    ct: "application/octet-stream",
    fn: "overflow.bin",
  });
  const overflowRes = await handleMediaRequest(new Request(overflowUrl), baseEnv(), bg.ctx, {
    cache: fakeCache.cache,
    nowMs: () => NOW_MS,
    maxCacheableBytes: 4,
    r2GetImpl: async () => new Response("12345678", { status: 200, headers: { "content-length": "4" } }),
  });
  assert.equal(await overflowRes.text(), "12345678");
  await bg.flush();
  assert.equal(fakeCache.putCount, 0, "streaming overflow must abort caches.default.put");

  // 5. Missing or blank Content-Length skips caching cleanly.
  const noLenUrl = await signMediaUrl(key, MEDIA_ORIGIN, {
    bucketTag: "d",
    storageKey: "attachments/v2/srv-1/nolen.bin",
    exp,
    cd: "a",
    ct: "application/octet-stream",
    fn: "nolen.bin",
  });
  const noLenRes = await handleMediaRequest(new Request(noLenUrl), baseEnv(), bg.ctx, {
    cache: fakeCache.cache,
    nowMs: () => NOW_MS,
    r2GetImpl: async () => new Response("hello", { status: 200, headers: { "content-length": "" } }),
  });
  assert.equal(await noLenRes.text(), "hello");
  await bg.flush();
  assert.equal(fakeCache.putCount, 0);

  // 6. Non-GET/HEAD -> 405; HEAD -> 200 empty body; misconfigured env / short signing key -> 503.
  const postRes = await handleMediaRequest(new Request(noLenUrl, { method: "POST" }), baseEnv(), bg.ctx);
  assert.equal(postRes.status, 405);
  assert.equal(postRes.headers.get("allow"), "GET, HEAD");

  const headRes = await handleMediaRequest(new Request(noLenUrl, { method: "HEAD" }), baseEnv(), bg.ctx, {
    cache: null,
    nowMs: () => NOW_MS,
    r2GetImpl: async () => new Response("12345678", { status: 200, headers: { "content-length": "8" } }),
  });
  assert.equal(headRes.status, 200);
  assert.equal(await headRes.text(), "");
  assert.equal(headRes.headers.get("content-length"), "8");

  const badOriginRes = await handleMediaRequest(new Request(noLenUrl), baseEnv({ MEDIA_ORIGIN: "http://insecure.local" }), bg.ctx);
  assert.equal(badOriginRes.status, 503);

  const shortKeyRes = await handleMediaRequest(new Request(noLenUrl), baseEnv({ MEDIA_SIGNING_KEYS: "too-short" }), bg.ctx);
  assert.equal(shortKeyRes.status, 503);
});
