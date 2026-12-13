import type { Readable } from "node:stream";
import {
  buildCanonicalMediaObjectPath,
  computeMediaCacheTag,
  type MediaBucketTag,
} from "@botiverse/raft-shared/src/mediaSignedUrl";
import { attachmentQuarantineDeletedWithoutCopyTotal } from "../metrics";
import {
  isMediaCdnPurgeConfigured,
  purgeMediaCdnObjectTwoPass,
  purgePublicCdnAssetKeyBestEffort,
  type TwoPassMediaPurgeScheduler,
} from "./cloudflareCachePurge";
import {
  getAttachmentQuarantineStorage,
  getPrivateThumbsStorage,
  isAttachmentQuarantineConfigured,
  isStorageNotFoundError,
  type StorageBackend,
} from "./storageService";

const LEGACY_THUMB_PREFIXES = [
  "thumbs/",
  "previews/",
  "content/v2/thumbs/",
  "content/v2/previews/",
] as const;

export function isLegacyMigratedThumbKey(storageKey: string): boolean {
  return LEGACY_THUMB_PREFIXES.some((prefix) => storageKey.startsWith(prefix))
    && buildCanonicalMediaObjectPath("t", storageKey) !== null;
}

/**
 * Resolve the `raft-media` bucket tag for an attachment storage artifact:
 * - `backend === "attachment"` + `attachments/v2/...` (originals AND `attachments/v2/thumbs|previews`) -> `"d"`
 * - `backend === "attachment"` + legacy UUID shape -> `"l"`
 * - `backend === "cdn"` + legacy `thumbs/` / `previews/` / `content/v2/thumbs|previews/` -> `"t"`
 */
export function resolveMediaBucketTagForArtifact(
  backend: "attachment" | "cdn",
  storageKey: string,
): MediaBucketTag | null {
  if (backend === "attachment") {
    if (buildCanonicalMediaObjectPath("d", storageKey) !== null) return "d";
    if (buildCanonicalMediaObjectPath("l", storageKey) !== null) return "l";
    return null;
  }
  if (isLegacyMigratedThumbKey(storageKey)) return "t";
  return null;
}

/**
 * Deterministic quarantine object key under the dedicated 14-day R2 Quarantine bucket:
 * `quarantine/<YYYY-MM-DD>/<bucketTag>/<storageKey>`.
 */
export function buildQuarantineObjectKey(
  bucketTag: MediaBucketTag | "other",
  storageKey: string,
  now: Date = new Date(),
): string {
  const day = now.toISOString().slice(0, 10);
  const cleanKey = storageKey.replace(/^\/+/, "");
  return `quarantine/${day}/${bucketTag}/${cleanKey}`;
}

/**
 * Number of GC delete attempts that will retry a transient quarantine-copy
 * failure before failing over to active-bucket deletion without a copy.
 * Kept well below `ATTACHMENT_GC_MAX_ATTEMPTS` (10) so a sustained quarantine
 * outage retries briefly to preserve the 14-day recovery copy without ever
 * dead-lettering deleted content live in the active bucket.
 */
export const QUARANTINE_COPY_MAX_RETRY_ATTEMPTS = 3;

/**
 * Maximum bytes buffered in memory when copying into Quarantine without
 * `putStream` or `head` content length. Objects larger than this cap proceed
 * fail-secure without buffering unbounded bytes in the server process.
 */
export const QUARANTINE_BUFFER_FALLBACK_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Fail-closed switch for immediate GC enqueue when the last hold on an
 * attachment object is released (message deletion / attachment revocation).
 * Requires `ATTACHMENT_UNHELD_QUARANTINE_GC_ENABLED=1`, complete
 * `S3_ATTACHMENT_QUARANTINE_*` configuration, AND complete `CF_MEDIA_*`
 * media CDN purge configuration.
 */
export function isAttachmentUnheldQuarantineGcEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ATTACHMENT_UNHELD_QUARANTINE_GC_ENABLED === "1"
    && isAttachmentQuarantineConfigured(env)
    && isMediaCdnPurgeConfigured(env);
}

class QuarantineBufferCapExceededError extends Error {
  constructor(limitBytes: number) {
    super(`Quarantine fallback buffer limit (${limitBytes} bytes) exceeded`);
    this.name = "QuarantineBufferCapExceededError";
  }
}

