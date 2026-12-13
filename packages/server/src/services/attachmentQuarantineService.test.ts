import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { computeMediaCacheTag } from "@botiverse/raft-shared/src/mediaSignedUrl";
import {
  attachmentQuarantineDeletedWithoutCopyTotal,
  mediaCdnPurgeFailuresTotal,
  mediaCdnPurgeRetriesTotal,
} from "../metrics";
import {
  CF_PURGE_MAX_RETRY_AFTER_MS,
  MEDIA_CDN_SECOND_PURGE_DELAY_MS,
  isMediaCdnPurgeConfigured,
  parseRetryAfterMs,
  purgeMediaCdnCacheTags,
  purgeMediaCdnObjectTwoPass,
  purgeMediaCdnTagsTwoPass,
  resetPublicCdnPurgeForTests,
} from "./cloudflareCachePurge";
import {
  QUARANTINE_COPY_MAX_RETRY_ATTEMPTS,
  buildQuarantineObjectKey,
  isAttachmentUnheldQuarantineGcEnabled,
  quarantineDeleteAndPurgeArtifact,
  resolveMediaBucketTagForArtifact,
} from "./attachmentQuarantineService";
import {
  resetStorageForTests,
  resolveAttachmentQuarantineStorageConfig,
  resolvePrivateThumbsStorageConfig,
  type StorageBackend,
} from "./storageService";

const SERVER_ID = "11111111-1111-4111-8111-111111111111";
const ATT_ID = "22222222-2222-4222-8222-222222222222";
const ZONE_ID = "0123456789abcdef0123456789abcdef";
const PURGE_TOKEN = "cf-media-purge-token-valid";
const NOW = new Date("2026-12-06T07:00:00.000Z");

class MemoryStorage implements StorageBackend {
  readonly objects = new Map<string, Buffer>();
  readonly deleted: string[] = [];
  failPut = false;
  failDelete = false;

  seed(key: string, content: string) {
    this.objects.set(key, Buffer.from(content));
  }

  async put(key: string, data: Buffer): Promise<void> {
    if (this.failPut) throw new Error("quarantine_put_failed");
    this.objects.set(key, Buffer.from(data));
  }

  async get(key: string): Promise<Readable> {
    const data = this.objects.get(key);
    if (!data) {
      const err = new Error("NoSuchKey");
      err.name = "NoSuchKey";
      throw err;
    }
    return Readable.from([data]);
  }

  async delete(key: string): Promise<void> {
    if (this.failDelete) throw new Error("active_delete_failed");
    this.objects.delete(key);
    this.deleted.push(key);
  }
}

