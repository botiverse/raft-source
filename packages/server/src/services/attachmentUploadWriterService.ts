import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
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
  type StorageBackend,
} from "./storageService";
import { shouldWritePrivateAttachmentThumbnails } from "./mediaSignedUrlService";

export const ATTACHMENT_TRANSFER_INTENT_TTL_MS = 15 * 60 * 1000;

export type AttachmentUploadBuffer = Readonly<{
  buffer: Buffer;
  filename: string;
  mimeType: string;
}>;

export type AttachmentPreviewWriter = Readonly<{
  canGenerate: (mimeType: string) => boolean;
  /** Made by a native decode process; the attachment id is for its crash/timeout log. */
  generateThumbnail: (buffer: Buffer, mimeType: string, context: { attachmentId: string }) => Promise<Buffer>;
  isSvg: (mimeType: string) => boolean;
  generateSvgRasterPreview: (buffer: Buffer, context: { attachmentId: string }) => Promise<Buffer>;
}>;

export type UploadAttachmentBuffersInput = Readonly<{
  serverId: string;
  channelId: string;
  uploaderId: string;
  uploaderType: AttachmentUploaderType;
  files: readonly AttachmentUploadBuffer[];
  storage: StorageBackend;
  cdnStorage: StorageBackend | null;
  preview: AttachmentPreviewWriter;
  now?: Date;
}>;

type PlannedUpload = Readonly<{
  transferIntentId: string;
  id: string;
  objectId: string;
  storageKey: string;
  plannedThumbnailKey: string | null;
  file: AttachmentUploadBuffer;
}>;

async function terminalizeAll(intents: readonly PlannedUpload[], reason: string): Promise<void> {
  await Promise.all(intents.map((intent) => terminalizeAttachmentTransferIntent(
    intent.transferIntentId,
    "failed",
    reason,
  ).catch(() => null)));
}

/**
 * Common server-buffer upload writer. Every key is committed to the transfer
 * manifest before the first PUT; publication adopts only successfully written
 * previews and leaves every other planned key as an idempotent cleanup duty.
 */
export async function uploadAttachmentBuffers(
  input: UploadAttachmentBuffersInput,
): Promise<ResolvedAttachment[]> {
  const requestedBytes = input.files.reduce((total, file) => total + file.buffer.length, 0);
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
      const plannedThumbnailKey = previewStorage && input.preview.canGenerate(file.mimeType)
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
          declaredSizeBytes: item.file.buffer.length,
          expiresAt,
          artifacts: buildAttachmentTransferArtifactPlan({
            storageKey: item.storageKey,
            thumbnailKey: item.plannedThumbnailKey,
            mimeType: item.file.mimeType,
          }),
        }, now);
      }
    });

    async function writePreview(item: PlannedUpload): Promise<string | null> {
      let thumbnailKey: string | null = null;
      if (previewStorage && item.plannedThumbnailKey) {
        try {
          const thumbnail = await input.preview.generateThumbnail(item.file.buffer, item.file.mimeType, { attachmentId: item.id });
          if (input.preview.isSvg(item.file.mimeType)) {
            const raster = await input.preview.generateSvgRasterPreview(item.file.buffer, { attachmentId: item.id });
            await previewStorage.put(
              buildSvgRasterTransferKey(item.plannedThumbnailKey),
              raster,
              "image/webp",
            );
          }
          await previewStorage.put(item.plannedThumbnailKey, thumbnail, "image/webp");
          thumbnailKey = item.plannedThumbnailKey;
        } catch {
          // No thumbnail (the decoder refused the bytes, crashed, timed out
          // or was busy; it logged and counted that). The original remains publishable. Every preview key was already
          // planned, so partial writes are swept instead of becoming blobs
          // with no durable owner.
        }
      }
      return thumbnailKey;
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
          input.storage.put(item.storageKey, item.file.buffer, item.file.mimeType),
          writePreview(item),
        ]);
        if (originalWrite.status === "rejected") throw originalWrite.reason;
        const thumbnailKey = previewWrite.status === "fulfilled" ? previewWrite.value : null;
        return { ...item, thumbnailKey };
      }));
      const failedWrite = writeResults.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (failedWrite) throw failedWrite.reason;
      const written = writeResults.map((result) => {
        if (result.status !== "fulfilled") throw result.reason;
        return result.value;
      });

      return await getDb().transaction(async (tx) => {
        const rows = [];
        for (const item of written) {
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
            sizeBytes: item.file.buffer.length,
            storageKey: item.storageKey,
            thumbnailKey: item.thumbnailKey,
            // Every buffer upload (people and agents alike) records the
            // sha256 of the bytes it stored: a later agent migration checks
            // "this file is already on Raft" against it (#wg-agent-migration:#32).
            contentHash: createHash("sha256").update(item.file.buffer).digest("hex"),
          }, now));
        }
        return rows;
      });
    } catch (error) {
      await terminalizeAll(planned, "Attachment transfer did not publish.");
      throw error;
    }
  }, now);
}
