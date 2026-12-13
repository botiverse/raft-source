import assert from "node:assert/strict";
import {
  ALL_LEGACY_THUMB_PREFIXES,
  DEFAULT_UNREFERENCED_MIN_AGE_MS,
  buildLiveLegacyThumbnailKeySet,
  computeTestEtag,
  isAllowedLegacyThumbKey,
  normalizeEtag,
  parseCliArgs,
  resolveLegacyThumbnailMigrationBucketConfigs,
  runLegacyThumbnailMigration,
  type BucketAdapter,
} from "../../scripts/migrate-legacy-thumbnails-to-private";

const SNAPSHOT_TIME_MS = Date.parse("2026-12-06T12:00:00.000Z");
const OLD_DATE = new Date(SNAPSHOT_TIME_MS - DEFAULT_UNREFERENCED_MIN_AGE_MS - 60_000);
const RECENT_DATE = new Date(SNAPSHOT_TIME_MS - 5 * 60_000);

class FakeBucket implements BucketAdapter {
  readonly objects = new Map<string, { body: Uint8Array; etag: string; lastModified?: Date; contentType?: string }>();
  readonly deleted: string[] = [];
  readonly copiedKeys: string[] = [];

  constructor(
    public readonly bucket: string,
    public readonly endpoint = "https://acct.r2.cloudflarestorage.com",
    private readonly peers: Map<string, FakeBucket> = new Map(),
  ) {}

  seed(key: string, content: string, options: { lastModified?: Date; contentType?: string } = {}) {
    const body = Buffer.from(content);
    this.objects.set(key, {
      body,
      etag: computeTestEtag(body),
      lastModified: "lastModified" in options ? options.lastModified : OLD_DATE,
      contentType: options.contentType ?? "image/webp",
    });
  }

  async *listByPrefix(prefix: string) {
    for (const [key, value] of this.objects) {
      if (key.startsWith(prefix)) {
        yield {
          key,
          size: value.body.byteLength,
          etag: value.etag,
          lastModified: value.lastModified,
          contentType: value.contentType,
        };
      }
    }
  }

  async head(key: string) {
    const obj = this.objects.get(key);
    return obj ? { size: obj.body.byteLength, etag: obj.etag, contentType: obj.contentType } : null;
  }

  async copyFromSameEndpoint(sourceBucket: string, key: string, contentType?: string) {
    const peer = this.peers.get(sourceBucket);
    assert.ok(peer, `missing peer bucket ${sourceBucket}`);
    const obj = peer.objects.get(key);
    assert.ok(obj, `missing key ${key} in ${sourceBucket}`);
    this.objects.set(key, {
      body: new Uint8Array(obj.body),
      etag: obj.etag,
      lastModified: obj.lastModified,
      contentType: contentType ?? obj.contentType,
    });
    this.copiedKeys.push(key);
  }

  async getBytes(key: string) {
    const obj = this.objects.get(key);
    assert.ok(obj, `missing key ${key}`);
    return { body: new Uint8Array(obj.body), contentType: obj.contentType };
  }

  async putBytes(key: string, body: Uint8Array, contentType?: string) {
    const copy = new Uint8Array(body);
    this.objects.set(key, { body: copy, etag: computeTestEtag(copy), lastModified: OLD_DATE, contentType });
    this.copiedKeys.push(key);
  }

  async delete(key: string) {
    this.objects.delete(key);
    this.deleted.push(key);
  }
}

