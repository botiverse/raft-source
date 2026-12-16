import { primaryJobReady } from "../db/primaryAvailability";
import type { Readable } from "node:stream";
import { and, eq, inArray, isNotNull, isNull, type SQL } from "drizzle-orm";
import { clearClockInterval, currentDate, noopTracer, setClockInterval, type Tracer } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import {
  attachmentObjects,
  attachments,
  attachmentStorageArtifacts,
  attachmentTransferArtifacts,
  type AttachmentUploaderType,
} from "../db/schema";
import {
  canGenerateImagePreview,
  generateSvgRasterPreview,
  generateThumbnail,
  isSvgAttachmentMimeType,
  normalizeUploadedMimeType,
} from "../routes/attachments";
import { attachmentThumbnailRetriesTotal } from "../metrics";
import { AttachmentImageDecodeFailed, isImageDecodeQueueRefusal } from "./attachmentImageDecode/nativeThumbnail";
import { imageDecodeKey } from "./attachmentImageDecode/decodeScheduler";
import { errorClassOf, withTraceRoot } from "../tracing/semanticTrace";
import { readStreamPrefix } from "./attachmentPreviews/utils";
import { ATTACHMENT_THUMBNAIL_MAX_SOURCE_BYTES } from "./attachmentUploadPolicy";
import {
  attachmentArtifactIdentityKey,
  ensureAttachmentArtifactOwnershipWithExecutor,
  type AttachmentArtifactOwnership,
} from "./attachmentArtifactOwnershipService";
import { buildSvgRasterTransferKey } from "./attachmentTransferIntentService";
import { logMessageChangedById } from "./messageChangeLog";
import {
  buildAttachmentThumbnailKey,
  buildPrivateAttachmentThumbnailKey,
  isPublicContentV2WriteConfigured,
  type AttachmentThumbnailKeyVariant,
  type StorageBackend,
} from "./storageService";
import { shouldWritePrivateAttachmentThumbnails } from "./mediaSignedUrlService";

// Thumbnails made after the upload, from a durable row (#raft-architecture:#75
// §3.4). Two sources: a direct upload, which never gets one while uploading
// (task #57, attachmentDirectUploadThumbnailService.ts), and a multipart upload
// whose inline attempt the decoder was too busy for or could not run
// (attachmentThumbnailJobService.ts). One run reads the original, decodes it in
// the background class of the native decoder, owns the keys before writing
// them and publishes under the claim's lease: bounded in bytes, pixels, time
// and concurrency, and broadcast to clients that already show the message.
//
// The bytes are decoded by a native libvips process per image, never here
// (#raft-architecture:#72), as the type read from the bytes, not the one the
// client declared. Failure is final on the first attempt when the bytes are
// the cause (the decoder refused them, crashed, hit its memory limit or timed
// out); only the infrastructure (storage, the decoder not runnable) is retried.
// A decoder too busy to take the image costs it no attempt at all.

/** Originals larger than this are not read at all. */
export { ATTACHMENT_THUMBNAIL_MAX_SOURCE_BYTES };
/** Tries before a thumbnail is given up when the infrastructure keeps failing (the message is unaffected). */
export const ATTACHMENT_THUMBNAIL_MAX_ATTEMPTS = 3;
/**
 * A multipart job still pending this long after it was recorded is failed at
 * the next claim, not processed. Direct uploads have no such horizon (as before
 * #75 step 3): only their attempt limit ends them.
 */
export const ATTACHMENT_THUMBNAIL_PENDING_HORIZON_MS = 24 * 60 * 60 * 1000;
/**
 * Thumbnails generated at once in one server process, over every source. The
 * decoding runs in native processes (bounded by the fair decode scheduler);
 * here each run still holds its original (up to the 64 MB byte cap) in the
 * server's memory while it is read and written to the decoder, so one at a time.
 */
