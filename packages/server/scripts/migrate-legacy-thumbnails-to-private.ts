/**
 * Operational script for Phase 2a-4 of Media Loading Acceleration (#raft-architecture:#56):
 * migrates legacy public attachment thumbnails & SVG raster previews from the public
 * CDN bucket (`S3_CDN_*`, deprecated alias `S3_PUBLIC_CONTENT_*`) to the private
 * thumbnail bucket (`S3_PRIVATE_THUMBS_*`), verifies copies, and deletes public originals.
 *
 * Runbook notes:
 * - Run `--mode delete-public` ONLY once private thumbnail writes (`attachments/v2/thumbs/`)
 *   are enabled in that environment, so newly uploaded thumbnails do not land in legacy
 *   public prefixes after the DB snapshot.
 * - Public thumbnails previously served with `max-age=31536000, immutable` are cleared
 *   from Cloudflare's edge on purge, NOT from browsers that already cached the file.
 *   Do not treat "purged" as "gone from every browser cache".
 * - Running `--mode delete-public --apply` in production deletes production objects and
 *   requires explicit human approval with `--mode verify` output and `--mode delete-public`
 *   dry-run counts attached, plus `--expect-unreferenced <n>` matching the approved dry run.
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import { buildCanonicalMediaObjectPath } from "@botiverse/raft-shared/src/mediaSignedUrl";
import { closeDatabase, getDb, initDatabase } from "../src/db/index";
import { attachmentObjects, attachments, messages } from "../src/db/schema";
import { buildSvgRasterTransferKey } from "../src/services/attachmentTransferIntentService";
import {
  isPublicCdnPurgeConfigured,
  purgePublicCdnAssetKeys,
  type PublicCdnPurgeResult,
} from "../src/services/cloudflareCachePurge";
import { readCdnEnv, resolvePrivateThumbsStorageConfig } from "../src/services/storageService";

export type LegacyThumbMigrationMode = "copy" | "verify" | "delete-public" | "purge-keys";

/**
 * Exact prefix allowlist matching `raft-media` bucket tag `t`.
 * All four prefixes live in the single public CDN bucket (`S3_CDN_*`).
 * Never includes `avatars/`, `server-icons/`, or `integration-logos/`.
 */
export const ALL_LEGACY_THUMB_PREFIXES = [
  "thumbs/",
  "previews/",
  "content/v2/thumbs/",
  "content/v2/previews/",
] as const;

/** Default safety margin before the DB snapshot: newer unreferenced objects are skipped. */
export const DEFAULT_UNREFERENCED_MIN_AGE_MS = 60 * 60 * 1000;

const PURGE_BATCH_SIZE = 30;

export function isAllowedLegacyThumbKey(key: string): boolean {
  return ALL_LEGACY_THUMB_PREFIXES.some((prefix) => key.startsWith(prefix))
    && buildCanonicalMediaObjectPath("t", key) !== null;
}

export function normalizeEtag(etag: string | null | undefined): string | null {
  const trimmed = (etag ?? "").trim();
  if (!trimmed) return null;
  const withoutWeak = trimmed.startsWith("W/") || trimmed.startsWith("w/") ? trimmed.slice(2).trim() : trimmed;
  const unquoted = withoutWeak.replace(/^"+|"+$/g, "").trim().toLowerCase();
  return unquoted || null;
}

export interface LiveThumbnailObjectRow {
  readonly thumbnailKey: string | null;
  readonly mimeType: string;
}

/**
 * Pure derivation of the live legacy thumbnail + SVG raster preview key set
 * from active, non-revoked, non-deleted attachment object rows.
 */