async function readStreamToBuffer(stream: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      stream.destroy();
      throw new QuarantineBufferCapExceededError(maxBytes);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

export type QuarantineCopyOutcome =
  | "disabled"
  | "copied"
  | "source_missing"
  | "copy_failed_proceeded";

async function copyToQuarantineBestEffort(params: {
  sourceBackend: StorageBackend;
  quarantineStorage: StorageBackend;
  storageKey: string;
  quarantineKey: string;
  deleteAttempts: number;
  maxBufferBytes: number;
}): Promise<QuarantineCopyOutcome> {
  try {
    const stream = await params.sourceBackend.get(params.storageKey);
    if (params.quarantineStorage.putStream) {
      let contentLength: number | undefined;
      if (params.sourceBackend.head) {
        const meta = await params.sourceBackend.head(params.storageKey).catch(() => null);
        if (meta && typeof meta.sizeBytes === "number" && meta.sizeBytes >= 0) contentLength = meta.sizeBytes;
      }
      if (contentLength !== undefined) {
        await params.quarantineStorage.putStream(
          params.quarantineKey,
          stream,
          "application/octet-stream",
          contentLength,
        );
        return "copied";
      }
    }
    const bytes = await readStreamToBuffer(stream, params.maxBufferBytes);
    await params.quarantineStorage.put(params.quarantineKey, bytes, "application/octet-stream", {
      cacheControl: "private, no-store",
    });
    return "copied";
  } catch (error) {
    if (isStorageNotFoundError(error)) {
      return "source_missing";
    }
    if (error instanceof QuarantineBufferCapExceededError) {
      // Deterministic cap miss: retrying will not shrink the object or add putStream.
      attachmentQuarantineDeletedWithoutCopyTotal.inc({ reason: "buffer_cap_exceeded" });
      console.error("[AttachmentQuarantine] Quarantine fallback buffer cap exceeded; proceeding with fail-secure delete and purge", {
        errorName: error.name,
      });
      return "copy_failed_proceeded";
    }
    if (params.deleteAttempts <= QUARANTINE_COPY_MAX_RETRY_ATTEMPTS) {
      // Transient quarantine failure: throw for the first few GC attempts so a
      // brief outage does not destroy the 14-day recovery copy. The message is
      // already revoked in Raft, so exposure stays within the existing signed-URL TTL.
      throw error;
    }
    // Retries exhausted -> fail secure (Design v6 §4.2): NEVER block deletion
    // or edge purge indefinitely. Log error class only (no keys/URLs/secrets).
    attachmentQuarantineDeletedWithoutCopyTotal.inc({ reason: "copy_failed_retries_exhausted" });
    console.error("[AttachmentQuarantine] Quarantine copy retries exhausted; proceeding with fail-secure delete and purge", {
      errorName: error instanceof Error ? error.name : "unknown",
      deleteAttempts: params.deleteAttempts,
    });
    return "copy_failed_proceeded";
  }
}

export interface QuarantineDeleteAndPurgeResult {
  readonly quarantineOutcome: QuarantineCopyOutcome;
  readonly privateThumbDeleted: boolean;
  readonly mediaPurgeTag: string | null;
  readonly secondPassScheduled: boolean;
}

/**
 * Execute the Phase 2b fail-secure deletion sequence for a single claimed
 * attachment storage artifact:
 * 1. Copy bytes to the dedicated 14-day Quarantine bucket (when configured).
 *    On copy failure, log and proceed fail-secure — never leave deleted content live.
 * 2. Delete from the active bucket (`storage` or `cdnStorage`). For legacy
 *    migrated thumbnails/previews (`backend === "cdn"`), also quarantine & delete
 *    their copy in `S3_PRIVATE_THUMBS_BUCKET` when configured (Warden review).
 *    If active-bucket delete fails (non-404), throw so the GC job retries.
 * 3. Run two-pass Cloudflare Cache-Tag purge (`#1` immediate + `#2 +30s`) on
 *    `raft-media`, plus best-effort legacy public CDN purge for `cdn` artifacts.
 */
export async function quarantineDeleteAndPurgeArtifact(params: {
  backend: "attachment" | "cdn";
  storageKey: string;
  activeBackend: StorageBackend;
  deleteAttempts?: number;
  maxBufferBytes?: number;
  quarantineStorage?: StorageBackend | null;
  privateThumbsStorage?: StorageBackend | null;
  /**
   * When provided (e.g. by `runAttachmentLifecycleSweep`), appends the deleted
   * object's deterministic media Cache-Tag to this set instead of sending an
   * immediate per-artifact purge request, so the sweep flushes all deleted
   * objects together in 30-tag batches for both Pass #1 and Pass #2 (+30s).
   */
  mediaPurgeTagCollector?: Set<string>;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  purgeFetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  scheduleSecondPass?: TwoPassMediaPurgeScheduler;
  secondPassDelayMs?: number;
}): Promise<QuarantineDeleteAndPurgeResult> {
  const now = params.now ?? new Date();
  const env = params.env ?? process.env;
  const deleteAttempts = params.deleteAttempts ?? 1;
  const maxBufferBytes = params.maxBufferBytes ?? QUARANTINE_BUFFER_FALLBACK_MAX_BYTES;
  const quarantineStorage = params.quarantineStorage === undefined
    ? getAttachmentQuarantineStorage()
    : params.quarantineStorage;
  const privateThumbsStorage = params.privateThumbsStorage === undefined
    ? getPrivateThumbsStorage()
    : params.privateThumbsStorage;

  const bucketTag = resolveMediaBucketTagForArtifact(params.backend, params.storageKey);
  const quarantineKey = buildQuarantineObjectKey(bucketTag ?? "other", params.storageKey, now);

  // Step 1: Copy to dedicated Quarantine bucket first (retries first few GC
  // attempts on transient failure, then proceeds fail-secure).
  let quarantineOutcome: QuarantineCopyOutcome = "disabled";
  if (quarantineStorage) {
    quarantineOutcome = await copyToQuarantineBestEffort({
      sourceBackend: params.activeBackend,
      quarantineStorage,
      storageKey: params.storageKey,
      quarantineKey,
      deleteAttempts,
      maxBufferBytes,
    });
  }

  // Step 2a: Delete from active bucket (throws on failure so GC retries).
  try {
    await params.activeBackend.delete(params.storageKey);
  } catch (error) {
    if (!isStorageNotFoundError(error)) throw error;
  }

  // Step 2b: For legacy migrated thumbnails/SVG previews (`backend: "cdn"`),
  // also quarantine (if not already copied) and delete the copy in
  // `S3_PRIVATE_THUMBS_BUCKET` so deleted legacy thumbnails do not linger there.
  let privateThumbDeleted = false;
  if (params.backend === "cdn" && isLegacyMigratedThumbKey(params.storageKey) && privateThumbsStorage) {
    if (quarantineStorage && quarantineOutcome !== "copied") {
      quarantineOutcome = await copyToQuarantineBestEffort({
        sourceBackend: privateThumbsStorage,
        quarantineStorage,
        storageKey: params.storageKey,
        quarantineKey,
        deleteAttempts,
        maxBufferBytes,
      });
    }
    try {
      await privateThumbsStorage.delete(params.storageKey);
      privateThumbDeleted = true;
    } catch (error) {
      if (!isStorageNotFoundError(error)) throw error;
    }
  }

  // Step 3: Two-pass Cloudflare Cache-Tag purge (`#1` immediate + `#2 +30s`)
  // on `raft-media` (covers originals, `attachments/v2/thumbs|previews`, and
  // migrated legacy `thumbs|previews` on tag `t`), plus legacy public CDN purge.
  // When a sweep-level `mediaPurgeTagCollector` is passed, collect the tag so
  // the sweep flushes all deleted objects in 30-tag batches for both passes.
  let mediaPurgeTag: string | null = null;
  let secondPassScheduled = false;
  if (bucketTag) {
    if (params.mediaPurgeTagCollector) {
      mediaPurgeTag = await computeMediaCacheTag(bucketTag, params.storageKey);
      params.mediaPurgeTagCollector.add(mediaPurgeTag);
    } else {
      const purgeResult = await purgeMediaCdnObjectTwoPass({
        bucketTag,
        storageKey: params.storageKey,
        env,
        fetchImpl: params.purgeFetchImpl,
        scheduleSecondPass: params.scheduleSecondPass,
        secondPassDelayMs: params.secondPassDelayMs,
      });
      mediaPurgeTag = purgeResult.tag;
      secondPassScheduled = purgeResult.secondPassScheduled;
    }
  }
  if (params.backend === "cdn") {
    await purgePublicCdnAssetKeyBestEffort(params.storageKey);
  }

  return {
    quarantineOutcome,
    privateThumbDeleted,
    mediaPurgeTag,
    secondPassScheduled,
  };
}