export const ATTACHMENT_THUMBNAIL_CONCURRENCY = 1;
/** A read of the original that takes longer is abandoned and retried. */
export const ATTACHMENT_THUMBNAIL_READ_TIMEOUT_MS = 90 * 1000;
/** Outlasts the slowest run: the read, then each decode's queue wait and deadline (two for an SVG), then the writes. */
export const ATTACHMENT_THUMBNAIL_LEASE_MS = 5 * 60 * 1000;
const RETRY_DELAY_MS = 60 * 1000;
/** ±20 %: a fleet-wide decoder or storage outage does not retry every row in lockstep. */
const RETRY_JITTER = 0.2;
/** The longest a retry waits; tests step the clock past it. */
export const ATTACHMENT_THUMBNAIL_RETRY_DELAY_MAX_MS = RETRY_DELAY_MS * (1 + RETRY_JITTER);
const DEFAULT_INTERVAL_MS = 60 * 1000;

export type AttachmentThumbnailSourceName = "direct" | "multipart";
export type AttachmentThumbnailSettledState = "done" | "skipped" | "failed";
/** How a run hands its claim back: settled for good, or due again at `retryAt` (an untried run gives its attempt back). */
export type AttachmentThumbnailRelease =
  | Readonly<{ state: AttachmentThumbnailSettledState }>
  | Readonly<{ retryAt: Date; refundAttempt: boolean }>;

/** A claimed row of either source, with the lease it was claimed with: that lease guards every later write. */
export type AttachmentThumbnailClaim = Readonly<{
  source: AttachmentThumbnailSource;
  /** The source row (upload session or object id), for logs. */
  id: string;
  /** The projection whose id names the thumbnail keys. */
  attachmentId: string;
  serverId: string;
  uploaderType: AttachmentUploaderType;
  uploaderId: string;
  storageKey: string;
  sizeBytes: number;
  /** Attempts counted so far, this claim's included. */
  attempts: number;
  leaseExpiresAt: Date;
}>;

/** Where pending thumbnails come from: each source owns its rows' state, attempts and lease. */
export type AttachmentThumbnailSource = Readonly<{
  name: AttachmentThumbnailSourceName;
  /**
   * Claim the oldest due row whose lease is free, counting the attempt. A row
   * that already used every attempt (or, for a multipart job, is past the
   * pending horizon) is failed here, not processed: its last attempt may have
   * taken the process down before it could record that.
   */
  claimNext: (now: Date) => Promise<AttachmentThumbnailClaim | null>;
  /** Write the claim's outcome, only while its lease is still held; false when it was taken over. */
  release: (executor: DatabaseExecutor, claim: AttachmentThumbnailClaim, change: AttachmentThumbnailRelease, now: Date) => Promise<boolean>;
  /** A condition that holds while the claim's lease is still held (a guard for writes to other tables). */
  leaseHeld: (claim: AttachmentThumbnailClaim) => SQL;
}>;

export type AttachmentThumbnailOutcome = "done" | "skipped" | "failed" | "retry" | "busy" | "lost_lease" | "idle";

export type AttachmentThumbnailDeps = Readonly<{
  /** Reads originals; the routed attachment storage reaches the direct-upload bucket. */
  storage: StorageBackend;
  /** Legacy public CDN bucket for thumbnails when private signed thumbnails are not enabled. */
  cdnStorage: StorageBackend | null;
  now?: () => Date;
  readTimeoutMs?: number;
  /** Re-broadcast messages whose attachment just gained a thumbnail. */
  notifyMessagesUpdated?: (messageIds: readonly string[]) => Promise<void>;
  /** Test seam: runs after the thumbnail is written, before it is published. */
  afterWrite?: () => Promise<void>;
  /** Test seam: [0, 1) for the retry jitter. */
  random?: () => number;
}>;

async function settle<S extends "skipped" | "failed">(
  claim: AttachmentThumbnailClaim,
  state: S,
  now: Date,
): Promise<S | "lost_lease"> {
  return (await claim.source.release(getDb(), claim, { state }, now)) ? state : "lost_lease";
}

function retryAt(deps: AttachmentThumbnailDeps, now: Date): Date {
  const spread = ((deps.random ?? Math.random)() * 2 - 1) * RETRY_JITTER;
  return new Date(now.getTime() + Math.round(RETRY_DELAY_MS * (1 + spread)));
}