export function buildLiveLegacyThumbnailKeySet(rows: readonly LiveThumbnailObjectRow[]): Set<string> {
  const keys = new Set<string>();
  for (const row of rows) {
    if (!row.thumbnailKey) continue;
    if (isAllowedLegacyThumbKey(row.thumbnailKey)) {
      keys.add(row.thumbnailKey);
    }
    const baseMime = row.mimeType.split(";")[0]?.trim().toLowerCase();
    if (baseMime === "image/svg+xml") {
      const previewKey = buildSvgRasterTransferKey(row.thumbnailKey);
      if (previewKey && isAllowedLegacyThumbKey(previewKey)) {
        keys.add(previewKey);
      }
    }
  }
  return keys;
}

/**
 * Read-only query returning every legacy `thumbs/` / `previews/` key referenced
 * by at least one `active` attachment object with a non-revoked projection on a
 * non-deleted message (or pending unlinked upload). Thumbnails belonging solely
 * to deleted messages, revoked projections, or `gc_pending`/`deleted` objects
 * are excluded so they are never copied into the private bucket.
 */
export async function loadLiveLegacyThumbnailKeys(): Promise<{ liveKeys: Set<string>; snapshotTimeMs: number }> {
  // Capture snapshot time BEFORE querying so any write committing after this
  // moment is protected by the `unreferencedMinAgeMs` LastModified margin.
  const snapshotTimeMs = Date.now();
  const db = getDb();
  const rows = await db
    .selectDistinct({
      thumbnailKey: attachmentObjects.thumbnailKey,
      mimeType: attachmentObjects.mimeType,
    })
    .from(attachmentObjects)
    .innerJoin(attachments, eq(attachments.objectId, attachmentObjects.id))
    .leftJoin(messages, eq(messages.id, attachments.messageId))
    .where(and(
      eq(attachmentObjects.lifecycleState, "active"),
      isNotNull(attachmentObjects.thumbnailKey),
      isNull(attachments.revokedAt),
      or(isNull(attachments.messageId), isNull(messages.deletedAt)),
    ));
  return { liveKeys: buildLiveLegacyThumbnailKeySet(rows), snapshotTimeMs };
}

export interface ObjectMeta {
  key: string;
  size: number;
  etag?: string;
  lastModified?: Date;
  contentType?: string;
}

export interface ObjectHead {
  size: number;
  etag?: string;
  contentType?: string;
}

