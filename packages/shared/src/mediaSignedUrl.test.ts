import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  MEDIA_SIGNED_URL_BUCKET_STEP_SECONDS,
  MEDIA_SIGNED_URL_MAX_TTL_SECONDS,
  SIGNED_THUMBNAILS_CAPABILITY,
  buildCanonicalMediaObjectPath,
  buildInternalMediaCacheUrl,
  buildMediaContentDisposition,
  computeMediaCacheTag,
  computeMediaSignedUrlExpiry,
  hasMediaCapability,
  isSafeInlineMediaContentType,
  mediaSignedUrlKey,
  normalizeMediaContentType,
  parseMediaObjectPath,
  parseMediaSignedUrlKeys,
  sanitizeMediaFilename,
  signMediaUrl,
  verifyMediaSignedUrl,
} from "./mediaSignedUrl";
import { R2ReadError, r2Get } from "./r2Read";

const SECRET_A = "media-signing-secret-alpha-0123456789abcdef";
const SECRET_B = "media-signing-secret-bravo-fedcba9876543210";
const MEDIA_BASE = "https://media.raftusercontent.com";

const LEGACY_SERVER_ID = "11111111-1111-4111-8111-111111111111";
const LEGACY_ATTACHMENT_ID = "22222222-2222-4222-8222-222222222222";
const LEGACY_ATTACHMENT_ID_2 = "33333333-3333-4333-8333-333333333333";