async function retryLater(deps: AttachmentThumbnailDeps, claim: AttachmentThumbnailClaim, now: Date): Promise<"retry" | "failed" | "lost_lease"> {
  if (claim.attempts >= ATTACHMENT_THUMBNAIL_MAX_ATTEMPTS) return settle(claim, "failed", now);
  const held = await claim.source.release(getDb(), claim, { retryAt: retryAt(deps, now), refundAttempt: false }, now);
  return held ? "retry" : "lost_lease";
}

/** Like a retry, but gives the claim's attempt back: the image was not looked at (a busy decoder). */
async function requeueUntried(deps: AttachmentThumbnailDeps, claim: AttachmentThumbnailClaim, now: Date): Promise<"busy" | "lost_lease"> {
  const held = await claim.source.release(getDb(), claim, { retryAt: retryAt(deps, now), refundAttempt: true }, now);
  return held ? "busy" : "lost_lease";
}

/**
 * Read the original whole, never past the byte cap, abandoning a stalled read.
 * The decoder reads it from a file anyway; a buffer turns a reset connection
 * into a rejected read instead of an error event nothing listens to.
 */
async function readOriginal(storage: StorageBackend, key: string, timeoutMs: number): Promise<Buffer | "too_large"> {
  let source: Readable | null = null;
  const abort = new AbortController();
  const timer = setTimeout(() => {
    if (source) source.destroy(new Error("thumbnail source read timed out"));
    else abort.abort();
  }, timeoutMs);
  try {
    source = await storage.get(key, abort.signal);
    const { buffer, truncated } = await readStreamPrefix(source, ATTACHMENT_THUMBNAIL_MAX_SOURCE_BYTES);
    return truncated ? "too_large" : buffer;
  } finally {
    clearTimeout(timer);
    source?.destroy();
  }
}

async function deleteQuietly(storage: StorageBackend, keys: readonly string[]): Promise<void> {
  for (const key of keys) await storage.delete(key).catch(() => undefined);
}

/** The upload's transfer sweep is deleting one of these keys right now: write it after the sweep. */
class TransferSweepInProgress extends Error {}

/**
 * Lock the transfer rows a multipart upload planned for these keys (its inline
 * attempt's). Whether this run may write the keys:
 * - "planned" rows: yes, once adopted (adoptPlannedPreviewKeys), so the sweep
 *   cannot delete what this run is about to write;
 * - a row the sweep is deleting now: not yet (TransferSweepInProgress, waited out);
 * - a row the sweep already deleted: never. A sweeper whose storage delete
 *   outlived its lease (TRANSFER_CLEANUP_LEASE_MS, 5 min, measured from the
 *   start of its batch; the S3 client bounds each request by inactivity, not in
 *   total, and retries) can still land that delete after another sweeper marked
 *   the row deleted. So the thumbnail goes under a fresh key no sweep plans.
 * No row (a direct upload, or a key of another generation): yes.
 */
async function lockPlannedPreviewKeys(
  tx: DatabaseExecutor,
  backend: AttachmentArtifactOwnership["backend"],
  keys: readonly string[],
): Promise<"writable" | "swept"> {
  const planned = await tx.select().from(attachmentTransferArtifacts).where(and(
    eq(attachmentTransferArtifacts.backend, backend),
    inArray(attachmentTransferArtifacts.storageKey, [...keys]),
  )).for("update");
  if (planned.some((row) => row.state === "deleting")) throw new TransferSweepInProgress();
  return planned.some((row) => row.state === "deleted") ? "swept" : "writable";
}

/** Adopt the planned rows of these keys (locked by lockPlannedPreviewKeys in the same transaction). */
async function adoptPlannedPreviewKeys(
  tx: DatabaseExecutor,
  backend: AttachmentArtifactOwnership["backend"],
  artifactIds: ReadonlyMap<string, string>,
  keys: readonly string[],
  now: Date,
): Promise<void> {
  const planned = await tx.select().from(attachmentTransferArtifacts).where(and(
    eq(attachmentTransferArtifacts.backend, backend),
    inArray(attachmentTransferArtifacts.storageKey, [...keys]),
    eq(attachmentTransferArtifacts.state, "planned"),
  ));
  for (const row of planned) {
    const artifactId = artifactIds.get(attachmentArtifactIdentityKey({ backend, storageKey: row.storageKey }));
    if (!artifactId) throw new Error("Thumbnail artifact identity missing for a planned transfer key.");
    await tx.update(attachmentTransferArtifacts).set({ state: "adopted", adoptedArtifactId: artifactId, updatedAt: now })
      .where(and(
        eq(attachmentTransferArtifacts.intentId, row.intentId),
        eq(attachmentTransferArtifacts.role, row.role),
        eq(attachmentTransferArtifacts.state, "planned"),
      ));
  }
}