export interface BucketAdapter {
  readonly bucket: string;
  readonly endpoint: string;
  listByPrefix(prefix: string): AsyncIterable<ObjectMeta>;
  head(key: string): Promise<ObjectHead | null>;
  copyFromSameEndpoint?(sourceBucket: string, key: string, contentType?: string): Promise<void>;
  getBytes(key: string): Promise<{ body: Uint8Array; contentType?: string }>;
  putBytes(key: string, body: Uint8Array, contentType?: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export type PurgeKeysBatchFn = (
  keys: readonly string[],
) => Promise<Pick<PublicCdnPurgeResult, "ok" | "purgedCount"> & { skipped?: boolean }>;

export interface LegacyThumbMigrationOptions {
  readonly mode: LegacyThumbMigrationMode;
  readonly apply: boolean;
  readonly confirmDeletePublic: boolean;
  /** Maximum unreferenced deletions allowed in `delete-public --apply` (from approved dry run). */
  readonly expectUnreferenced?: number;
  readonly concurrency: number;
  readonly limit?: number;
  readonly prefixes?: readonly string[];
  /** Keys referenced by live (active, non-revoked, non-deleted) attachment objects. Required for copy/verify/delete-public. */
  readonly liveKeys?: ReadonlySet<string>;
  /** Epoch ms when `liveKeys` was snapshotted; defaults to `Date.now()`. */
  readonly snapshotTimeMs?: number;
  /** Unreferenced objects with `lastModified > snapshotTimeMs - unreferencedMinAgeMs` (or missing `lastModified`) are skipped. */
  readonly unreferencedMinAgeMs?: number;
  /** Explicit allowlisted keys to purge when `mode === "purge-keys"`. */
  readonly keysToPurge?: readonly string[];
  readonly keysFile?: string;
  readonly failedKeysOut?: string;
  /** Whether Cloudflare purge is configured; `delete-public --apply` and `purge-keys --apply` fail closed when false. */
  readonly purgeConfigured?: boolean;
  readonly purgePublicKeys?: PurgeKeysBatchFn;
}

export interface LegacyThumbMigrationSummary {
  readonly mode: LegacyThumbMigrationMode;
  readonly apply: boolean;
  readonly scanned: number;
  readonly liveScanned: number;
  readonly liveKeysNotInBucket: number;
  readonly unreferencedScanned: number;
  readonly skippedRecentUnreferenced: number;
  readonly copied: number;
  readonly skippedExisting: number;
  readonly skippedUnreferenced: number;
  readonly verified: number;
  readonly missingInDest: number;
  readonly sizeMismatch: number;
  readonly etagMismatch: number;
  readonly deletedPublicLive: number;
  readonly deletedPublicUnreferenced: number;
  readonly deletedPrivateOrphans: number;
  readonly refusedDeleteUnverified: number;
  readonly purgedKeys: number;
  readonly failed: number;
  readonly failedKeys: readonly string[];
  readonly purgeFailedKeys: readonly string[];
}

type MatchOutcome = "match" | "missing" | "size_mismatch" | "etag_mismatch";

function compareDestCopy(obj: ObjectMeta, destHead: ObjectHead | null): MatchOutcome {
  if (destHead === null) return "missing";
  if (destHead.size !== obj.size) return "size_mismatch";
  const srcEtag = normalizeEtag(obj.etag);
  if (srcEtag !== null) {
    const destEtag = normalizeEtag(destHead.etag);
    if (destEtag === null || destEtag !== srcEtag) return "etag_mismatch";
  }
  return "match";
}

function isUnreferencedTooRecent(
  obj: ObjectMeta,
  snapshotTimeMs: number,
  minAgeMs: number,
): boolean {
  if (!(obj.lastModified instanceof Date) || !Number.isFinite(obj.lastModified.getTime())) {
    // Missing LastModified fails closed: treat as too recent to delete as unreferenced.
    return true;
  }
  return obj.lastModified.getTime() > snapshotTimeMs - minAgeMs;
}

async function runIndependentPurgeBatches(
  keys: readonly string[],
  purgePublicKeys: PurgeKeysBatchFn,
): Promise<{ purgedKeys: number; purgeFailedKeys: string[] }> {
  const uniqueKeys = [...new Set(keys)];
  let purgedKeys = 0;
  const purgeFailedKeys: string[] = [];

  for (let i = 0; i < uniqueKeys.length; i += PURGE_BATCH_SIZE) {
    const batch = uniqueKeys.slice(i, i + PURGE_BATCH_SIZE);
    try {
      const result = await purgePublicKeys(batch);
      if (result.ok && result.skipped !== true) {
        purgedKeys += batch.length;
      } else {
        purgeFailedKeys.push(...batch);
      }
    } catch {
      purgeFailedKeys.push(...batch);
    }
  }

  return { purgedKeys, purgeFailedKeys };
}

export async function runLegacyThumbnailMigration(
  source: BucketAdapter | null,
  dest: BucketAdapter | null,
  options: LegacyThumbMigrationOptions,
): Promise<LegacyThumbMigrationSummary> {
  if (options.mode === "purge-keys") {
    if (options.apply && options.purgeConfigured === false) {
      throw new Error("Refusing --mode purge-keys --apply: Cloudflare CDN purge is not configured");
    }
    const rawKeys = options.keysToPurge ?? [];
    const validKeys: string[] = [];
    const invalidKeys: string[] = [];
    for (const raw of rawKeys) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (isAllowedLegacyThumbKey(trimmed)) validKeys.push(trimmed);
      else invalidKeys.push(trimmed);
    }
    if (invalidKeys.length > 0) {
      throw new Error(`Refusing non-allowlisted key(s) in --mode purge-keys: ${invalidKeys.slice(0, 5).join(", ")}`);
    }
    const purgeFn = options.purgePublicKeys ?? (async (batch) => purgePublicCdnAssetKeys(batch));
    const purgeResult = options.apply && validKeys.length > 0
      ? await runIndependentPurgeBatches(validKeys, purgeFn)
      : { purgedKeys: 0, purgeFailedKeys: [] };

    return {
      mode: options.mode,
      apply: options.apply,
      scanned: validKeys.length,
      liveScanned: 0,
      liveKeysNotInBucket: 0,
      unreferencedScanned: 0,
      skippedRecentUnreferenced: 0,
      copied: 0,
      skippedExisting: 0,
      skippedUnreferenced: 0,
      verified: 0,
      missingInDest: 0,
      sizeMismatch: 0,
      etagMismatch: 0,
      deletedPublicLive: 0,
      deletedPublicUnreferenced: 0,
      deletedPrivateOrphans: 0,
      refusedDeleteUnverified: 0,
      purgedKeys: purgeResult.purgedKeys,
      failed: 0,
      failedKeys: [],
      purgeFailedKeys: [...purgeResult.purgeFailedKeys].sort(),
    };
  }

  if (!source) {
    throw new Error("Public CDN source bucket must be configured");
  }
  if (!dest) {
    throw new Error("Destination private thumbnail bucket must be configured");
  }
  if (!options.liveKeys) {
    throw new Error("liveKeys set (read-only DB inventory of active non-revoked thumbnails) is required");
  }
  if (source.bucket === dest.bucket && source.endpoint === dest.endpoint) {
    throw new Error(`Destination private thumbnail bucket (${dest.bucket}) must differ from source bucket`);
  }
  const prefixes = options.prefixes ?? ALL_LEGACY_THUMB_PREFIXES;
  for (const prefix of prefixes) {
    if (!(ALL_LEGACY_THUMB_PREFIXES as readonly string[]).includes(prefix)) {
      throw new Error(`Refusing non-allowlisted prefix: ${prefix}`);
    }
  }
  if (options.mode === "delete-public" && options.apply) {
    if (!options.confirmDeletePublic) {
      throw new Error("Refusing --mode delete-public --apply without --confirm-delete-public-thumbnails");
    }
    if (
      typeof options.expectUnreferenced !== "number"
      || !Number.isInteger(options.expectUnreferenced)
      || options.expectUnreferenced < 0
    ) {
      throw new Error("Refusing --mode delete-public --apply without non-negative integer --expect-unreferenced <n>");
    }
    if (options.purgeConfigured === false || !options.purgePublicKeys) {
      throw new Error("Refusing --mode delete-public --apply: Cloudflare CDN purge is not configured");
    }
  }

  const liveKeys = options.liveKeys;
  const snapshotTimeMs = options.snapshotTimeMs ?? Date.now();
  const minAgeMs = options.unreferencedMinAgeMs ?? DEFAULT_UNREFERENCED_MIN_AGE_MS;
  const concurrency = Math.max(1, Math.min(64, Math.floor(options.concurrency || 16)));
  const limit = options.limit && options.limit > 0 ? Math.floor(options.limit) : Number.POSITIVE_INFINITY;

  const counters = {
    scanned: 0,
    liveScanned: 0,
    unreferencedScanned: 0,
    skippedRecentUnreferenced: 0,
    copied: 0,
    skippedExisting: 0,
    skippedUnreferenced: 0,
    verified: 0,
    missingInDest: 0,
    sizeMismatch: 0,
    etagMismatch: 0,
    deletedPublicLive: 0,
    deletedPublicUnreferenced: 0,
    deletedPrivateOrphans: 0,
    refusedDeleteUnverified: 0,
  };
  const failedKeys: string[] = [];
  const keysToPurge: string[] = [];
  const seenLiveKeys = new Set<string>();

  type WorkItem = { obj: ObjectMeta; isLive: boolean; tooRecentUnreferenced: boolean };
  const queue: WorkItem[] = [];
  let eligibleUnreferencedCount = 0;

  for (const prefix of prefixes) {
    for await (const obj of source.listByPrefix(prefix)) {
      if (counters.scanned >= limit) break;
      if (!isAllowedLegacyThumbKey(obj.key)) continue;
      counters.scanned += 1;
      const isLive = liveKeys.has(obj.key);
      if (isLive) {
        counters.liveScanned += 1;
        seenLiveKeys.add(obj.key);
        queue.push({ obj, isLive: true, tooRecentUnreferenced: false });
      } else {
        counters.unreferencedScanned += 1;
        const tooRecent = isUnreferencedTooRecent(obj, snapshotTimeMs, minAgeMs);
        if (!tooRecent) eligibleUnreferencedCount += 1;
        queue.push({ obj, isLive: false, tooRecentUnreferenced: tooRecent });
      }
    }
    if (counters.scanned >= limit) break;
  }

  const liveKeysNotInBucket = Math.max(0, liveKeys.size - seenLiveKeys.size);

  // Hard pre-delete safety gate: abort BEFORE deleting a single object if the
  // scan found more unreferenced objects than approved from the dry run
  // (protects against wrong DB, stale replica, or empty live set).
  if (
    options.mode === "delete-public"
    && options.apply
    && eligibleUnreferencedCount > options.expectUnreferenced!
  ) {
    throw new Error(
      `Aborting --mode delete-public --apply before any delete: found ${eligibleUnreferencedCount} eligible unreferenced object(s), exceeding --expect-unreferenced ${options.expectUnreferenced} (liveKeys=${liveKeys.size}, liveKeysNotInBucket=${liveKeysNotInBucket})`,
    );
  }

  let cursor = 0;
  const worker = async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= queue.length) return;
      const { obj, isLive, tooRecentUnreferenced } = queue[idx]!;
      try {
        if (options.mode === "copy") {
          if (!isLive) {
            counters.skippedUnreferenced += 1;
            continue;
          }
          const destHead = await dest.head(obj.key);
          if (compareDestCopy(obj, destHead) === "match") {
            counters.skippedExisting += 1;
            continue;
          }
          if (!options.apply) {
            counters.copied += 1;
            continue;
          }
          const sameEndpoint = source.endpoint === dest.endpoint;
          if (sameEndpoint && dest.copyFromSameEndpoint) {
            await dest.copyFromSameEndpoint(source.bucket, obj.key, obj.contentType);
          } else {
            const { body, contentType } = await source.getBytes(obj.key);
            await dest.putBytes(obj.key, body, contentType ?? obj.contentType);
          }
          counters.copied += 1;
          continue;
        }

        if (options.mode === "verify") {
          if (!isLive) {
            counters.skippedUnreferenced += 1;
            continue;
          }
          const destHead = await dest.head(obj.key);
          const match = compareDestCopy(obj, destHead);
          if (match === "missing") counters.missingInDest += 1;
          else if (match === "size_mismatch") counters.sizeMismatch += 1;
          else if (match === "etag_mismatch") counters.etagMismatch += 1;
          else counters.verified += 1;
          continue;
        }

        if (options.mode === "delete-public") {
          if (isLive) {
            // Live attachment thumbnail: fail closed unless private copy matches BOTH size and ETag.
            const destHead = await dest.head(obj.key);
            const match = compareDestCopy(obj, destHead);
            if (match !== "match") {
              counters.refusedDeleteUnverified += 1;
              if (match === "missing") counters.missingInDest += 1;
              else if (match === "size_mismatch") counters.sizeMismatch += 1;
              else counters.etagMismatch += 1;
              failedKeys.push(obj.key);
              continue;
            }
            if (options.apply) {
              await source.delete(obj.key);
            }
            counters.deletedPublicLive += 1;
            keysToPurge.push(obj.key);
          } else {
            if (tooRecentUnreferenced) {
              // Uploaded within the safety window of the DB snapshot: skip so we
              // never delete a thumbnail whose DB row had not committed yet.
              counters.skippedRecentUnreferenced += 1;
              continue;
            }
            // Unreferenced / deleted / revoked thumbnail older than the safety window:
            // delete from public bucket AND remove any stale private copy copied before deletion.
            const stalePrivateCopy = await dest.head(obj.key);
            if (options.apply) {
              await source.delete(obj.key);
              if (stalePrivateCopy !== null) {
                await dest.delete(obj.key);
              }
            }
            counters.deletedPublicUnreferenced += 1;
            if (stalePrivateCopy !== null) {
              counters.deletedPrivateOrphans += 1;
            }
            keysToPurge.push(obj.key);
          }
        }
      } catch {
        failedKeys.push(obj.key);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => worker()));

  let purgedKeys = 0;
  let purgeFailedKeys: string[] = [];
  if (options.mode === "delete-public" && options.apply && keysToPurge.length > 0 && options.purgePublicKeys) {
    const purgeResult = await runIndependentPurgeBatches(keysToPurge, options.purgePublicKeys);
    purgedKeys = purgeResult.purgedKeys;
    purgeFailedKeys = purgeResult.purgeFailedKeys;
  }

  return {
    mode: options.mode,
    apply: options.apply,
    ...counters,
    liveKeysNotInBucket,
    purgedKeys,
    failed: failedKeys.length,
    failedKeys: [...failedKeys].sort(),
    purgeFailedKeys: [...purgeFailedKeys].sort(),
  };
}