describe("mediaSignedUrl", () => {
  it("computes deterministic 30m x 2-step bucket expiry strictly in (30m, 60m]", () => {
    for (const sec of [0, 1, 899, 1799, 1800, 1801, 3599, 3600, 1_765_000_123]) {
      const exp = computeMediaSignedUrlExpiry(sec * 1000);
      const remaining = exp - sec;
      assert.equal(exp % MEDIA_SIGNED_URL_BUCKET_STEP_SECONDS, 0);
      assert.ok(remaining > MEDIA_SIGNED_URL_BUCKET_STEP_SECONDS, `remaining ${remaining} > 1800 at sec=${sec}`);
      assert.ok(remaining <= MEDIA_SIGNED_URL_BUCKET_STEP_SECONDS * 2, `remaining ${remaining} <= 3600 at sec=${sec}`);
    }
    assert.equal(computeMediaSignedUrlExpiry(1800 * 1000), computeMediaSignedUrlExpiry(3599 * 1000));
    assert.notEqual(computeMediaSignedUrlExpiry(3599 * 1000), computeMediaSignedUrlExpiry(3600 * 1000));
  });

  it("derives 12-char kid, enforces 32-byte minimum secret, binds origin, and supports key rotation", async () => {
    await assert.rejects(() => mediaSignedUrlKey("too-short-secret"), TypeError);
    const keyA = await mediaSignedUrlKey(SECRET_A);
    const keyB = await mediaSignedUrlKey(SECRET_B);
    assert.equal(keyA.kid.length, 12);
    assert.notEqual(keyA.kid, keyB.kid);

    const parsed = await parseMediaSignedUrlKeys(` ${SECRET_A} , ${SECRET_B}, ${SECRET_A} `);
    assert.deepEqual(parsed.map((k) => k.kid), [keyA.kid, keyB.kid]);

    const nowMs = 1_765_000_000_000;
    const exp = computeMediaSignedUrlExpiry(nowMs);
    const signedWithA = await signMediaUrl(keyA, MEDIA_BASE, {
      bucketTag: "d",
      storageKey: "attachments/v2/srv-1/obj-1",
      exp,
      cd: "i",
      ct: "image/webp",
      fn: "photo.webp",
    });

    const both = await verifyMediaSignedUrl(signedWithA, [keyB, keyA], { nowMs, origin: MEDIA_BASE });
    assert.equal(both.ok, true);
    if (both.ok) {
      assert.equal(both.claims.origin, MEDIA_BASE);
      assert.equal(both.claims.bucketTag, "d");
      assert.equal(both.claims.storageKey, "attachments/v2/srv-1/obj-1");
      assert.equal(both.claims.cd, "i");
      assert.equal(both.claims.ct, "image/webp");
      assert.equal(both.claims.fn, "photo.webp");
      assert.equal(both.claims.exp, exp);
    }

    // Replaying on another host fails signature check; mismatched expected origin fails wrong-origin.
    const swappedHost = signedWithA.replace(MEDIA_BASE, "https://media-staging.raftusercontent.com");
    assert.deepEqual(await verifyMediaSignedUrl(swappedHost, [keyA], { nowMs }), {
      ok: false,
      reason: "bad-signature",
    });
    assert.deepEqual(
      await verifyMediaSignedUrl(signedWithA, [keyA], { nowMs, origin: "https://media-staging.raftusercontent.com" }),
      { ok: false, reason: "wrong-origin" },
    );

    const onlyB = await verifyMediaSignedUrl(signedWithA, [keyB], { nowMs });
    assert.deepEqual(onlyB, { ok: false, reason: "unknown-kid" });
  });

  it("rejects tampering, malleability, active inline MIME, extra/duplicate params, expiry, and overlong TTL", async () => {
    const key = await mediaSignedUrlKey(SECRET_A);
    const nowMs = 1_765_000_000_000;
    const exp = computeMediaSignedUrlExpiry(nowMs);
    const signed = await signMediaUrl(key, MEDIA_BASE, {
      bucketTag: "l",
      storageKey: `${LEGACY_SERVER_ID}/${LEGACY_ATTACHMENT_ID}.pdf`,
      exp,
      cd: "i",
      ct: "application/pdf",
      fn: "report.pdf",
    });

    for (const [param, value] of [
      ["cd", "a"],
      ["ct", "text/html"],
      ["fn", "evil.html"],
      ["exp", String(exp + 60)],
    ] as const) {
      const tampered = new URL(signed);
      tampered.searchParams.set(param, value);
      assert.deepEqual(await verifyMediaSignedUrl(tampered.toString(), [key], { nowMs }), {
        ok: false,
        reason: "bad-signature",
      });
    }

    // Leading zeros on exp -> malformed.
    const paddedExp = new URL(signed);
    paddedExp.searchParams.set("exp", `00${exp}`);
    assert.deepEqual(await verifyMediaSignedUrl(paddedExp.toString(), [key], { nowMs }), {
      ok: false,
      reason: "malformed",
    });

    // Trailing-bit non-canonical base64url sig -> bad-signature.
    const malleatedSig = new URL(signed);
    const origSig = malleatedSig.searchParams.get("sig")!;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const lastIdx = alphabet.indexOf(origSig[origSig.length - 1]!);
    const altChar = alphabet[lastIdx ^ 1]!; // flips an unused padding bit of the 32-byte tag
    malleatedSig.searchParams.set("sig", `${origSig.slice(0, -1)}${altChar}`);
    assert.deepEqual(await verifyMediaSignedUrl(malleatedSig.toString(), [key], { nowMs }), {
      ok: false,
      reason: "bad-signature",
    });

    // Active web MIME types are refused for inline (`cd="i"`), allowed for attachment (`cd="a"`).
    assert.equal(isSafeInlineMediaContentType("text/html"), false);
    assert.equal(isSafeInlineMediaContentType("image/svg+xml"), false);
    assert.equal(isSafeInlineMediaContentType("application/pdf"), true);
    for (const activeCt of ["text/html", "image/svg+xml", "application/xhtml+xml", "application/javascript"]) {
      await assert.rejects(
        () => signMediaUrl(key, MEDIA_BASE, {
          bucketTag: "d",
          storageKey: "attachments/v2/srv-1/page.html",
          exp,
          cd: "i",
          ct: activeCt,
          fn: "page.html",
        }),
        TypeError,
      );
    }
    const downloadSvg = await signMediaUrl(key, MEDIA_BASE, {
      bucketTag: "d",
      storageKey: "attachments/v2/srv-1/diagram.svg",
      exp,
      cd: "a",
      ct: "image/svg+xml",
      fn: "diagram.svg",
    });
    assert.equal((await verifyMediaSignedUrl(downloadSvg, [key], { nowMs })).ok, true);

    // Millisecond exp (out of bounds) rejected at sign time.
    await assert.rejects(
      () => signMediaUrl(key, MEDIA_BASE, {
        bucketTag: "d",
        storageKey: "attachments/v2/srv-1/obj-1",
        exp: nowMs,
        cd: "i",
        ct: "image/png",
        fn: "a.png",
      }),
      TypeError,
    );

    // Extra param, duplicate param, hash fragment, userinfo -> malformed.
    assert.deepEqual(await verifyMediaSignedUrl(`${signed}&extra=1`, [key], { nowMs }), {
      ok: false,
      reason: "malformed",
    });
    assert.deepEqual(await verifyMediaSignedUrl(`${signed}&cd=a`, [key], { nowMs }), {
      ok: false,
      reason: "malformed",
    });
    assert.deepEqual(await verifyMediaSignedUrl(`${signed}#frag`, [key], { nowMs }), {
      ok: false,
      reason: "malformed",
    });
    assert.deepEqual(
      await verifyMediaSignedUrl(signed.replace("https://", "https://user:pass@"), [key], { nowMs }),
      { ok: false, reason: "malformed" },
    );

    // Expired at exp; too-long beyond MEDIA_SIGNED_URL_MAX_TTL_SECONDS.
    assert.deepEqual(await verifyMediaSignedUrl(signed, [key], { nowMs: exp * 1000 }), {
      ok: false,
      reason: "expired",
    });
    const tooFar = await signMediaUrl(key, MEDIA_BASE, {
      bucketTag: "t",
      storageKey: "thumbs/srv-1/att-1.webp",
      exp: Math.floor(nowMs / 1000) + MEDIA_SIGNED_URL_MAX_TTL_SECONDS + 60,
      cd: "i",
      ct: "image/webp",
      fn: "thumb.webp",
    });
    assert.deepEqual(await verifyMediaSignedUrl(tooFar, [key], { nowMs }), {
      ok: false,
      reason: "too-long",
    });
  });

  it("blocks /_cache/*, quarantine/, data-exports/, multi-encoded traversal, smuggling, non-canonical paths, and prefix mismatches BEFORE signature", async () => {
    const key = await mediaSignedUrlKey(SECRET_A);
    const nowMs = 1_765_000_000_000;
    const exp = computeMediaSignedUrlExpiry(nowMs);
    const valid = await signMediaUrl(key, MEDIA_BASE, {
      bucketTag: "d",
      storageKey: "attachments/v2/srv-1/obj-1",
      exp,
      cd: "i",
      ct: "image/webp",
      fn: "photo.webp",
    });
    const querySuffix = new URL(valid).search;

    // Parser-differential smuggling attempts (backslash, control chars, `?` before `/`).
    const smuggledUrls = [
      `${MEDIA_BASE}\\_cache/v1/a/d/attachments/v2/srv-1/obj-1${querySuffix}`,
      `${MEDIA_BASE}\\/v1/a/d/attachments/v2/srv-1/obj-1${querySuffix}`,
      `${MEDIA_BASE}?/v1/a/d/attachments/v2/srv-1/obj-1${querySuffix}`,
      `https://media.raftusercontent.com\t/v1/a/d/attachments/v2/srv-1/obj-1${querySuffix}`,
      `https://media.raftusercontent.com/v1/a/d/attachments/v2/srv-1/obj-1${querySuffix}\r\n`,
    ];
    for (const url of smuggledUrls) {
      const res = await verifyMediaSignedUrl(url, [key], { nowMs });
      assert.equal(res.ok, false, `smuggled URL must fail: ${JSON.stringify(url)}`);
    }

    const forbiddenUrls = [
      `${MEDIA_BASE}/_cache/v1/a/d/attachments/v2/srv-1/obj-1`,
      `${MEDIA_BASE}/_CACHE/v1/a/d/attachments/v2/srv-1/obj-1`,
      `${MEDIA_BASE}/v1/a/d/quarantine/srv-1/obj-1`,
      `${MEDIA_BASE}/v1/a/l/quarantine/srv-1/obj-1`,
      `${MEDIA_BASE}/v1/a/l/data-exports/srv-1/archive.zip`,
      `${MEDIA_BASE}/v1/a/d/attachments/v2/../../quarantine/srv-1/obj-1`,
      `${MEDIA_BASE}/v1/a/d/attachments/v2/%2e%2e/%2e%2e/quarantine/srv-1/obj-1`,
      `${MEDIA_BASE}/v1/a/d/attachments/v2/%2E%2E/quarantine/obj-1`,
      `${MEDIA_BASE}/v1/a/d/attachments/v2/%252e%252e/quarantine/obj-1`,
      `${MEDIA_BASE}/v1/a/d/attachments/v2/%2525252e%2525252e/quarantine/obj-1`,
      `${MEDIA_BASE}/v1/a/d/attachments/v2/%25252571uarantine/obj-1`,
      `${MEDIA_BASE}/v1/a/d/%61ttachments/v2/srv-1/obj-1`, // non-canonical percent-encoding
      `${MEDIA_BASE}//quarantine/srv-1/obj-1`,
      `${MEDIA_BASE}/v1/a/d//quarantine/srv-1/obj-1`,
      `${MEDIA_BASE}/v1/a/d/attachments/v2/srv-1%2f..%2fquarantine`,
      `${MEDIA_BASE}/v1/a/d/attachments/v2/srv-1%5cquarantine`,
      `${MEDIA_BASE}/v1/a/d/attachments/v2/srv-1/obj-1%00.png`,
      `${MEDIA_BASE}/v1/a/d/thumbs/srv-1/att-1.webp`,
      `${MEDIA_BASE}/v1/a/t/attachments/v2/srv-1/obj-1`,
      `${MEDIA_BASE}/v1/a/l/attachments/v2/srv-1/obj-1`,
      `${MEDIA_BASE}/v1/a/l/attachments/v3/srv-1/obj-1`,
      `${MEDIA_BASE}/v1/a/l/content/v3/thumbs/srv-1/att-1.webp`,
      `${MEDIA_BASE}/v1/a/l/thumbs/srv-1/att-1.webp`,
      `${MEDIA_BASE}/v1/a/l/previews/srv-1/att-1.webp`,
      `${MEDIA_BASE}/v1/a/l/srv-1/att-1.pdf`, // non-UUID legacy key rejected by allowlist
      `${MEDIA_BASE}/v1/a/l/apps/artifacts/foo/bar`, // non-attachment bucket prefix rejected by allowlist
      `${MEDIA_BASE}/v1/a/l/${LEGACY_SERVER_ID}/other/${LEGACY_ATTACHMENT_ID}.pdf`, // unknown subdir rejected
      `${MEDIA_BASE}/v1/a/x/attachments/v2/srv-1/obj-1`,
    ];

    for (const url of forbiddenUrls) {
      const res = await verifyMediaSignedUrl(url, [key], { nowMs });
      assert.deepEqual(res, { ok: false, reason: "forbidden-path" }, `expected forbidden-path for ${url}`);
    }

    assert.equal(parseMediaObjectPath("/v1/a/d/attachments/v2/thumbs/srv-1/att-1.webp")?.storageKey, "attachments/v2/thumbs/srv-1/att-1.webp");
    assert.equal(parseMediaObjectPath("/v1/a/t/previews/srv-1/att-1.webp")?.storageKey, "previews/srv-1/att-1.webp");
    assert.equal(
      parseMediaObjectPath(`/v1/a/l/${LEGACY_SERVER_ID}/${LEGACY_ATTACHMENT_ID_2}.webp`)?.storageKey,
      `${LEGACY_SERVER_ID}/${LEGACY_ATTACHMENT_ID_2}.webp`,
    );
    assert.equal(
      parseMediaObjectPath(`/v1/a/l/${LEGACY_SERVER_ID}/onboarding/${LEGACY_ATTACHMENT_ID_2}.html`)?.storageKey,
      `${LEGACY_SERVER_ID}/onboarding/${LEGACY_ATTACHMENT_ID_2}.html`,
    );
    assert.equal(parseMediaObjectPath("/v1/a/l/previews/srv-1/att-1.webp"), null);
    assert.equal(buildCanonicalMediaObjectPath("l", "quarantine/srv-1/obj-1"), null);
    assert.equal(buildCanonicalMediaObjectPath("l", "data-exports/export.zip"), null);
    assert.equal(buildCanonicalMediaObjectPath("d", "attachments/v2/srv-1/\uD800bad"), null);

    await assert.rejects(
      () => signMediaUrl(key, MEDIA_BASE, {
        bucketTag: "l",
        storageKey: "quarantine/srv-1/obj-1",
        exp,
        cd: "i",
        ct: "image/png",
        fn: "a.png",
      }),
      TypeError,
    );
    await assert.rejects(
      () => signMediaUrl(key, MEDIA_BASE, {
        bucketTag: "d",
        storageKey: "attachments/v2/../quarantine/obj-1",
        exp,
        cd: "i",
        ct: "image/png",
        fn: "a.png",
      }),
      TypeError,
    );
  });

  it("builds internal cache URL, deterministic Cache-Tag, safe Content-Disposition, and capability parsing", async () => {
    assert.equal(
      buildInternalMediaCacheUrl(`${MEDIA_BASE}/ignored`, "d", "attachments/v2/srv-1/obj-1"),
      `${MEDIA_BASE}/_cache/v1/a/d/attachments/v2/srv-1/obj-1`,
    );
    const tag = await computeMediaCacheTag("d", "attachments/v2/srv-1/obj-1");
    assert.match(tag, /^att-k-[0-9a-f]{16}$/);
    assert.equal(tag, await computeMediaCacheTag("d", "attachments/v2/srv-1/obj-1"));

    assert.equal(normalizeMediaContentType("Image/PNG"), "image/png");
    assert.equal(normalizeMediaContentType("text/html; charset=utf-8"), null);
    assert.equal(normalizeMediaContentType("image/png\r\nX-Evil: 1"), null);

    assert.equal(sanitizeMediaFilename("hello\r\nworld/a\\b.png"), "hello_world_a_b.png");
    assert.equal(sanitizeMediaFilename(".."), "attachment");
    assert.equal(sanitizeMediaFilename("."), "attachment");
    assert.equal(sanitizeMediaFilename("bad\uD800name.png"), "bad_name.png");
    const cd = buildMediaContentDisposition("a", '设计"稿;\r\n测试\uD800.pdf');
    assert.ok(cd.startsWith('attachment; filename="'));
    assert.ok(!cd.includes("\r") && !cd.includes("\n"));
    assert.ok(cd.includes("filename*=UTF-8''"));

    assert.equal(hasMediaCapability("signed_thumbnails_v1", SIGNED_THUMBNAILS_CAPABILITY), true);
    assert.equal(hasMediaCapability("foo, signed_thumbnails_v1 , bar", SIGNED_THUMBNAILS_CAPABILITY), true);
    assert.equal(hasMediaCapability("other_v1", SIGNED_THUMBNAILS_CAPABILITY), false);
    assert.equal(hasMediaCapability(undefined, SIGNED_THUMBNAILS_CAPABILITY), false);
  });

  it("validates R2 bucket/key/range and handles 206, 416, NoSuchKey, and unsolicited 206 in shared r2Read", async () => {
    const settings = {
      endpoint: "https://acct.r2.cloudflarestorage.com/",
      bucket: "raft-attachments",
      accessKeyId: "AKIA_TEST",
      secretAccessKey: "SECRET_TEST",
    };
    const now = new Date("2026-12-06T05:00:00Z");

    // Rejects bucket escape, empty key (ListObjects), bad bucket, bad endpoint, bad range.
    await assert.rejects(() => r2Get(settings, "../other-bucket/secret", now), TypeError);
    await assert.rejects(() => r2Get(settings, "", now), TypeError);
    await assert.rejects(() => r2Get(settings, "a//b", now), TypeError);
    await assert.rejects(() => r2Get({ ...settings, bucket: "../other" }, "a/b", now), TypeError);
    await assert.rejects(() => r2Get({ ...settings, endpoint: "https://acct.r2.cloudflarestorage.com/extra" }, "a/b", now), TypeError);
    await assert.rejects(() => r2Get(settings, "a/b", now, { range: "bytes=0-10, 20-30" }), TypeError);
    await assert.rejects(() => r2Get(settings, "a/b", now, { range: "bytes=0-10\r\nX-Evil: 1" }), TypeError);

    // Valid Range 206 read signs `range` header.
    let seenHeaders: Headers | null = null;
    const partial = await r2Get(settings, "attachments/v2/srv-1/video.mp4", now, {
      range: " bytes=0-1023 ",
      fetchImpl: async (_input, init) => {
        seenHeaders = new Headers(init?.headers);
        return new Response("partial-bytes", {
          status: 206,
          headers: { "Content-Range": "bytes 0-1023/4096" },
        });
      },
    });
    assert.ok(partial);
    assert.equal(partial.status, 206);
    assert.equal(seenHeaders!.get("range"), "bytes=0-1023");
    assert.match(seenHeaders!.get("authorization") ?? "", /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date/);

    // 416 preserves Content-Range on R2ReadError.
    await assert.rejects(
      () => r2Get(settings, "attachments/v2/srv-1/video.mp4", now, {
        range: "bytes=99999-",
        fetchImpl: async () => new Response("<Error><Code>InvalidRange</Code></Error>", {
          status: 416,
          headers: { "Content-Range": "bytes */4096" },
        }),
      }),
      (err: unknown) => err instanceof R2ReadError && err.status === 416 && err.code === "InvalidRange" && err.contentRange === "bytes */4096",
    );

    // Unsolicited 206 when no Range was requested throws R2ReadError.
    await assert.rejects(
      () => r2Get(settings, "attachments/v2/srv-1/video.mp4", now, {
        fetchImpl: async () => new Response("partial", { status: 206 }),
      }),
      (err: unknown) => err instanceof R2ReadError && err.status === 206,
    );

    // 404 NoSuchKey -> null; 404 NoSuchBucket -> R2ReadError.
    const missing = await r2Get(settings, "attachments/v2/srv-1/gone.bin", now, {
      fetchImpl: async () => new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 }),
    });
    assert.equal(missing, null);
    await assert.rejects(
      () => r2Get(settings, "attachments/v2/srv-1/gone.bin", now, {
        fetchImpl: async () => new Response("<Error><Code>NoSuchBucket</Code></Error>", { status: 404 }),
      }),
      (err: unknown) => err instanceof R2ReadError && err.status === 404 && err.code === "NoSuchBucket",
    );
  });
});
