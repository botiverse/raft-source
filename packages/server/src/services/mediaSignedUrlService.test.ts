import assert from "node:assert/strict";
import {
  SIGNED_THUMBNAILS_CAPABILITY,
  mediaSignedUrlKey,
  verifyMediaSignedUrl,
} from "@botiverse/raft-shared/src/mediaSignedUrl";
import {
  __resetMediaSignedUrlServiceForTests,
  isMediaCdnOriginalAttachmentsEnabled,
  isMediaCdnSigningConfigured,
  resolveAttachmentReadSignedUrl,
  resolveAttachmentSvgRasterPreviewUrl,
  resolveAttachmentThumbnailUrl,
  runWithMediaCapabilities,
  shouldSignLegacyAttachmentThumbnails,
  shouldWritePrivateAttachmentThumbnails,
} from "./mediaSignedUrlService";
import { buildPrivateAttachmentThumbnailKey, isPrivateAttachmentThumbnailKey, resolvePublicAssetUrl } from "./storageService";
import { buildAttachmentTransferArtifactPlan, buildSvgRasterTransferKey } from "./attachmentTransferIntentService";
import { projectRichMessageSocketPayload } from "./messageRealtimeEvents";

const SECRET = "server-media-signing-secret-0123456789abcdef";
const MEDIA_ORIGIN = "https://media.raftusercontent.com";
const SERVER_ID = "11111111-1111-4111-8111-111111111111";
const ATT_ID = "22222222-2222-4222-8222-222222222222";
const NOW_MS = 1_765_000_000_000;