function isS3NotFound(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "NotFound" || err.name === "NoSuchKey") return true;
  const meta = (err as Error & { $metadata?: { httpStatusCode?: number } }).$metadata;
  return meta?.httpStatusCode === 404;
}

export function createS3BucketAdapter(config: {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
}): BucketAdapter {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region || "auto",
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    forcePathStyle: true,
  });

  return {
    bucket: config.bucket,
    endpoint: config.endpoint.replace(/\/+$/, ""),
    async *listByPrefix(prefix: string) {
      let continuationToken: string | undefined;
      do {
        const res = await client.send(new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }));
        for (const item of res.Contents ?? []) {
          if (item.Key && typeof item.Size === "number") {
            yield {
              key: item.Key,
              size: item.Size,
              etag: item.ETag,
              lastModified: item.LastModified,
            };
          }
        }
        continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
      } while (continuationToken);
    },
    async head(key: string) {
      try {
        const res = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }));
        return {
          size: typeof res.ContentLength === "number" ? res.ContentLength : 0,
          etag: res.ETag,
          contentType: res.ContentType,
        };
      } catch (err) {
        if (isS3NotFound(err)) return null;
        throw err;
      }
    },
    async copyFromSameEndpoint(sourceBucket: string, key: string, contentType?: string) {
      const encodedCopySource = `${sourceBucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
      await client.send(new CopyObjectCommand({
        Bucket: config.bucket,
        Key: key,
        CopySource: encodedCopySource,
        MetadataDirective: "REPLACE",
        ContentType: contentType || "image/webp",
        CacheControl: "private, no-store",
      }));
    },
    async getBytes(key: string) {
      const res = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
      const body = res.Body ? await res.Body.transformToByteArray() : new Uint8Array();
      return { body, contentType: res.ContentType };
    },
    async putBytes(key: string, body: Uint8Array, contentType?: string) {
      await client.send(new PutObjectCommand({
        Bucket: config.bucket,
        Key: key,
        Body: body,
        ContentType: contentType || "image/webp",
        CacheControl: "private, no-store",
      }));
    },
    async delete(key: string) {
      await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
    },
  };
}

export function parseCliArgs(
  argv: readonly string[],
): Omit<
  LegacyThumbMigrationOptions,
  "liveKeys" | "snapshotTimeMs" | "unreferencedMinAgeMs" | "keysToPurge" | "purgePublicKeys" | "purgeConfigured" | "prefixes"
> {
  let mode: LegacyThumbMigrationMode | null = null;
  let apply = false;
  let confirmDeletePublic = false;
  let expectUnreferenced: number | undefined;
  let concurrency = 16;
  let limit: number | undefined;
  let keysFile: string | undefined;
  let failedKeysOut: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--mode") {
      const val = argv[i + 1];
      if (val !== "copy" && val !== "verify" && val !== "delete-public" && val !== "purge-keys") {
        throw new Error(`Invalid --mode value: ${String(val)} (expected copy | verify | delete-public | purge-keys)`);
      }
      mode = val;
      i += 1;
    } else if (arg === "--apply") {
      apply = true;
    } else if (arg === "--dry-run") {
      apply = false;
    } else if (arg === "--confirm-delete-public-thumbnails") {
      confirmDeletePublic = true;
    } else if (arg === "--expect-unreferenced") {
      const raw = argv[i + 1] ?? "";
      if (!/^\d+$/.test(raw)) {
        throw new Error(`Invalid --expect-unreferenced value: ${String(raw)} (expected non-negative integer)`);
      }
      expectUnreferenced = Number.parseInt(raw, 10);
      i += 1;
    } else if (arg === "--concurrency") {
      const parsed = Number.parseInt(argv[i + 1] ?? "", 10);
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 64) {
        throw new Error(`Invalid --concurrency value: ${String(argv[i + 1])} (expected 1..64)`);
      }
      concurrency = parsed;
      i += 1;
    } else if (arg === "--limit") {
      const parsed = Number.parseInt(argv[i + 1] ?? "", 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid --limit value: ${String(argv[i + 1])}`);
      }
      limit = parsed;
      i += 1;
    } else if (arg === "--keys-file") {
      const val = argv[i + 1]?.trim();
      if (!val) throw new Error("Missing path after --keys-file");
      keysFile = val;
      i += 1;
    } else if (arg === "--failed-keys-out") {
      const val = argv[i + 1]?.trim();
      if (!val) throw new Error("Missing path after --failed-keys-out");
      failedKeysOut = val;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!mode) {
    throw new Error("Missing required --mode <copy|verify|delete-public|purge-keys>");
  }
  if (mode === "purge-keys" && !keysFile) {
    throw new Error("--mode purge-keys requires --keys-file <path>");
  }
  return { mode, apply, confirmDeletePublic, expectUnreferenced, concurrency, limit, keysFile, failedKeysOut };
}