async function generate(
  deps: AttachmentThumbnailDeps,
  claim: AttachmentThumbnailClaim,
): Promise<AttachmentThumbnailOutcome> {
  const now = deps.now ?? currentDate;
  const db = getDb();
  const log = { source: claim.source.name, id: claim.id, attempt: claim.attempts };
  const writePrivate = shouldWritePrivateAttachmentThumbnails();
  const previewStorage = writePrivate ? deps.storage : deps.cdnStorage;
  const previewBackend = writePrivate ? ("attachment" as const) : ("cdn" as const);
  if (!previewStorage || claim.sizeBytes > ATTACHMENT_THUMBNAIL_MAX_SOURCE_BYTES) return settle(claim, "skipped", now());

  const [projection] = await db.select({ objectId: attachments.objectId, filename: attachments.filename }).from(attachments)
    .where(eq(attachments.id, claim.attachmentId)).limit(1);
  const objectId = projection?.objectId ?? null;
  const [object] = objectId
    ? await db.select().from(attachmentObjects).where(eq(attachmentObjects.id, objectId)).limit(1)
    : [];
  if (!projection || !object || object.lifecycleState !== "active" || object.thumbnailKey) return settle(claim, "skipped", now());

  let original: Buffer | "too_large";
  try {
    original = await readOriginal(deps.storage, claim.storageKey, deps.readTimeoutMs ?? ATTACHMENT_THUMBNAIL_READ_TIMEOUT_MS);
  } catch (err) {
    console.error("[attachment-thumbnail] original read failed", { ...log, errorClass: errorClassOf(err) });
    return retryLater(deps, claim, now());
  }
  if (original === "too_large") return settle(claim, "skipped", now());

  // What the bytes are, read the way the multipart route reads them: the
  // type the client declared is only a fallback when the bytes are no known
  // image. Stored on the object so it is served and previewed as what it is.
  const mimeType = normalizeUploadedMimeType(projection.filename, object.mimeType, original);
  if (mimeType !== object.mimeType) {
    // Like every write here, only while the lease is held and the object is
    // still the active, thumbnail-less one this run started from.
    const updated = await db.update(attachmentObjects).set({ mimeType }).where(and(
      eq(attachmentObjects.id, object.id),
      eq(attachmentObjects.lifecycleState, "active"),
      isNull(attachmentObjects.thumbnailKey),
      claim.source.leaseHeld(claim),
    )).returning({ id: attachmentObjects.id });
    if (updated.length === 0) return settle(claim, "skipped", now());
  }
  if (!canGenerateImagePreview(mimeType)) return settle(claim, "skipped", now());

  // Named after the projection, so a rerun writes the same object. With
  // private thumbnails that is the key a multipart upload planned for its
  // inline attempt (or its `retry` variant once the sweep deleted that one); a
  // public CDN key follows the generation configured now, and an inline key of
  // another generation is left to the transfer sweep.
  const generation = isPublicContentV2WriteConfigured() ? "v2" : "legacy";
  const isSvg = isSvgAttachmentMimeType(mimeType);
  const previewKeys = (variant?: AttachmentThumbnailKeyVariant) => {
    const thumbnailKey = writePrivate
      ? buildPrivateAttachmentThumbnailKey(claim.serverId, claim.attachmentId, variant)
      : buildAttachmentThumbnailKey(claim.serverId, claim.attachmentId, generation, variant);
    const svgRasterKey = isSvg ? buildSvgRasterTransferKey(thumbnailKey) : null;
    const ownerships: AttachmentArtifactOwnership[] = [
      { backend: previewBackend, storageKey: thumbnailKey, objectId: object.id, role: "thumbnail" },
      ...(svgRasterKey ? [{ backend: previewBackend, storageKey: svgRasterKey, objectId: object.id, role: "svg_raster_preview" as const }] : []),
    ];
    return { thumbnailKey, svgRasterKey, ownerships, writtenKeys: ownerships.map((ownership) => ownership.storageKey) };
  };
  let keys: ReturnType<typeof previewKeys>;

  let thumbnail: Buffer;
  let svgRaster: Buffer | null;
  try {
    const context = {
      attachmentId: claim.attachmentId,
      background: true,
      key: imageDecodeKey({ uploaderType: claim.uploaderType, uploaderId: claim.uploaderId, serverId: claim.serverId }),
    };
    thumbnail = await generateThumbnail(original, mimeType, context);
    svgRaster = isSvg ? await generateSvgRasterPreview(original, context) : null;
  } catch (err) {
    if (err instanceof AttachmentImageDecodeFailed) {
      // The bytes are the cause: the same bytes would fail again (or take the
      // decoder down again), so this is final on the first attempt. Over the
      // pixel cap, or not a format we decode, is a skip.
      return settle(claim, err.reason === "over_limit" || err.reason === "unsupported" ? "skipped" : "failed", now());
    }
    if (isImageDecodeQueueRefusal(err)) return requeueUntried(deps, claim, now());
    console.error("[attachment-thumbnail] image decoder unavailable", { ...log, errorClass: errorClassOf(err) });
    return retryLater(deps, claim, now());
  }

  try {
    // Owned before written: deleting the attachment deletes these keys, and a
    // crash between the write and the commit below leaves no orphan.
    keys = await db.transaction(async (tx) => {
      const at = now();
      const planned = previewKeys();
      // The planned keys stay locked to the commit: a sweep cannot claim them meanwhile.
      const chosen = await lockPlannedPreviewKeys(tx, previewBackend, planned.writtenKeys) === "swept" ? previewKeys("retry") : planned;
      const artifactIds = await ensureAttachmentArtifactOwnershipWithExecutor(tx, [], chosen.ownerships, at);
      if (chosen === planned) await adoptPlannedPreviewKeys(tx, previewBackend, artifactIds, planned.writtenKeys, at);
      return chosen;
    });
    if (keys.svgRasterKey && svgRaster) await previewStorage.put(keys.svgRasterKey, svgRaster, "image/webp");
    await previewStorage.put(keys.thumbnailKey, thumbnail, "image/webp");
  } catch (err) {
    if (err instanceof TransferSweepInProgress) return requeueUntried(deps, claim, now());
    console.error("[attachment-thumbnail] thumbnail write failed", { ...log, errorClass: errorClassOf(err) });
    return retryLater(deps, claim, now());
  }
  await deps.afterWrite?.();
  const { thumbnailKey, writtenKeys } = keys;

  const result = await db.transaction(async (tx) => {
    const at = now();
    // The attachment may have been deleted while generating: the GC could
    // have swept the (then absent) keys, so publishing now would orphan them.
    const [locked] = await tx.select({ lifecycleState: attachmentObjects.lifecycleState, thumbnailKey: attachmentObjects.thumbnailKey })
      .from(attachmentObjects).where(eq(attachmentObjects.id, object.id)).for("update");
    if (!locked || locked.lifecycleState !== "active" || locked.thumbnailKey) {
      // The same key already published (by a run this one raced) is not ours to delete.
      return { outcome: "gone" as const, written: locked?.thumbnailKey === thumbnailKey ? [] : writtenKeys };
    }
    if (!await claim.source.release(tx, claim, { state: "done" }, at)) return { outcome: "lost_lease" as const };
    await tx.update(attachmentStorageArtifacts).set({ availabilityState: "verified", updatedAt: at }).where(and(
      eq(attachmentStorageArtifacts.backend, previewBackend),
      inArray(attachmentStorageArtifacts.storageKey, writtenKeys),
    ));
    // The key lives on the object only; every projection of it reads it there.
    await tx.update(attachmentObjects).set({ thumbnailKey }).where(eq(attachmentObjects.id, object.id));
    const linked = await tx.selectDistinct({ messageId: attachments.messageId }).from(attachments)
      .where(and(eq(attachments.objectId, object.id), isNotNull(attachments.messageId)));
    const messageIds = linked.map((row) => row.messageId).filter((id): id is string => !!id);
    // RFC 082 §4.4: a client that was away swaps in the preview through sync
    // (one `message` change row per carrying message, in this transaction).
    for (const messageId of messageIds) await logMessageChangedById(tx, messageId);
    return { outcome: "done" as const, messageIds };
  });

  if (result.outcome === "gone") {
    await deleteQuietly(previewStorage, result.written);
    return settle(claim, "skipped", now());
  }
  if (result.outcome === "lost_lease") return "lost_lease";
  if (result.messageIds.length > 0 && deps.notifyMessagesUpdated) {
    await deps.notifyMessagesUpdated(result.messageIds).catch((err) => {
      console.error("[attachment-thumbnail] message update broadcast failed", { ...log, errorClass: errorClassOf(err) });
    });
  }
  return "done";
}

