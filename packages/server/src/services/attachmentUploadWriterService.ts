import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { currentDate } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import type { AttachmentUploaderType } from "../db/schema";
import { createPendingAttachmentProjectionWithExecutor } from "./attachmentProjectionWriterService";
import type { ResolvedAttachment } from "./attachmentRecord";
import {
  buildAttachmentTransferArtifactPlan,
  buildSvgRasterTransferKey,
  createAttachmentTransferIntentWithExecutor,
  terminalizeAttachmentTransferIntent,
} from "./attachmentTransferIntentService";
import { withFileUploadQuota } from "./fileUploadQuotaService";
import {
  buildAttachmentThumbnailKey,
  buildLegacyServerAttachmentStorageKey,
  buildPrivateAttachmentThumbnailKey,
  buildServerAttachmentStorageKey,
  canWriteDedicatedAttachmentKeys,
  isPublicContentV2WriteConfigured,
  isStorageTimeoutError,
  type StorageBackend,
} from "./storageService";
import { shouldWritePrivateAttachmentThumbnails } from "./mediaSignedUrlService";
import { imageDecodeKey, type ImageDecodeKey } from "./attachmentImageDecode/decodeScheduler";
import { AttachmentImageDecodeFailed } from "./attachmentImageDecode/nativeThumbnail";
import {
  enqueueAttachmentThumbnailJobWithExecutor,
  isAttachmentThumbnailRetryEnabled,
} from "./attachmentThumbnailJobService";
import { ATTACHMENT_THUMBNAIL_MAX_SOURCE_BYTES } from "./attachmentUploadPolicy";

export const ATTACHMENT_TRANSFER_INTENT_TTL_MS = 15 * 60 * 1000;

export type AttachmentUploadBuffer = Readonly<{
  buffer: Buffer;
  filename: string;
  mimeType: string;
}>;

/**
 * One file to store, wherever its bytes are (a spooled multipart upload on
 * disk, or a buffer). Size and sha256 are known before the first write: the
 * quota and the transfer manifest are settled on them.
 */
export type AttachmentUploadSource = Readonly<{
  filename: string;
  mimeType: string;
  sizeBytes: number;
  /** sha256 (hex) of exactly the bytes openStream yields. */
  contentHash: string;
  /**
   * A fresh stream of the bytes, for the storage write. The source is open
   * when this resolves: a missing file rejects here instead of erroring on a
   * stream nobody listens to yet.
   */
  openStream: () => Promise<Readable>;
  /** The bytes whole: read only for an inline preview, at most ATTACHMENT_INLINE_PREVIEW_MAX_SOURCE_BYTES. */
  readBytes: () => Promise<Buffer>;
  /** Set when the bytes are already in memory: written as they are, not streamed. */
  buffer?: Buffer;
}>;

/**
 * The largest original an upload makes its thumbnail from inline (and so
 * reads into memory), the same cap as the background thumbnail worker's
 * (attachmentThumbnailWorkerService): a larger image is stored without one.
 */
export const ATTACHMENT_INLINE_PREVIEW_MAX_SOURCE_BYTES = ATTACHMENT_THUMBNAIL_MAX_SOURCE_BYTES;

export type AttachmentPreviewContext = Readonly<{ attachmentId: string; key: ImageDecodeKey }>;

export type AttachmentPreviewWriter = Readonly<{
  canGenerate: (mimeType: string) => boolean;
  /**
   * Made by a native decode process; the attachment id is for its
   * crash/timeout log, the key is the uploader the fair decode scheduler
   * queues the job under (imageDecodeKey).
   */
  generateThumbnail: (buffer: Buffer, mimeType: string, context: AttachmentPreviewContext) => Promise<Buffer>;
  isSvg: (mimeType: string) => boolean;
  generateSvgRasterPreview: (buffer: Buffer, context: AttachmentPreviewContext) => Promise<Buffer>;
}>;