function requireCdnEnv(env: NodeJS.ProcessEnv, name: "S3_CDN_ENDPOINT" | "S3_CDN_BUCKET" | "S3_CDN_ACCESS_KEY_ID" | "S3_CDN_SECRET_ACCESS_KEY"): string {
  const { value } = readCdnEnv(name, env);
  if (!value) throw new Error(`Missing required CDN environment variable: ${name}`);
  return value;
}

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const val = env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

export interface LegacyThumbnailMigrationBucketConfig {
  readonly endpoint: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
}

export function resolveLegacyThumbnailMigrationBucketConfigs(
  env: NodeJS.ProcessEnv,
): { source: LegacyThumbnailMigrationBucketConfig; dest: LegacyThumbnailMigrationBucketConfig } {
  const cdnBucket = requireCdnEnv(env, "S3_CDN_BUCKET");
  const cdnOwn = [
    readCdnEnv("S3_CDN_ENDPOINT", env).value,
    readCdnEnv("S3_CDN_ACCESS_KEY_ID", env).value,
    readCdnEnv("S3_CDN_SECRET_ACCESS_KEY", env).value,
  ];
  const cdnOwnCount = cdnOwn.filter(Boolean).length;
  if (cdnOwnCount > 0 && cdnOwnCount < cdnOwn.length) {
    throw new Error(
      "Incomplete CDN credentials: set all of S3_CDN_ENDPOINT, S3_CDN_ACCESS_KEY_ID, S3_CDN_SECRET_ACCESS_KEY",
    );
  }
  const source: LegacyThumbnailMigrationBucketConfig = cdnOwnCount === cdnOwn.length
    ? {
        endpoint: cdnOwn[0]!,
        bucket: cdnBucket,
        accessKeyId: cdnOwn[1]!,
        secretAccessKey: cdnOwn[2]!,
        region: readCdnEnv("S3_CDN_REGION", env).value || "auto",
      }
    : {
        endpoint: requireEnv(env, "S3_ENDPOINT"),
        bucket: cdnBucket,
        accessKeyId: requireEnv(env, "S3_ACCESS_KEY_ID"),
        secretAccessKey: requireEnv(env, "S3_SECRET_ACCESS_KEY"),
        region: env.S3_REGION?.trim() || "auto",
      };

  const privateConfig = resolvePrivateThumbsStorageConfig(env);
  if (privateConfig.kind !== "configured") {
    throw new Error(
      privateConfig.kind === "disabled"
        ? "Missing required environment variable: S3_PRIVATE_THUMBS_BUCKET"
        : `Invalid S3_PRIVATE_THUMBS_* configuration: ${privateConfig.reason}`,
    );
  }

  return {
    source,
    dest: {
      endpoint: privateConfig.endpoint,
      bucket: privateConfig.bucket,
      accessKeyId: privateConfig.accessKeyId,
      secretAccessKey: privateConfig.secretAccessKey,
      region: privateConfig.region,
    },
  };
}