describe("migrate-legacy-thumbnails-to-private", () => {
  test("strictly allowlists all four prefixes on the single CDN bucket, derives SVG previews, and normalizes ETags", () => {
    assert.deepEqual(ALL_LEGACY_THUMB_PREFIXES, [
      "thumbs/",
      "previews/",
      "content/v2/thumbs/",
      "content/v2/previews/",
    ]);
    assert.equal(isAllowedLegacyThumbKey("thumbs/srv-1/att-1.webp"), true);
    assert.equal(isAllowedLegacyThumbKey("previews/srv-1/att-1.webp"), true);
    assert.equal(isAllowedLegacyThumbKey("content/v2/thumbs/srv-1/att-1.webp"), true);
    assert.equal(isAllowedLegacyThumbKey("content/v2/previews/srv-1/att-1.webp"), true);
    assert.equal(isAllowedLegacyThumbKey("avatars/user-1/abc.webp"), false);
    assert.equal(isAllowedLegacyThumbKey("server-icons/srv-1/abc.webp"), false);
    assert.equal(isAllowedLegacyThumbKey("integration-logos/app-1/abc.webp"), false);
    assert.equal(isAllowedLegacyThumbKey("thumbs/../avatars/user-1/abc.webp"), false);
    assert.equal(normalizeEtag('"ABC123"'), "abc123");
    assert.equal(normalizeEtag('W/"ABC123"'), "abc123");

    const live = buildLiveLegacyThumbnailKeySet([
      { thumbnailKey: "thumbs/srv-1/a1.webp", mimeType: "image/png" },
      { thumbnailKey: "thumbs/srv-1/svg1.webp", mimeType: "image/svg+xml; charset=utf-8" },
      { thumbnailKey: "content/v2/thumbs/srv-1/svg2.webp", mimeType: "image/svg+xml" },
      { thumbnailKey: "attachments/v2/thumbs/srv-1/a3.webp", mimeType: "image/png" },
    ]);
    assert.deepEqual([...live].sort(), [
      "content/v2/previews/srv-1/svg2.webp",
      "content/v2/thumbs/srv-1/svg2.webp",
      "previews/srv-1/svg1.webp",
      "thumbs/srv-1/a1.webp",
      "thumbs/srv-1/svg1.webp",
    ]);
  });

  test("scans all four prefixes on single CDN bucket, enforces ETag, LastModified margin, --expect-unreferenced, and cleans private orphans", async () => {
    const peers = new Map<string, FakeBucket>();
    const cdn = new FakeBucket("raft-cdn-public", "https://acct.r2.cloudflarestorage.com", peers);
    const priv = new FakeBucket("raft-thumbs-private", "https://acct.r2.cloudflarestorage.com", peers);
    peers.set(cdn.bucket, cdn);

    // 4 live thumbnails + SVG previews across all 4 prefixes on the single CDN bucket.
    cdn.seed("thumbs/srv-1/a1.webp", "thumb-a1");
    cdn.seed("previews/srv-1/svg1.webp", "svg-preview-1");
    cdn.seed("content/v2/thumbs/srv-1/a2.webp", "thumb-a2");
    cdn.seed("content/v2/previews/srv-1/svg2.webp", "svg-preview-2");
    // 2 old unreferenced (deleted/revoked) thumbnails.
    cdn.seed("thumbs/srv-1/deleted-msg.webp", "deleted-thumb");
    cdn.seed("content/v2/previews/srv-1/revoked.webp", "revoked-preview");
    // 1 recent unreferenced thumbnail (uploaded within 1h of snapshot -> MUST be skipped!).
    cdn.seed("thumbs/srv-1/in-flight-upload.webp", "fresh-thumb", { lastModified: RECENT_DATE });
    // Public assets — MUST NEVER be touched.
    cdn.seed("avatars/user-1/avatar.webp", "public-avatar");
    cdn.seed("server-icons/srv-1/icon.webp", "public-icon");
    cdn.seed("integration-logos/int-1/logo.webp", "public-logo");
    cdn.seed("content/v2/avatars/user-1/avatar2.webp", "public-avatar-2");

    // Live set includes 1 DB key not present in bucket (`missing-in-bucket.webp`) so we verify `liveKeysNotInBucket`.
    const liveKeys = buildLiveLegacyThumbnailKeySet([
      { thumbnailKey: "thumbs/srv-1/a1.webp", mimeType: "image/png" },
      { thumbnailKey: "thumbs/srv-1/svg1.webp", mimeType: "image/svg+xml" },
      { thumbnailKey: "content/v2/thumbs/srv-1/a2.webp", mimeType: "image/png" },
      { thumbnailKey: "content/v2/thumbs/srv-1/svg2.webp", mimeType: "image/svg+xml" },
    ]);
    // Note: buildLiveLegacyThumbnailKeySet also adds `thumbs/srv-1/svg1.webp` and `content/v2/thumbs/srv-1/svg2.webp`
    // (2 keys not seeded in `cdn`), so liveKeys.size = 6 and liveKeysNotInBucket = 2.

    // 1. Copy apply copies ONLY the 4 present live keys across BOTH legacy and content/v2 prefixes.
    const applyCopy = await runLegacyThumbnailMigration(cdn, priv, {
      mode: "copy",
      apply: true,
      confirmDeletePublic: false,
      concurrency: 4,
      liveKeys,
      snapshotTimeMs: SNAPSHOT_TIME_MS,
    });
    assert.equal(applyCopy.scanned, 7);
    assert.equal(applyCopy.liveScanned, 4);
    assert.equal(applyCopy.liveKeysNotInBucket, 2);
    assert.equal(applyCopy.unreferencedScanned, 3);
    assert.equal(applyCopy.copied, 4);
    assert.equal(applyCopy.skippedUnreferenced, 3);
    assert.equal(priv.objects.size, 4);

    // 2. Same byte length, DIFFERENT content/ETag -> verify catches etagMismatch, copy repairs it.
    priv.seed("thumbs/srv-1/a1.webp", "XXXXXXXX");
    const mismatchVerify = await runLegacyThumbnailMigration(cdn, priv, {
      mode: "verify",
      apply: false,
      confirmDeletePublic: false,
      concurrency: 4,
      liveKeys,
      snapshotTimeMs: SNAPSHOT_TIME_MS,
    });
    assert.equal(mismatchVerify.verified, 3);
    assert.equal(mismatchVerify.etagMismatch, 1);
    assert.equal(mismatchVerify.liveKeysNotInBucket, 2);

    const repairCopy = await runLegacyThumbnailMigration(cdn, priv, {
      mode: "copy",
      apply: true,
      confirmDeletePublic: false,
      concurrency: 4,
      liveKeys,
      snapshotTimeMs: SNAPSHOT_TIME_MS,
    });
    assert.equal(repairCopy.copied, 1);
    assert.equal(repairCopy.skippedExisting, 3);

    // Simulate a message deleted BETWEEN copy and delete-public: its key now sits in private bucket too!
    priv.seed("thumbs/srv-1/deleted-msg.webp", "deleted-thumb");

    // 3. Pre-delete safety gate: wrong/too-low --expect-unreferenced aborts BEFORE deleting a single object!
    await assert.rejects(
      () => runLegacyThumbnailMigration(cdn, priv, {
        mode: "delete-public",
        apply: true,
        confirmDeletePublic: true,
        expectUnreferenced: 1, // 2 eligible unreferenced objects exist -> MUST abort!
        concurrency: 4,
        liveKeys,
        snapshotTimeMs: SNAPSHOT_TIME_MS,
        purgeConfigured: true,
        purgePublicKeys: async (keys) => ({ ok: true, purgedCount: keys.length }),
      }),
      /exceeding --expect-unreferenced 1/,
    );
    assert.equal(cdn.deleted.length, 0, "zero objects may be deleted when --expect-unreferenced check fails");

    // 4. Corrupt one live key's ETag -> delete-public refuses that live key, deletes 3 verified live keys,
    //    deletes 2 old unreferenced keys (AND cleans the 1 stale private orphan!), and SKIPS the recent unreferenced upload!
    priv.seed("previews/srv-1/svg1.webp", "XXXXXXXXXXXXX");
    const purgedBatches: string[][] = [];
    const deleteRes = await runLegacyThumbnailMigration(cdn, priv, {
      mode: "delete-public",
      apply: true,
      confirmDeletePublic: true,
      expectUnreferenced: 2,
      concurrency: 4,
      liveKeys,
      snapshotTimeMs: SNAPSHOT_TIME_MS,
      purgeConfigured: true,
      purgePublicKeys: async (keys) => {
        purgedBatches.push([...keys]);
        return { ok: true, purgedCount: keys.length };
      },
    });
    assert.equal(deleteRes.deletedPublicLive, 3);
    assert.equal(deleteRes.deletedPublicUnreferenced, 2);
    assert.equal(deleteRes.deletedPrivateOrphans, 1);
    assert.equal(deleteRes.skippedRecentUnreferenced, 1);
    assert.equal(deleteRes.refusedDeleteUnverified, 1);
    assert.equal(deleteRes.etagMismatch, 1);
    assert.deepEqual(deleteRes.failedKeys, ["previews/srv-1/svg1.webp"]);
    assert.equal(deleteRes.purgedKeys, 5);
    assert.deepEqual(deleteRes.purgeFailedKeys, []);
    // Verify bucket states:
    assert.equal(cdn.objects.has("previews/srv-1/svg1.webp"), true, "unverified live key survived");
    assert.equal(cdn.objects.has("thumbs/srv-1/in-flight-upload.webp"), true, "recent upload within 1h margin survived");
    assert.equal(cdn.objects.has("thumbs/srv-1/deleted-msg.webp"), false, "old unreferenced public key deleted");
    assert.equal(priv.objects.has("thumbs/srv-1/deleted-msg.webp"), false, "stale private orphan also deleted");
    assert.equal(cdn.objects.has("content/v2/previews/srv-1/revoked.webp"), false, "old revoked preview deleted");
    assert.equal(cdn.objects.has("avatars/user-1/avatar.webp"), true, "public avatar untouched");
    assert.equal(cdn.objects.has("content/v2/avatars/user-1/avatar2.webp"), true, "v2 public avatar untouched");
  });

  test("purge batches run independently, treat skipped=true as failure, and support targeted --mode purge-keys rerun", async () => {
    const cdn = new FakeBucket("raft-cdn-public");
    const priv = new FakeBucket("raft-thumbs-private");
    for (let i = 0; i < 35; i += 1) {
      cdn.seed(`thumbs/srv-1/att-${String(i).padStart(2, "0")}.webp`, `body-${i}`);
    }

    let batchCall = 0;
    const deleteRes = await runLegacyThumbnailMigration(cdn, priv, {
      mode: "delete-public",
      apply: true,
      confirmDeletePublic: true,
      expectUnreferenced: 35,
      concurrency: 8,
      liveKeys: new Set(),
      snapshotTimeMs: SNAPSHOT_TIME_MS,
      purgeConfigured: true,
      purgePublicKeys: async (batch) => {
        batchCall += 1;
        if (batchCall === 1) return { ok: true, skipped: true, purgedCount: 0 };
        return { ok: true, purgedCount: batch.length };
      },
    });
    assert.equal(batchCall, 2);
    assert.equal(deleteRes.deletedPublicUnreferenced, 35);
    assert.equal(deleteRes.purgedKeys, 5);
    assert.equal(deleteRes.purgeFailedKeys.length, 30);

    const rerunSeen: string[] = [];
    const rerunRes = await runLegacyThumbnailMigration(null, null, {
      mode: "purge-keys",
      apply: true,
      confirmDeletePublic: false,
      concurrency: 1,
      purgeConfigured: true,
      keysToPurge: deleteRes.purgeFailedKeys,
      purgePublicKeys: async (batch) => {
        rerunSeen.push(...batch);
        return { ok: true, purgedCount: batch.length };
      },
    });
    assert.equal(rerunRes.purgedKeys, 30);
    assert.deepEqual(rerunRes.purgeFailedKeys, []);
    assert.deepEqual(rerunSeen.sort(), [...deleteRes.purgeFailedKeys].sort());
  });

  test("refuses same-bucket migration, missing --expect-unreferenced, unconfigured purge, and invalid CLI flags", async () => {
    const same = new FakeBucket("raft-cdn-public");
    await assert.rejects(
      () => runLegacyThumbnailMigration(same, same, {
        mode: "copy",
        apply: false,
        confirmDeletePublic: false,
        concurrency: 4,
        liveKeys: new Set(),
      }),
      /must differ/,
    );
    const priv = new FakeBucket("raft-thumbs-private");
    await assert.rejects(
      () => runLegacyThumbnailMigration(same, priv, {
        mode: "delete-public",
        apply: true,
        confirmDeletePublic: true,
        concurrency: 4,
        liveKeys: new Set(),
        purgeConfigured: true,
        purgePublicKeys: async (keys) => ({ ok: true, purgedCount: keys.length }),
      }),
      /--expect-unreferenced/,
    );
    assert.deepEqual(parseCliArgs(["--mode", "delete-public", "--expect-unreferenced", "42"]), {
      mode: "delete-public",
      apply: false,
      confirmDeletePublic: false,
      expectUnreferenced: 42,
      concurrency: 16,
      limit: undefined,
      keysFile: undefined,
      failedKeysOut: undefined,
    });
    assert.throws(() => parseCliArgs(["--mode", "delete-public", "--expect-unreferenced", "-1"]), /Invalid --expect-unreferenced/);
    assert.throws(() => parseCliArgs(["--mode", "purge-keys"]), /requires --keys-file/);
    assert.throws(() => parseCliArgs([]), /Missing required --mode/);
  });

  test("resolveLegacyThumbnailMigrationBucketConfigs keeps CDN and reused private-attachment credentials separate", () => {
    const resolved = resolveLegacyThumbnailMigrationBucketConfigs({
      S3_CDN_BUCKET: "raft-staging-content-v1",
      S3_CDN_ENDPOINT: "https://cdn.r2.cloudflarestorage.com",
      S3_CDN_ACCESS_KEY_ID: "cdn-ak",
      S3_CDN_SECRET_ACCESS_KEY: "cdn-sk",
      S3_DIRECT_UPLOAD_BUCKET: "raft-staging-attachments-v1",
      S3_DIRECT_UPLOAD_ENDPOINT: "https://priv.r2.cloudflarestorage.com",
      S3_DIRECT_UPLOAD_ACCESS_KEY_ID: "priv-ak",
      S3_DIRECT_UPLOAD_SECRET_ACCESS_KEY: "priv-sk",
      S3_PRIVATE_THUMBS_BUCKET: "raft-staging-attachments-v1",
    });
    assert.equal(resolved.source.bucket, "raft-staging-content-v1");
    assert.equal(resolved.source.accessKeyId, "cdn-ak");
    assert.equal(resolved.dest.bucket, "raft-staging-attachments-v1");
    assert.equal(resolved.dest.accessKeyId, "priv-ak");
    assert.equal(resolved.dest.endpoint, "https://priv.r2.cloudflarestorage.com");

    const sharedMainCreds = resolveLegacyThumbnailMigrationBucketConfigs({
      S3_CDN_BUCKET: "raft-staging-content-v1",
      S3_ATTACHMENTS_BUCKET: "raft-staging-attachments-v1",
      S3_ENDPOINT: "https://main.r2.cloudflarestorage.com",
      S3_ACCESS_KEY_ID: "main-ak",
      S3_SECRET_ACCESS_KEY: "main-sk",
      S3_PRIVATE_THUMBS_BUCKET: "raft-staging-attachments-v1",
    });
    assert.equal(sharedMainCreds.source.accessKeyId, "main-ak");
    assert.equal(sharedMainCreds.dest.accessKeyId, "main-ak");

    assert.throws(
      () => resolveLegacyThumbnailMigrationBucketConfigs({
        S3_CDN_BUCKET: "raft-staging-content-v1",
        S3_CDN_ENDPOINT: "https://cdn.r2.cloudflarestorage.com",
        S3_CDN_ACCESS_KEY_ID: "cdn-ak",
        S3_CDN_SECRET_ACCESS_KEY: "cdn-sk",
        S3_DIRECT_UPLOAD_BUCKET: "raft-staging-attachments-v1",
        S3_PRIVATE_THUMBS_BUCKET: "raft-staging-attachments-v1",
      }),
      /missing_private_bucket_credentials/,
    );
  });
});