type UploadAttachmentsInput<File> = Readonly<{
  serverId: string;
  channelId: string;
  uploaderId: string;
  uploaderType: AttachmentUploaderType;
  files: readonly File[];
  storage: StorageBackend;
  cdnStorage: StorageBackend | null;
  preview: AttachmentPreviewWriter;
  now?: Date;
}>;

export type UploadAttachmentBuffersInput = UploadAttachmentsInput<AttachmentUploadBuffer>;
export type UploadAttachmentSourcesInput = UploadAttachmentsInput<AttachmentUploadSource>;

/**
 * What became of an upload's inline preview: written under its planned key,
 * worth retrying later (the decoder was busy or could not run, or a write
 * failed), or final (the bytes' fault, or no preview for this file).
 */
type PreviewWrite = Readonly<{ key: string }> | Readonly<{ retry: true }> | Readonly<{ final: true }>;

type PlannedUpload = Readonly<{
  transferIntentId: string;
  id: string;
  objectId: string;
  storageKey: string;
  plannedThumbnailKey: string | null;
  file: AttachmentUploadSource;
}>;

async function terminalizeAll(intents: readonly PlannedUpload[], reason: string): Promise<void> {
  await Promise.all(intents.map((intent) => terminalizeAttachmentTransferIntent(
    intent.transferIntentId,
    "failed",
    reason,
  ).catch(() => null)));
}

/** A buffer as an upload source: the same bytes, hash and size. */
export function bufferUploadSource(file: AttachmentUploadBuffer): AttachmentUploadSource {
  return {
    filename: file.filename,
    mimeType: file.mimeType,
    sizeBytes: file.buffer.length,
    contentHash: createHash("sha256").update(file.buffer).digest("hex"),
    openStream: async () => Readable.from([file.buffer]),
    readBytes: async () => file.buffer,
    buffer: file.buffer,
  };
}

/** Attempts at a streamed original, the S3 SDK's own default for a buffer PUT. */
const STREAMED_PUT_MAX_ATTEMPTS = 3;

/** Connection failures worth sending a streamed PUT again for. */
const RETRYABLE_NETWORK_ERROR_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND"]);

/**
 * Whether a failed streamed PUT is worth sending again. The S3 SDK retries a
 * buffer body itself but never a stream (it cannot rewind one), so the writer
 * reopens the source and retries what the SDK would have: a server error,
 * throttling or a dropped connection. Not a refusal (4xx), a timeout (the
 * request already used its whole deadline) or a local failure (the source
 * file is gone, a length mismatch).
 */
function isRetryableStreamedPutError(error: unknown): boolean {
  if (isStorageTimeoutError(error)) return false;
  const failure = error as { $metadata?: { httpStatusCode?: number }; code?: unknown; name?: unknown } | null;
  const status = failure?.$metadata?.httpStatusCode;
  if (typeof status === "number") return status >= 500 || status === 429;
  return (typeof failure?.code === "string" && RETRYABLE_NETWORK_ERROR_CODES.has(failure.code))
    || failure?.name === "TimeoutError";
}

/** The pause before streamed PUT attempt `attempt + 1`: exponential with full jitter, as the SDK's own. */
function streamedPutBackoffMs(attempt: number): number {
  return Math.random() * 100 * 2 ** attempt;
}

/** Write an original: streamed where the backend takes a stream of known length, else as one buffer. */
async function putOriginal(storage: StorageBackend, key: string, file: AttachmentUploadSource): Promise<void> {
  if (!file.buffer && storage.putStream) {
    for (let attempt = 1; ; attempt++) {
      const body = await file.openStream();
      try {
        await storage.putStream(key, body, file.mimeType, file.sizeBytes);
        return;
      } catch (error) {
        body.destroy();
        if (attempt >= STREAMED_PUT_MAX_ATTEMPTS || !isRetryableStreamedPutError(error)) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, streamedPutBackoffMs(attempt)));
    }
  }
  if (!file.buffer) {
    // Both storage backends stream; one without it reads the whole file here.
    console.warn("[attachments] storage has no putStream: writing an upload as one buffer", { sizeBytes: file.sizeBytes });
  }
  await storage.put(key, file.buffer ?? await file.readBytes(), file.mimeType);
}