describe("attachmentQuarantineService & two-pass media CDN purge", () => {
  afterEach(() => {
    resetStorageForTests();
    resetPublicCdnPurgeForTests();
  });

  test("storage & purge config fail closed on incomplete env or overlapping bucket names", () => {
    assert.equal(resolveAttachmentQuarantineStorageConfig({}).kind, "disabled");
    assert.equal(
      resolveAttachmentQuarantineStorageConfig({
        S3_ATTACHMENT_QUARANTINE_BUCKET: "raft-quarantine",
      }).kind,
      "misconfigured",
    );
    assert.equal(
      resolveAttachmentQuarantineStorageConfig({
        S3_BUCKET: "raft-active",
        S3_ATTACHMENT_QUARANTINE_BUCKET: "raft-active",
        S3_ATTACHMENT_QUARANTINE_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
        S3_ATTACHMENT_QUARANTINE_ACCESS_KEY_ID: "ak",
        S3_ATTACHMENT_QUARANTINE_SECRET_ACCESS_KEY: "sk",
      }).kind,
      "misconfigured",
    );
    const validQuarantineEnv = {
      S3_BUCKET: "raft-active",
      S3_ATTACHMENT_QUARANTINE_BUCKET: "raft-quarantine-14d",
      S3_ATTACHMENT_QUARANTINE_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
      S3_ATTACHMENT_QUARANTINE_ACCESS_KEY_ID: "ak",
      S3_ATTACHMENT_QUARANTINE_SECRET_ACCESS_KEY: "sk",
    };
    const validMediaPurgeEnv = {
      CF_MEDIA_ZONE_ID: ZONE_ID,
      CF_MEDIA_PURGE_TOKEN: PURGE_TOKEN,
    };
    assert.equal(resolveAttachmentQuarantineStorageConfig(validQuarantineEnv).kind, "configured");
    assert.equal(isAttachmentUnheldQuarantineGcEnabled(validQuarantineEnv), false);
    assert.equal(
      isAttachmentUnheldQuarantineGcEnabled({ ...validQuarantineEnv, ATTACHMENT_UNHELD_QUARANTINE_GC_ENABLED: "1" }),
      false,
      "unheld quarantine GC requires CF_MEDIA_* purge configuration too",
    );
    assert.equal(
      isAttachmentUnheldQuarantineGcEnabled({
        ...validQuarantineEnv,
        ...validMediaPurgeEnv,
        ATTACHMENT_UNHELD_QUARANTINE_GC_ENABLED: "1",
      }),
      true,
    );
    assert.equal(
      isAttachmentUnheldQuarantineGcEnabled({
        ...validMediaPurgeEnv,
        ATTACHMENT_UNHELD_QUARANTINE_GC_ENABLED: "1",
      }),
      false,
    );

    assert.equal(
      resolveAttachmentQuarantineStorageConfig({
        S3_ATTACHMENTS_BUCKET: "raft-staging-attachments-v1",
        S3_ATTACHMENT_QUARANTINE_BUCKET: "raft-staging-attachments-v1",
        S3_ATTACHMENT_QUARANTINE_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
        S3_ATTACHMENT_QUARANTINE_ACCESS_KEY_ID: "ak",
        S3_ATTACHMENT_QUARANTINE_SECRET_ACCESS_KEY: "sk",
      }).kind,
      "misconfigured",
      "quarantine bucket must not overlap S3_ATTACHMENTS_BUCKET",
    );

    assert.equal(
      resolvePrivateThumbsStorageConfig({
        S3_CDN_BUCKET: "raft-cdn",
        S3_PRIVATE_THUMBS_BUCKET: "raft-cdn",
      }).kind,
      "misconfigured",
    );

    // Reusing the private attachments bucket must inherit private attachment credentials,
    // never S3_CDN_* (which may be scoped strictly to the public CDN bucket).
    const reusedDirect = resolvePrivateThumbsStorageConfig({
      S3_CDN_BUCKET: "raft-staging-content-v1",
      S3_CDN_ENDPOINT: "https://cdn.r2.cloudflarestorage.com",
      S3_CDN_ACCESS_KEY_ID: "cdn-only-ak",
      S3_CDN_SECRET_ACCESS_KEY: "cdn-only-sk",
      S3_DIRECT_UPLOAD_BUCKET: "raft-staging-attachments-v1",
      S3_DIRECT_UPLOAD_ENDPOINT: "https://direct.r2.cloudflarestorage.com",
      S3_DIRECT_UPLOAD_ACCESS_KEY_ID: "direct-ak",
      S3_DIRECT_UPLOAD_SECRET_ACCESS_KEY: "direct-sk",
      S3_ATTACHMENTS_BUCKET: "raft-staging-attachments-v1",
      S3_ENDPOINT: "https://legacy.r2.cloudflarestorage.com",
      S3_ACCESS_KEY_ID: "legacy-ak",
      S3_SECRET_ACCESS_KEY: "legacy-sk",
      S3_PRIVATE_THUMBS_BUCKET: "raft-staging-attachments-v1",
    });
    assert.equal(reusedDirect.kind, "configured");
    if (reusedDirect.kind === "configured") {
      assert.equal(reusedDirect.accessKeyId, "direct-ak");
      assert.equal(reusedDirect.secretAccessKey, "direct-sk");
      assert.equal(reusedDirect.endpoint, "https://direct.r2.cloudflarestorage.com");
    }

    const reusedLegacyAttachments = resolvePrivateThumbsStorageConfig({
      S3_CDN_BUCKET: "raft-staging-content-v1",
      S3_CDN_ENDPOINT: "https://cdn.r2.cloudflarestorage.com",
      S3_CDN_ACCESS_KEY_ID: "cdn-only-ak",
      S3_CDN_SECRET_ACCESS_KEY: "cdn-only-sk",
      S3_ATTACHMENTS_BUCKET: "raft-staging-attachments-v1",
      S3_ENDPOINT: "https://legacy.r2.cloudflarestorage.com",
      S3_ACCESS_KEY_ID: "legacy-ak",
      S3_SECRET_ACCESS_KEY: "legacy-sk",
      S3_PRIVATE_THUMBS_BUCKET: "raft-staging-attachments-v1",
    });
    assert.equal(reusedLegacyAttachments.kind, "configured");
    if (reusedLegacyAttachments.kind === "configured") {
      assert.equal(reusedLegacyAttachments.accessKeyId, "legacy-ak");
      assert.equal(reusedLegacyAttachments.endpoint, "https://legacy.r2.cloudflarestorage.com");
    }

    assert.deepEqual(
      resolvePrivateThumbsStorageConfig({
        S3_CDN_BUCKET: "raft-staging-content-v1",
        S3_CDN_ENDPOINT: "https://cdn.r2.cloudflarestorage.com",
        S3_CDN_ACCESS_KEY_ID: "cdn-only-ak",
        S3_CDN_SECRET_ACCESS_KEY: "cdn-only-sk",
        S3_DIRECT_UPLOAD_BUCKET: "raft-staging-attachments-v1",
        S3_PRIVATE_THUMBS_BUCKET: "raft-staging-attachments-v1",
      }),
      { kind: "misconfigured", reason: "missing_private_bucket_credentials" },
      "must fail closed instead of falling back to S3_CDN_* when reusing a private bucket",
    );

    assert.deepEqual(
      resolvePrivateThumbsStorageConfig({
        S3_CDN_BUCKET: "raft-staging-content-v1",
        S3_CDN_ENDPOINT: "https://cdn.r2.cloudflarestorage.com",
        S3_CDN_ACCESS_KEY_ID: "cdn-only-ak",
        S3_CDN_SECRET_ACCESS_KEY: "cdn-only-sk",
        S3_ATTACHMENTS_BUCKET: "raft-staging-attachments-v1",
        S3_ENDPOINT: "https://legacy.r2.cloudflarestorage.com",
        S3_ACCESS_KEY_ID: "legacy-ak",
        S3_SECRET_ACCESS_KEY: "legacy-sk",
        S3_PRIVATE_THUMBS_BUCKET: "raft-dedicated-private-thumbs",
      }),
      { kind: "misconfigured", reason: "missing_private_bucket_credentials" },
      "independent private thumbs bucket without explicit S3_PRIVATE_THUMBS_* credentials must fail closed and never fall back to S3_CDN_*",
    );

    const explicitOverride = resolvePrivateThumbsStorageConfig({
      S3_DIRECT_UPLOAD_BUCKET: "raft-staging-attachments-v1",
      S3_DIRECT_UPLOAD_ENDPOINT: "https://direct.r2.cloudflarestorage.com",
      S3_DIRECT_UPLOAD_ACCESS_KEY_ID: "direct-ak",
      S3_DIRECT_UPLOAD_SECRET_ACCESS_KEY: "direct-sk",
      S3_PRIVATE_THUMBS_BUCKET: "raft-staging-attachments-v1",
      S3_PRIVATE_THUMBS_ENDPOINT: "https://own.r2.cloudflarestorage.com",
      S3_PRIVATE_THUMBS_ACCESS_KEY_ID: "own-ak",
      S3_PRIVATE_THUMBS_SECRET_ACCESS_KEY: "own-sk",
    });
    assert.equal(explicitOverride.kind, "configured");
    if (explicitOverride.kind === "configured") {
      assert.equal(explicitOverride.accessKeyId, "own-ak");
    }
    assert.equal(isMediaCdnPurgeConfigured({}), false);
    assert.equal(isMediaCdnPurgeConfigured({ CF_MEDIA_ZONE_ID: ZONE_ID }), false);
    assert.equal(isMediaCdnPurgeConfigured({ CF_MEDIA_ZONE_ID: ZONE_ID, CF_MEDIA_PURGE_TOKEN: PURGE_TOKEN }), true);
  });

  test("quarantines, deletes active bucket, and executes two-pass Cache-Tag purge (#1 + #2 +30s) for originals, private thumbs/previews, and migrated legacy thumbs", async () => {
    const active = new MemoryStorage();
    const cdn = new MemoryStorage();
    const privateThumbs = new MemoryStorage();
    const quarantine = new MemoryStorage();

    const env = { CF_MEDIA_ZONE_ID: ZONE_ID, CF_MEDIA_PURGE_TOKEN: PURGE_TOKEN };
    const purgedTags: string[][] = [];
    const scheduled: Array<{ fn: () => void; delayMs: number }> = [];
    const fakeFetch = async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { tags?: string[] };
      purgedTags.push(body.tags ?? []);
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    // 1. Original v2 attachment + private v2 thumbnail + private v2 SVG preview (all tag `d`).
    const directKeys = [
      `attachments/v2/${SERVER_ID}/server/${ATT_ID}/file.pdf`,
      `attachments/v2/thumbs/${SERVER_ID}/${ATT_ID}.webp`,
      `attachments/v2/previews/${SERVER_ID}/${ATT_ID}.webp`,
    ];
    for (const key of directKeys) {
      active.seed(key, `bytes:${key}`);
      const res = await quarantineDeleteAndPurgeArtifact({
        backend: "attachment",
        storageKey: key,
        activeBackend: active,
        quarantineStorage: quarantine,
        privateThumbsStorage: privateThumbs,
        now: NOW,
        env,
        purgeFetchImpl: fakeFetch,
        scheduleSecondPass: (fn, delayMs) => scheduled.push({ fn, delayMs }),
      });
      assert.equal(res.quarantineOutcome, "copied");
      assert.equal(res.secondPassScheduled, true);
      assert.equal(res.mediaPurgeTag, await computeMediaCacheTag("d", key));
      assert.equal(active.objects.has(key), false);
      assert.equal(
        quarantine.objects.get(buildQuarantineObjectKey("d", key, NOW))?.toString(),
        `bytes:${key}`,
      );
    }

    // 2. Legacy original attachment (tag `l`).
    const legacyKey = `${SERVER_ID}/${ATT_ID}.png`;
    active.seed(legacyKey, "legacy-png-bytes");
    const legacyRes = await quarantineDeleteAndPurgeArtifact({
      backend: "attachment",
      storageKey: legacyKey,
      activeBackend: active,
      quarantineStorage: quarantine,
      now: NOW,
      env,
      purgeFetchImpl: fakeFetch,
      scheduleSecondPass: (fn, delayMs) => scheduled.push({ fn, delayMs }),
    });
    assert.equal(legacyRes.quarantineOutcome, "copied");
    assert.equal(legacyRes.mediaPurgeTag, await computeMediaCacheTag("l", legacyKey));
    assert.equal(active.objects.has(legacyKey), false);
    assert.equal(quarantine.objects.has(`quarantine/2026-12-06/l/${legacyKey}`), true);

    // 3. Migrated legacy thumbnail (`backend: "cdn"`, tag `t`) whose public copy is ALREADY gone
    //    and whose bytes now live in `S3_PRIVATE_THUMBS_BUCKET` (Warden review condition).
    const migratedThumbKey = `thumbs/${SERVER_ID}/${ATT_ID}.webp`;
    privateThumbs.seed(migratedThumbKey, "migrated-thumb-bytes");
    const migratedRes = await quarantineDeleteAndPurgeArtifact({
      backend: "cdn",
      storageKey: migratedThumbKey,
      activeBackend: cdn,
      quarantineStorage: quarantine,
      privateThumbsStorage: privateThumbs,
      now: NOW,
      env,
      purgeFetchImpl: fakeFetch,
      scheduleSecondPass: (fn, delayMs) => scheduled.push({ fn, delayMs }),
    });
    assert.equal(migratedRes.quarantineOutcome, "copied");
    assert.equal(migratedRes.privateThumbDeleted, true);
    assert.equal(migratedRes.mediaPurgeTag, await computeMediaCacheTag("t", migratedThumbKey));
    assert.equal(privateThumbs.objects.has(migratedThumbKey), false);
    assert.equal(
      quarantine.objects.get(`quarantine/2026-12-06/t/${migratedThumbKey}`)?.toString(),
      "migrated-thumb-bytes",
    );

    // Verify Pass #1 fired for all 5 objects and Pass #2 is scheduled at +30s for all 5.
    assert.equal(purgedTags.length, 5);
    assert.equal(scheduled.length, 5);
    assert.ok(scheduled.every((s) => s.delayMs === MEDIA_CDN_SECOND_PURGE_DELAY_MS));
    // Trigger Pass #2 callbacks and confirm second purge pass fires.
    for (const s of scheduled) s.fn();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(purgedTags.length, 10);
  });

  test("copy failure retries for initial GC attempts before failing secure + counting deleted_without_copy, and enforces buffer cap", async () => {
    const active = new MemoryStorage();
    const quarantine = new MemoryStorage();
    quarantine.failPut = true;

    const key = `attachments/v2/${SERVER_ID}/server/${ATT_ID}/secret.pdf`;
    active.seed(key, "top-secret");

    const env = { CF_MEDIA_ZONE_ID: ZONE_ID, CF_MEDIA_PURGE_TOKEN: PURGE_TOKEN };
    let purgeCalls = 0;
    const scheduled: Array<() => void> = [];
    const okPurgeFetch = async () => {
      purgeCalls += 1;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    // Attempts 1..QUARANTINE_COPY_MAX_RETRY_ATTEMPTS MUST throw and keep active object intact so transient quarantine outages do not lose the 14-day copy.
    for (let attempt = 1; attempt <= QUARANTINE_COPY_MAX_RETRY_ATTEMPTS; attempt += 1) {
      await assert.rejects(
        () => quarantineDeleteAndPurgeArtifact({
          backend: "attachment",
          storageKey: key,
          activeBackend: active,
          quarantineStorage: quarantine,
          deleteAttempts: attempt,
          now: NOW,
          env,
          purgeFetchImpl: okPurgeFetch,
          scheduleSecondPass: (fn) => scheduled.push(fn),
        }),
        /quarantine_put_failed/,
      );
      assert.equal(active.objects.has(key), true, `attempt ${attempt} must keep active object for retry`);
    }
    assert.equal(purgeCalls, 0);

    // Once retries are exhausted, fail secure: delete active object, run two-pass purge, and increment counter.
    const beforeExhausted = (await attachmentQuarantineDeletedWithoutCopyTotal.get()).values
      .find((v) => v.labels.reason === "copy_failed_retries_exhausted")?.value ?? 0;
    const res = await quarantineDeleteAndPurgeArtifact({
      backend: "attachment",
      storageKey: key,
      activeBackend: active,
      quarantineStorage: quarantine,
      deleteAttempts: QUARANTINE_COPY_MAX_RETRY_ATTEMPTS + 1,
      now: NOW,
      env,
      purgeFetchImpl: okPurgeFetch,
      scheduleSecondPass: (fn) => scheduled.push(fn),
    });
    assert.equal(res.quarantineOutcome, "copy_failed_proceeded");
    assert.equal(active.objects.has(key), false, "active object MUST be deleted once quarantine copy retries are exhausted");
    assert.equal(purgeCalls, 1, "Pass #1 edge purge MUST run when failing over without copy");
    assert.equal(scheduled.length, 1, "Pass #2 edge purge MUST be scheduled");
    const afterExhausted = (await attachmentQuarantineDeletedWithoutCopyTotal.get()).values
      .find((v) => v.labels.reason === "copy_failed_retries_exhausted")?.value ?? 0;
    assert.equal(afterExhausted, beforeExhausted + 1);

    // Buffer-cap miss when putStream/head is unavailable proceeds fail-secure immediately and increments buffer_cap_exceeded counter.
    const capActive = new MemoryStorage();
    const capQuarantine = new MemoryStorage();
    const bigKey = `attachments/v2/${SERVER_ID}/server/${ATT_ID}/big.bin`;
    capActive.seed(bigKey, "0123456789abcdef"); // 16 bytes > 8-byte test cap
    const beforeCap = (await attachmentQuarantineDeletedWithoutCopyTotal.get()).values
      .find((v) => v.labels.reason === "buffer_cap_exceeded")?.value ?? 0;
    const capRes = await quarantineDeleteAndPurgeArtifact({
      backend: "attachment",
      storageKey: bigKey,
      activeBackend: capActive,
      quarantineStorage: capQuarantine,
      deleteAttempts: 1,
      maxBufferBytes: 8,
      now: NOW,
      env,
      purgeFetchImpl: okPurgeFetch,
      scheduleSecondPass: (fn) => scheduled.push(fn),
    });
    assert.equal(capRes.quarantineOutcome, "copy_failed_proceeded");
    assert.equal(capActive.objects.has(bigKey), false);
    assert.equal(capQuarantine.objects.size, 0);
    const afterCap = (await attachmentQuarantineDeletedWithoutCopyTotal.get()).values
      .find((v) => v.labels.reason === "buffer_cap_exceeded")?.value ?? 0;
    assert.equal(afterCap, beforeCap + 1);

    // Streaming path: when head().sizeBytes and quarantine.putStream exist, streams directly without buffering.
    let putStreamCalls = 0;
    let putCalls = 0;
    const streamKey = `attachments/v2/${SERVER_ID}/server/${ATT_ID}/stream.bin`;
    const streamBytes = Buffer.from("streamed-body");
    const streamActive: StorageBackend = {
      async put() {},
      async get() { return Readable.from([streamBytes]); },
      async delete() {},
      async head() { return { sizeBytes: streamBytes.byteLength, contentType: "application/octet-stream", etag: "\"e\"" }; },
    };
    const streamQuarantine: StorageBackend = {
      async put() { putCalls += 1; },
      async putStream(_k, s, _ct, len) {
        putStreamCalls += 1;
        assert.equal(len, streamBytes.byteLength);
        for await (const _chunk of s) { /* drain */ }
      },
      async get() { return Readable.from([]); },
      async delete() {},
    };
    const streamRes = await quarantineDeleteAndPurgeArtifact({
      backend: "attachment",
      storageKey: streamKey,
      activeBackend: streamActive,
      quarantineStorage: streamQuarantine,
      maxBufferBytes: 2, // smaller than streamBytes — proves putStream bypassed buffer fallback
      now: NOW,
      env,
      purgeFetchImpl: okPurgeFetch,
      scheduleSecondPass: () => {},
    });
    assert.equal(streamRes.quarantineOutcome, "copied");
    assert.equal(putStreamCalls, 1);
    assert.equal(putCalls, 0);

    // Active-bucket delete failure MUST throw so GC job retries (never marks deleted while live).
    const activeFail = new MemoryStorage();
    activeFail.seed(key, "still-live");
    activeFail.failDelete = true;
    await assert.rejects(
      () => quarantineDeleteAndPurgeArtifact({
        backend: "attachment",
        storageKey: key,
        activeBackend: activeFail,
        quarantineStorage: null,
        now: NOW,
        env,
      }),
      /active_delete_failed/,
    );
  });

  test("mediaCdnPurgeFailuresTotal counts both first-pass and second-pass Cloudflare purge failures", async () => {
    const env = { CF_MEDIA_ZONE_ID: ZONE_ID, CF_MEDIA_PURGE_TOKEN: PURGE_TOKEN };
    const beforeFirst = (await mediaCdnPurgeFailuresTotal.get()).values
      .find((v) => v.labels.pass === "first" && v.labels.reason === "http_error")?.value ?? 0;
    const beforeSecond = (await mediaCdnPurgeFailuresTotal.get()).values
      .find((v) => v.labels.pass === "second" && v.labels.reason === "api_error")?.value ?? 0;

    let call = 0;
    const scheduled: Array<() => void> = [];
    const res = await purgeMediaCdnObjectTwoPass({
      bucketTag: "d",
      storageKey: `attachments/v2/${SERVER_ID}/server/${ATT_ID}/f.png`,
      env,
      fetchImpl: async () => {
        call += 1;
        if (call === 1) return new Response("err", { status: 502 });
        return new Response(JSON.stringify({ success: false }), { status: 200 });
      },
      scheduleSecondPass: (fn) => scheduled.push(fn),
    });
    assert.equal(res.firstPass.ok, false);
    assert.equal(scheduled.length, 1);
    scheduled[0]!();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const afterFirst = (await mediaCdnPurgeFailuresTotal.get()).values
      .find((v) => v.labels.pass === "first" && v.labels.reason === "http_error")?.value ?? 0;
    const afterSecond = (await mediaCdnPurgeFailuresTotal.get()).values
      .find((v) => v.labels.pass === "second" && v.labels.reason === "api_error")?.value ?? 0;
    assert.equal(afterFirst, beforeFirst + 1);
    assert.equal(afterSecond, beforeSecond + 1);
  });

  test("resolveMediaBucketTagForArtifact and purgeMediaCdnCacheTags/TwoPass handle tags cleanly", async () => {
    assert.equal(resolveMediaBucketTagForArtifact("attachment", `attachments/v2/${SERVER_ID}/x`), "d");
    assert.equal(resolveMediaBucketTagForArtifact("attachment", `${SERVER_ID}/${ATT_ID}.jpg`), "l");
    assert.equal(resolveMediaBucketTagForArtifact("cdn", `content/v2/previews/${SERVER_ID}/${ATT_ID}.webp`), "t");
    assert.equal(resolveMediaBucketTagForArtifact("cdn", `avatars/${SERVER_ID}/a.webp`), null);

    const disabled = await purgeMediaCdnCacheTags(["m_abc"], { env: {} });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.skipped, true);

    const twoPassDisabled = await purgeMediaCdnObjectTwoPass({
      bucketTag: "d",
      storageKey: `attachments/v2/${SERVER_ID}/x`,
      env: {},
    });
    assert.equal(twoPassDisabled.secondPassScheduled, false);
  });

  test("purgeMediaCdnTagsTwoPass batches up to 30 tags/request across both passes and retries 429 with Retry-After before counting failures", async () => {
    const fixedNow = Date.parse("2026-12-06T08:30:00.000Z");
    assert.equal(parseRetryAfterMs("12", fixedNow), 12_000);
    assert.equal(parseRetryAfterMs("180", fixedNow), CF_PURGE_MAX_RETRY_AFTER_MS);
    assert.equal(parseRetryAfterMs("Sun, 06 Dec 2026 08:30:15 GMT", fixedNow), 15_000);
    assert.equal(parseRetryAfterMs("Sun, 06 Dec 2026 08:29:00 GMT", fixedNow), 0);
    assert.equal(parseRetryAfterMs("not-a-date", fixedNow), null);
    assert.equal(parseRetryAfterMs(null, fixedNow), null);

    const env = { CF_MEDIA_ZONE_ID: ZONE_ID, CF_MEDIA_PURGE_TOKEN: PURGE_TOKEN };

    // 1. Cross-object batching: 65 unique tags (+ duplicates) -> 3 requests (30 + 30 + 5) in Pass #1
    //    and 1 single +30s timer firing 3 requests (30 + 30 + 5) in Pass #2.
    const tags65 = [
      ...Array.from({ length: 65 }, (_, i) => `m_tag_${i}`),
      "m_tag_0",
      "m_tag_1",
    ];
    const batchSizes: number[] = [];
    const scheduled: Array<{ fn: () => void; delayMs: number }> = [];
    const batchedRes = await purgeMediaCdnTagsTwoPass({
      tags: tags65,
      env,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { tags?: string[] };
        batchSizes.push(body.tags?.length ?? 0);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      },
      scheduleSecondPass: (fn, delayMs) => scheduled.push({ fn, delayMs }),
    });
    assert.equal(batchedRes.firstPass.ok, true);
    assert.equal(batchedRes.firstPass.purgedCount, 65);
    assert.equal(batchedRes.firstPass.batchCount, 3);
    assert.deepEqual(batchSizes, [30, 30, 5]);
    assert.equal(scheduled.length, 1, "Pass #2 schedules ONE batched timer, not 65");
    assert.equal(scheduled[0]!.delayMs, MEDIA_CDN_SECOND_PURGE_DELAY_MS);
    scheduled[0]!.fn();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(batchSizes, [30, 30, 5, 30, 30, 5]);

    // 2. 429 recovery: Retry-After delta-seconds + HTTP-date -> succeeds on 3rd attempt -> ZERO failure metric increments,
    //    while slock_media_cdn_purge_retries_total{pass,reason="rate_limited"} counts every retry!
    const beforeRecoveredFirst = (await mediaCdnPurgeFailuresTotal.get()).values
      .find((v) => v.labels.pass === "first" && v.labels.reason === "rate_limited")?.value ?? 0;
    const beforeRecoveredSecond = (await mediaCdnPurgeFailuresTotal.get()).values
      .find((v) => v.labels.pass === "second" && v.labels.reason === "rate_limited")?.value ?? 0;
    const beforeRetriesFirst = (await mediaCdnPurgeRetriesTotal.get()).values
      .find((v) => v.labels.pass === "first" && v.labels.reason === "rate_limited")?.value ?? 0;
    const beforeRetriesSecond = (await mediaCdnPurgeRetriesTotal.get()).values
      .find((v) => v.labels.pass === "second" && v.labels.reason === "rate_limited")?.value ?? 0;
    const sleeps: number[] = [];
    let attempt = 0;
    const pass2Callbacks: Array<() => void> = [];
    const recovered = await purgeMediaCdnTagsTwoPass({
      tags: ["m_r1", "m_r2"],
      env,
      nowMs: () => fixedNow,
      sleepImpl: async (ms) => { sleeps.push(ms); },
      scheduleSecondPass: (fn) => pass2Callbacks.push(fn),
      fetchImpl: async () => {
        attempt += 1;
        if (attempt === 1) return new Response("slow down", { status: 429, headers: { "Retry-After": "7" } });
        if (attempt === 2) {
          return new Response("slow down", {
            status: 429,
            headers: { "Retry-After": "Sun, 06 Dec 2026 08:30:03 GMT" },
          });
        }
        if (attempt === 4) {
          // Pass #2 hits one 429 and recovers on retry too.
          return new Response("slow down", { status: 429, headers: { "Retry-After": "5" } });
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      },
    });
    assert.equal(recovered.firstPass.ok, true);
    assert.deepEqual(sleeps, [7_000, 3_000]);
    pass2Callbacks[0]!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(sleeps, [7_000, 3_000, 5_000]);
    const afterRecoveredFirst = (await mediaCdnPurgeFailuresTotal.get()).values
      .find((v) => v.labels.pass === "first" && v.labels.reason === "rate_limited")?.value ?? 0;
    const afterRecoveredSecond = (await mediaCdnPurgeFailuresTotal.get()).values
      .find((v) => v.labels.pass === "second" && v.labels.reason === "rate_limited")?.value ?? 0;
    assert.equal(afterRecoveredFirst, beforeRecoveredFirst, "recovered 429 MUST NOT increment first-pass failure counter");
    assert.equal(afterRecoveredSecond, beforeRecoveredSecond, "recovered 429 MUST NOT increment second-pass failure counter");
    const afterRetriesFirst = (await mediaCdnPurgeRetriesTotal.get()).values
      .find((v) => v.labels.pass === "first" && v.labels.reason === "rate_limited")?.value ?? 0;
    const afterRetriesSecond = (await mediaCdnPurgeRetriesTotal.get()).values
      .find((v) => v.labels.pass === "second" && v.labels.reason === "rate_limited")?.value ?? 0;
    assert.equal(afterRetriesFirst, beforeRetriesFirst + 2, "first pass retried twice on 429");
    assert.equal(afterRetriesSecond, beforeRetriesSecond + 1, "second pass retried once on 429");

    // 3. Exhausted 429 retries on batch 1 (35 tags -> batch 1 fails after 4 attempts, batch 2 STILL succeeds!)
    //    Increments failure counter ONCE (not 4 times) and uses exponential backoff without Retry-After header.
    const expSleeps: number[] = [];
    let exhaustedCall = 0;
    const exhaustedPass2: Array<() => void> = [];
    const tags35 = Array.from({ length: 35 }, (_, i) => `m_ex_${i}`);
    const exhausted = await purgeMediaCdnTagsTwoPass({
      tags: tags35,
      env,
      baseRetryDelayMs: 1_000,
      maxRateLimitRetries: 3,
      sleepImpl: async (ms) => { expSleeps.push(ms); },
      scheduleSecondPass: (fn) => exhaustedPass2.push(fn),
      fetchImpl: async (_url, init) => {
        exhaustedCall += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { tags?: string[] };
        if ((body.tags?.length ?? 0) === 30) {
          return new Response("rate limited", { status: 429 });
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      },
    });
    assert.equal(exhausted.firstPass.ok, false);
    assert.equal(exhausted.firstPass.purgedCount, 5, "batch 2 MUST still run when batch 1 exhausts retries");
    assert.equal(exhausted.firstPass.failedBatches.length, 1);
    assert.equal(exhausted.firstPass.reason, "rate_limited");
    assert.equal(exhaustedCall, 5, "4 attempts for batch 1 + 1 attempt for batch 2");
    assert.deepEqual(expSleeps, [1_000, 2_000, 4_000]);
    const afterExhaustedFirst = (await mediaCdnPurgeFailuresTotal.get()).values
      .find((v) => v.labels.pass === "first" && v.labels.reason === "rate_limited")?.value ?? 0;
    assert.equal(afterExhaustedFirst, beforeRecoveredFirst + 1, "exhausted 429 increments failure counter ONCE per failed batch");

    // Pass #2 also exhausts 429 on batch 1 -> increments second-pass rate_limited ONCE.
    exhaustedPass2[0]!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const afterExhaustedSecond = (await mediaCdnPurgeFailuresTotal.get()).values
      .find((v) => v.labels.pass === "second" && v.labels.reason === "rate_limited")?.value ?? 0;
    assert.equal(afterExhaustedSecond, beforeRecoveredSecond + 1);
  });
});