/** Generate one claimed row's thumbnail and count the outcome by source. */
export async function processAttachmentThumbnail(
  deps: AttachmentThumbnailDeps,
  claim: AttachmentThumbnailClaim,
): Promise<AttachmentThumbnailOutcome> {
  const outcome = await generate(deps, claim);
  if (outcome !== "lost_lease" && outcome !== "idle") {
    attachmentThumbnailRetriesTotal.inc({ source: claim.source.name, outcome });
  }
  return outcome;
}

/** Claim and process the next pending thumbnail of the first source that has one, if any. */
export async function processNextAttachmentThumbnail(
  deps: AttachmentThumbnailDeps,
  sources: readonly AttachmentThumbnailSource[],
): Promise<AttachmentThumbnailOutcome> {
  const now = (deps.now ?? currentDate)();
  for (const source of sources) {
    const claim = await source.claimNext(now);
    if (claim) return processAttachmentThumbnail(deps, claim);
  }
  return "idle";
}

export type AttachmentThumbnailWorker = Readonly<{
  /** Wake the worker (after an upload completes); returns at once. */
  kick: () => void;
  stop: () => void;
}>;

/**
 * Drains pending thumbnails of every source at most `concurrency` at a time,
 * on a kick and on an interval (which also resumes work a restart or an
 * expired lease left). Each run starts from the next source in turn, so a
 * backlog in one does not starve the other.
 */