describe("mediaSignedUrlService", () => {
  afterEach(() => {
    __resetMediaSignedUrlServiceForTests();
  });

  it("fails closed when MEDIA_CDN_BASE_URL or MEDIA_SIGNING_KEY is missing, non-HTTPS, has a path, or is <32B", () => {
    assert.equal(isMediaCdnSigningConfigured({}), false);
    assert.equal(isMediaCdnSigningConfigured({ MEDIA_CDN_BASE_URL: "http://media.local", MEDIA_SIGNING_KEY: SECRET }), false);
    assert.equal(isMediaCdnSigningConfigured({ MEDIA_CDN_BASE_URL: `${MEDIA_ORIGIN}/subpath`, MEDIA_SIGNING_KEY: SECRET }), false);
    assert.equal(isMediaCdnSigningConfigured({ MEDIA_CDN_BASE_URL: MEDIA_ORIGIN, MEDIA_SIGNING_KEY: "too-short" }), false);
    assert.equal(
      isMediaCdnSigningConfigured({
        MEDIA_CDN_BASE_URL: MEDIA_ORIGIN,
        MEDIA_SIGNING_KEY: `${SECRET},extra-comma-key-0123456789abcdef`,
      }),
      false,
    );
    assert.equal(isMediaCdnSigningConfigured({ MEDIA_CDN_BASE_URL: MEDIA_ORIGIN, MEDIA_SIGNING_KEY: SECRET }), true);
    assert.equal(isMediaCdnOriginalAttachmentsEnabled({ MEDIA_CDN_BASE_URL: MEDIA_ORIGIN, MEDIA_SIGNING_KEY: SECRET }), false);
    assert.equal(
      isMediaCdnOriginalAttachmentsEnabled({
        MEDIA_CDN_BASE_URL: MEDIA_ORIGIN,
        MEDIA_SIGNING_KEY: SECRET,
        MEDIA_CDN_ORIGINAL_ATTACHMENTS_ENABLED: "1",
      }),
      true,
    );
    assert.equal(shouldSignLegacyAttachmentThumbnails({ MEDIA_CDN_BASE_URL: MEDIA_ORIGIN, MEDIA_SIGNING_KEY: SECRET }), false);
    // Private thumbnail writes require complete S3_DIRECT_UPLOAD_* config (never local disk fallback).
    assert.equal(
      shouldWritePrivateAttachmentThumbnails({
        MEDIA_CDN_BASE_URL: MEDIA_ORIGIN,
        MEDIA_SIGNING_KEY: SECRET,
      }),
      false,
    );
    assert.equal(
      shouldWritePrivateAttachmentThumbnails({
        MEDIA_CDN_BASE_URL: MEDIA_ORIGIN,
        MEDIA_SIGNING_KEY: SECRET,
        S3_DIRECT_UPLOAD_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
        S3_DIRECT_UPLOAD_BUCKET: "raft-direct",
      }),
      false,
    );
    assert.equal(
      shouldWritePrivateAttachmentThumbnails({
        MEDIA_CDN_BASE_URL: MEDIA_ORIGIN,
        MEDIA_SIGNING_KEY: SECRET,
        S3_DIRECT_UPLOAD_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
        S3_DIRECT_UPLOAD_BUCKET: "raft-direct",
        S3_DIRECT_UPLOAD_ACCESS_KEY_ID: "ak",
        S3_DIRECT_UPLOAD_SECRET_ACCESS_KEY: "sk",
      }),
      true,
    );
  });

  it("signs URLs synchronously that verify byte-for-byte with WebCrypto verifyMediaSignedUrl", async () => {
    const env = {
      MEDIA_CDN_BASE_URL: MEDIA_ORIGIN,
      MEDIA_SIGNING_KEY: SECRET,
      MEDIA_CDN_ORIGINAL_ATTACHMENTS_ENABLED: "1",
    };
    const workerKey = await mediaSignedUrlKey(SECRET);

    const direct = resolveAttachmentReadSignedUrl({
      storageKey: `attachments/v2/${SERVER_ID}/server/${ATT_ID}/obj-1.pdf`,
      filename: "design.pdf",
      mimeType: "application/pdf",
      disposition: "inline",
      nowMs: NOW_MS,
      env,
    });
    assert.ok(direct);
    const verifiedDirect = await verifyMediaSignedUrl(direct.url, [workerKey], { nowMs: NOW_MS, origin: MEDIA_ORIGIN });
    assert.equal(verifiedDirect.ok, true);
    if (verifiedDirect.ok) {
      assert.equal(verifiedDirect.claims.bucketTag, "d");
      assert.equal(verifiedDirect.claims.cd, "i");
      assert.equal(verifiedDirect.claims.ct, "application/pdf");
      assert.equal(verifiedDirect.claims.fn, "design.pdf");
      assert.equal(new Date(verifiedDirect.claims.exp * 1000).toISOString(), direct.expiresAt);
    }

    // Active MIME type (even with charset parameters) requested inline downgrades to attachment (`cd="a"`).
    const html = resolveAttachmentReadSignedUrl({
      storageKey: `${SERVER_ID}/${ATT_ID}.html`,
      filename: "page.html",
      mimeType: "text/html; charset=utf-8",
      disposition: "inline",
      nowMs: NOW_MS,
      env,
    });
    assert.ok(html);
    const verifiedHtml = await verifyMediaSignedUrl(html.url, [workerKey], { nowMs: NOW_MS, origin: MEDIA_ORIGIN });
    assert.equal(verifiedHtml.ok, true);
    if (verifiedHtml.ok) {
      assert.equal(verifiedHtml.claims.bucketTag, "l");
      assert.equal(verifiedHtml.claims.cd, "a");
      assert.equal(verifiedHtml.claims.ct, "text/html");
    }

    // Parameterized safe MIME types strip `; charset=...` so `ct` preserves the base MIME type.
    const plain = resolveAttachmentReadSignedUrl({
      storageKey: `attachments/v2/${SERVER_ID}/server/${ATT_ID}/note.txt`,
      filename: "note.txt",
      mimeType: "text/plain; charset=utf-8",
      disposition: "inline",
      nowMs: NOW_MS,
      env,
    });
    assert.ok(plain);
    const verifiedPlain = await verifyMediaSignedUrl(plain.url, [workerKey], { nowMs: NOW_MS, origin: MEDIA_ORIGIN });
    assert.equal(verifiedPlain.ok, true);
    if (verifiedPlain.ok) {
      assert.equal(verifiedPlain.claims.cd, "i");
      assert.equal(verifiedPlain.claims.ct, "text/plain");
    }

    // Non-allowlisted / quarantine keys are refused (null).
    assert.equal(
      resolveAttachmentReadSignedUrl({
        storageKey: "quarantine/srv/obj",
        filename: "x.png",
        mimeType: "image/png",
        disposition: "inline",
        nowMs: NOW_MS,
        env,
      }),
      null,
    );
  });

  it("gates signed thumbnails and SVG raster previews on X-Raft-Media-Capabilities except when alwaysEmitSigned is set", async () => {
    const env = {
      MEDIA_CDN_BASE_URL: MEDIA_ORIGIN,
      MEDIA_SIGNING_KEY: SECRET,
      CDN_BASE_URL: "https://cdn.raft.test",
    };
    const workerKey = await mediaSignedUrlKey(SECRET);
    const privateThumbKey = buildPrivateAttachmentThumbnailKey(SERVER_ID, ATT_ID);
    assert.equal(isPrivateAttachmentThumbnailKey(privateThumbKey), true);
    assert.equal(buildSvgRasterTransferKey(privateThumbKey), `attachments/v2/previews/${SERVER_ID}/${ATT_ID}.webp`);

    // Transfer artifact plan puts private thumbnails & SVG rasters on `attachment` backend (not `cdn`).
    const plan = buildAttachmentTransferArtifactPlan({
      storageKey: `attachments/v2/${SERVER_ID}/server/${ATT_ID}/obj-1.svg`,
      thumbnailKey: privateThumbKey,
      mimeType: "image/svg+xml",
    });
    assert.deepEqual(plan, [
      { role: "original", backend: "attachment", storageKey: `attachments/v2/${SERVER_ID}/server/${ATT_ID}/obj-1.svg` },
      { role: "thumbnail", backend: "attachment", storageKey: privateThumbKey },
      { role: "svg_raster_preview", backend: "attachment", storageKey: `attachments/v2/previews/${SERVER_ID}/${ATT_ID}.webp` },
    ]);

    // Without capability header (old mobile <= 1.36.0 or room broadcast): returns null for private thumbnails.
    assert.equal(resolveAttachmentThumbnailUrl(privateThumbKey, { nowMs: NOW_MS, env }), null);
    assert.equal(resolveAttachmentSvgRasterPreviewUrl(privateThumbKey, "image/svg+xml", { nowMs: NOW_MS, env }), null);

    // With capability header: returns valid WebCrypto-verifiable signed URLs on bucket `d`.
    const { thumbUrl, rasterUrl } = runWithMediaCapabilities(SIGNED_THUMBNAILS_CAPABILITY, () => ({
      thumbUrl: resolveAttachmentThumbnailUrl(privateThumbKey, { nowMs: NOW_MS, env }),
      rasterUrl: resolveAttachmentSvgRasterPreviewUrl(privateThumbKey, "image/svg+xml", { nowMs: NOW_MS, env }),
    }));
    assert.ok(thumbUrl && rasterUrl);
    const verifiedThumb = await verifyMediaSignedUrl(thumbUrl, [workerKey], { nowMs: NOW_MS, origin: MEDIA_ORIGIN });
    const verifiedRaster = await verifyMediaSignedUrl(rasterUrl, [workerKey], { nowMs: NOW_MS, origin: MEDIA_ORIGIN });
    assert.equal(verifiedThumb.ok, true);
    assert.equal(verifiedRaster.ok, true);
    if (verifiedThumb.ok && verifiedRaster.ok) {
      assert.equal(verifiedThumb.claims.bucketTag, "d");
      assert.equal(verifiedThumb.claims.storageKey, privateThumbKey);
      assert.equal(verifiedRaster.claims.bucketTag, "d");
      assert.equal(verifiedRaster.claims.storageKey, `attachments/v2/previews/${SERVER_ID}/${ATT_ID}.webp`);
    }

    // `alwaysEmitSigned: true` (POST /api/attachments/urls) emits signed URL even without capability header.
    const refreshThumb = resolveAttachmentThumbnailUrl(privateThumbKey, { alwaysEmitSigned: true, nowMs: NOW_MS, env });
    assert.equal(refreshThumb, thumbUrl);

    // Legacy thumbnail stays on CDN_BASE_URL before MEDIA_CDN_SIGN_LEGACY_THUMBS=1, then signs on bucket `t`.
    const legacyThumbKey = `thumbs/${SERVER_ID}/${ATT_ID}.webp`;
    assert.equal(resolveAttachmentThumbnailUrl(legacyThumbKey, { nowMs: NOW_MS, env }), `https://cdn.raft.test/${legacyThumbKey}`);
    const migratedEnv = { ...env, MEDIA_CDN_SIGN_LEGACY_THUMBS: "1" };
    assert.equal(resolveAttachmentThumbnailUrl(legacyThumbKey, { nowMs: NOW_MS, env: migratedEnv }), null);
    const signedLegacy = runWithMediaCapabilities(SIGNED_THUMBNAILS_CAPABILITY, () =>
      resolveAttachmentThumbnailUrl(legacyThumbKey, { nowMs: NOW_MS, env: migratedEnv }),
    );
    assert.ok(signedLegacy);
    const verifiedLegacy = await verifyMediaSignedUrl(signedLegacy, [workerKey], { nowMs: NOW_MS, origin: MEDIA_ORIGIN });
    assert.equal(verifiedLegacy.ok, true);
    if (verifiedLegacy.ok) assert.equal(verifiedLegacy.claims.bucketTag, "t");

    // Defense-in-depth: resolvePublicAssetUrl never emits a public CDN URL for private attachment keys.
    const prevCdn = process.env.CDN_BASE_URL;
    const prevMediaOrigin = process.env.MEDIA_CDN_BASE_URL;
    const prevMediaKey = process.env.MEDIA_SIGNING_KEY;
    process.env.CDN_BASE_URL = "https://cdn.raft.test";
    process.env.MEDIA_CDN_BASE_URL = MEDIA_ORIGIN;
    process.env.MEDIA_SIGNING_KEY = SECRET;
    __resetMediaSignedUrlServiceForTests();
    try {
      assert.equal(resolvePublicAssetUrl(privateThumbKey), null);
      assert.equal(resolvePublicAssetUrl(`attachments/v2/previews/${SERVER_ID}/${ATT_ID}.webp`), null);

      // Room socket broadcasts scrub signed media CDN thumbnail URLs so old mobile (<= 1.36.0)
      // never receives expiring URLs, while keeping legacy CDN_BASE_URL thumbnails intact.
      const broadcastPayload = projectRichMessageSocketPayload({
        id: "msg-1",
        content: "hi",
        attachments: [
          { id: "a1", thumbnailUrl: thumbUrl, rasterPreviewUrl: rasterUrl },
          { id: "a2", thumbnailUrl: `https://cdn.raft.test/${legacyThumbKey}` },
        ],
      });
      assert.deepEqual(broadcastPayload.attachments, [
        { id: "a1", thumbnailUrl: null, rasterPreviewUrl: null, hasThumbnail: true },
        { id: "a2", thumbnailUrl: `https://cdn.raft.test/${legacyThumbKey}` },
      ]);
    } finally {
      if (prevCdn === undefined) delete process.env.CDN_BASE_URL;
      else process.env.CDN_BASE_URL = prevCdn;
      if (prevMediaOrigin === undefined) delete process.env.MEDIA_CDN_BASE_URL;
      else process.env.MEDIA_CDN_BASE_URL = prevMediaOrigin;
      if (prevMediaKey === undefined) delete process.env.MEDIA_SIGNING_KEY;
      else process.env.MEDIA_SIGNING_KEY = prevMediaKey;
      __resetMediaSignedUrlServiceForTests();
    }
  });
});