export function computeTestEtag(body: Uint8Array): string {
  return `"${createHash("md5").update(body).digest("hex")}"`;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const env = process.env;
  const purgeConfigured = isPublicCdnPurgeConfigured(env);

  if (opts.mode === "purge-keys") {
    const keysToPurge = fs.readFileSync(opts.keysFile!, "utf8").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const summary = await runLegacyThumbnailMigration(null, null, {
      ...opts,
      keysToPurge,
      purgeConfigured,
      purgePublicKeys: async (keys) => purgePublicCdnAssetKeys(keys, { env }),
    });
    if (opts.failedKeysOut && summary.purgeFailedKeys.length > 0) {
      fs.writeFileSync(opts.failedKeysOut, `${summary.purgeFailedKeys.join("\n")}\n`, "utf8");
    }
    console.log(JSON.stringify(summary, null, 2));
    if (summary.purgeFailedKeys.length > 0) process.exitCode = 1;
    return;
  }

  const { source: sourceConfig, dest: destConfig } = resolveLegacyThumbnailMigrationBucketConfigs(env);
  const source = createS3BucketAdapter(sourceConfig);
  const dest = createS3BucketAdapter(destConfig);

  await initDatabase(requireEnv(env, "DATABASE_URL"), undefined, { log: () => {} });
  try {
    const { liveKeys, snapshotTimeMs } = await loadLiveLegacyThumbnailKeys();
    const summary = await runLegacyThumbnailMigration(source, dest, {
      ...opts,
      liveKeys,
      snapshotTimeMs,
      purgeConfigured,
      purgePublicKeys: async (keys) => purgePublicCdnAssetKeys(keys, { env }),
    });

    if (opts.failedKeysOut) {
      const retryKeys = [...new Set([...summary.failedKeys, ...summary.purgeFailedKeys])].sort();
      if (retryKeys.length > 0) {
        fs.writeFileSync(opts.failedKeysOut, `${retryKeys.join("\n")}\n`, "utf8");
      }
    }

    console.log(JSON.stringify(summary, null, 2));
    if (
      summary.failed > 0
      || summary.purgeFailedKeys.length > 0
      || (opts.mode === "verify" && (summary.missingInDest > 0 || summary.sizeMismatch > 0 || summary.etagMismatch > 0))
    ) {
      process.exitCode = 1;
    }
  } finally {
    await closeDatabase();
  }
}

const isDirectRun = process.argv[1]?.endsWith("migrate-legacy-thumbnails-to-private.ts")
  || process.argv[1]?.endsWith("migrate-legacy-thumbnails-to-private.js");
if (isDirectRun) {
  main().catch((err) => {
    console.error("[migrate-legacy-thumbnails] failed:", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