export function startAttachmentThumbnailWorker(
  deps: AttachmentThumbnailDeps,
  sources: readonly AttachmentThumbnailSource[],
  opts: { concurrency?: number; intervalMs?: number; tracer?: Tracer } = {},
): AttachmentThumbnailWorker {
  const concurrency = Math.max(1, Math.trunc(opts.concurrency ?? ATTACHMENT_THUMBNAIL_CONCURRENCY));
  const tracer = opts.tracer ?? noopTracer;
  let running = 0;
  let turn = 0;
  let stopped = false;
  const ready = primaryJobReady();
  const drainOne = (): void => {
    if (!ready()) return;
    if (stopped || running >= concurrency || sources.length === 0) return;
    running += 1;
    const first = turn % sources.length;
    turn += 1;
    const ordered = [...sources.slice(first), ...sources.slice(0, first)];
    withTraceRoot(
      tracer,
      "server.attachment_thumbnail.process",
      { surface: "server", kind: "internal" },
      () => processNextAttachmentThumbnail(deps, ordered),
      "server.attachment_thumbnail.error",
    ).then((outcome) => {
      running -= 1;
      // A busy decoder is busy for the next one too: that waits for the next
      // interval or kick, rather than reading every pending original for nothing.
      if (outcome !== "idle" && outcome !== "busy") drainOne();
    }, (err) => {
      // A DB or storage outage: wait for the next interval instead of spinning.
      running -= 1;
      console.error("[attachment-thumbnail] worker run failed", { errorClass: errorClassOf(err) });
    });
  };
  const kick = () => {
    for (let slot = 0; slot < concurrency; slot += 1) drainOne();
  };
  kick();
  const timer = setClockInterval(kick, opts.intervalMs ?? DEFAULT_INTERVAL_MS);
  if (typeof timer === "object" && timer && "unref" in timer && typeof timer.unref === "function") timer.unref();
  return {
    kick,
    stop: () => {
      stopped = true;
      clearClockInterval(timer);
    },
  };
}