/** Common server-buffer upload writer: uploadAttachmentSources over in-memory files. */
export function uploadAttachmentBuffers(
  input: UploadAttachmentBuffersInput,
): Promise<ResolvedAttachment[]> {
  return uploadAttachmentSources({ ...input, files: input.files.map(bufferUploadSource) });
}

/**
 * Common server-mediated upload writer (web and agent multipart uploads).
 * Every key is committed to the transfer manifest before the first PUT;
 * publication adopts only successfully written previews and leaves every
 * other planned key as an idempotent cleanup duty. Originals are streamed to
 * storage; only an image small enough for an inline preview is read whole.
 */
export async function uploadAttachmentSources(
  input: UploadAttachmentSourcesInput,
): Promise<ResolvedAttachment[]> {
  const requestedBytes = input.files.reduce((total, file) => total + file.sizeBytes, 0);
  const now = input.now ?? currentDate();
  const expiresAt = new Date(now.getTime() + ATTACHMENT_TRANSFER_INTENT_TTL_MS);
  let planned: PlannedUpload[] = [];

  return withFileUploadQuota(input.serverId, requestedBytes, async () => {
    const writePrivateThumbnails = shouldWritePrivateAttachmentThumbnails();
    const previewStorage = writePrivateThumbnails ? input.storage : input.cdnStorage;
    // Public previews switch generation independently of originals. Missing
    // public-content bucket or domain config keeps fresh writes on legacy keys,
    // so no content/v2 key is persisted without a place to store and serve it.
    const thumbnailGeneration = input.cdnStorage
      && isPublicContentV2WriteConfigured()
      ? "v2"
      : "legacy";
    // attachments/v2/ only where the dedicated attachment bucket exists.
    const dedicatedKeys = canWriteDedicatedAttachmentKeys();
    planned = input.files.map((file) => {
      const id = randomUUID();
      const transferIntentId = randomUUID();
      const objectId = randomUUID();
      const extension = path.extname(file.filename).toLowerCase();
      const storageKey = dedicatedKeys
        ? buildServerAttachmentStorageKey(input.serverId, id, objectId, extension)
        : buildLegacyServerAttachmentStorageKey(input.serverId, id, extension);
      const plannedThumbnailKey = previewStorage
        && input.preview.canGenerate(file.mimeType)
        && file.sizeBytes <= ATTACHMENT_INLINE_PREVIEW_MAX_SOURCE_BYTES
        ? (writePrivateThumbnails
          ? buildPrivateAttachmentThumbnailKey(input.serverId, id)
          : buildAttachmentThumbnailKey(input.serverId, id, thumbnailGeneration))
        : null;
      return { transferIntentId, id, objectId, storageKey, plannedThumbnailKey, file };
    });

    await getDb().transaction(async (tx) => {
      for (const item of planned) {
        await createAttachmentTransferIntentWithExecutor(tx, {
          id: item.transferIntentId,
          reservationId: item.id,
          objectId: item.objectId,
          serverId: input.serverId,
          channelId: input.channelId,
          uploaderId: input.uploaderId,
          uploaderType: input.uploaderType,
          filename: item.file.filename,
          mimeType: item.file.mimeType,
          declaredSizeBytes: item.file.sizeBytes,
          expiresAt,
          artifacts: buildAttachmentTransferArtifactPlan({
            storageKey: item.storageKey,
            thumbnailKey: item.plannedThumbnailKey,
            mimeType: item.file.mimeType,
          }),
        }, now);
      }
    });

    // One uploader's files queue behind each other, not in front of everyone else's.
    const decodeKey = imageDecodeKey({ uploaderType: input.uploaderType, uploaderId: input.uploaderId, serverId: input.serverId });
    async function writePreview(item: PlannedUpload): Promise<PreviewWrite> {
      if (!previewStorage || !item.plannedThumbnailKey) return { final: true };
      try {
        const context = { attachmentId: item.id, key: decodeKey };
        // Only a file under ATTACHMENT_INLINE_PREVIEW_MAX_SOURCE_BYTES has a planned preview key.
        const bytes = await item.file.readBytes();
        const thumbnail = await input.preview.generateThumbnail(bytes, item.file.mimeType, context);
        if (input.preview.isSvg(item.file.mimeType)) {
          const raster = await input.preview.generateSvgRasterPreview(bytes, context);
          await previewStorage.put(
            buildSvgRasterTransferKey(item.plannedThumbnailKey),
            raster,
            "image/webp",
          );
        }
        await previewStorage.put(item.plannedThumbnailKey, thumbnail, "image/webp");
        return { key: item.plannedThumbnailKey };
      } catch (error) {
        // No thumbnail now (the decoder logged and counted why). The original
        // remains publishable. Every preview key was already planned, so
        // partial writes are swept instead of becoming blobs with no durable
        // owner. The bytes' fault is final; a busy or unrunnable decoder, or
        // a failed write, may be retried later (attachmentThumbnailJobService.ts).
        return error instanceof AttachmentImageDecodeFailed ? { final: true } : { retry: true };
      }
    }

    try {
      const writeResults = await Promise.allSettled(planned.map(async (item) => {
        // The original and its preview are written side by side: both keys
        // are already in the transfer manifest, so a preview written beside
        // an original that then fails is swept like any other planned key.
        // Back to back they cost two storage round trips per image.
        // Both settle before the item does: if the original fails, cleanup
        // (which may sweep the planned preview keys for good) must not start
        // while the preview PUT is still in flight, or that PUT lands after
        // the sweep and leaves an unowned preview object behind.
        const [originalWrite, previewWrite] = await Promise.allSettled([
          putOriginal(input.storage, item.storageKey, item.file),
          writePreview(item),
        ]);
        if (originalWrite.status === "rejected") throw originalWrite.reason;
        // writePreview catches everything, so it does not reject.
        const preview: PreviewWrite = previewWrite.status === "fulfilled" ? previewWrite.value : { retry: true };
        return { ...item, preview };
      }));
      const failedWrite = writeResults.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (failedWrite) throw failedWrite.reason;
      const written = writeResults.map((result) => {
        if (result.status !== "fulfilled") throw result.reason;
        return result.value;
      });

      const retryThumbnails = isAttachmentThumbnailRetryEnabled();
      return await getDb().transaction(async (tx) => {
        const rows = [];
        for (const item of written) {
          const thumbnailKey = "key" in item.preview ? item.preview.key : null;
          rows.push(await createPendingAttachmentProjectionWithExecutor(tx, {
            id: item.id,
            objectId: item.objectId,
            transferIntentId: item.transferIntentId,
            serverId: input.serverId,
            channelId: input.channelId,
            uploaderId: input.uploaderId,
            uploaderType: input.uploaderType,
            filename: item.file.filename,
            mimeType: item.file.mimeType,
            sizeBytes: item.file.sizeBytes,
            storageKey: item.storageKey,
            thumbnailKey,
            // Every server-mediated upload (people and agents alike) records
            // the sha256 of the bytes it stored, counted as they streamed in:
            // a later agent migration checks "this file is already on Raft"
            // against it (#wg-agent-migration:#32).
            contentHash: item.file.contentHash,
          }, now));
          // Committed or rolled back with the attachment it is for.
          if ("retry" in item.preview && retryThumbnails) {
            await enqueueAttachmentThumbnailJobWithExecutor(tx, {
              objectId: item.objectId,
              attachmentId: item.id,
              serverId: input.serverId,
              uploaderType: input.uploaderType,
              uploaderId: input.uploaderId,
              storageKey: item.storageKey,
              sizeBytes: item.file.sizeBytes,
            }, now);
          }
        }
        return rows;
      });
    } catch (error) {
      await terminalizeAll(planned, "Attachment transfer did not publish.");
      throw error;
    }
  }, now);
}
