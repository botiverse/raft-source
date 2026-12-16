import { and, eq, inArray, isNull, lte, or } from "drizzle-orm";
import {
  IMAGE_HEADER_BYTES,
  STICKER_LIMITS,
  readImageHeaderDimensions,
} from "@botiverse/raft-shared/src/attachmentPresentation";
import { getDb } from "../db/index";
import { attachmentObjects, attachments } from "../db/schema";
import { getStorage, type StorageBackend } from "./storageService";

/**
 * No upload path records an image's width and height (attachment_objects
 * width/height are NULL for every upload), but the sticker rules need the
 * stored long edge (#proj-mobile:#667). Before a sticker send or reuse opens
 * its transaction, this reads the first `IMAGE_HEADER_BYTES` of each named
 * sticker candidate's file, parses its PNG/WebP header, and records the size
 * on the object where both are still NULL. Only objects that could pass the
 * other sticker rules (type, byte cap) are read. A file whose header can't
 * be read or parsed is left unknown, and the sticker check refuses it.
 *
 * Storage I/O stays outside the send's transaction; the write is idempotent
 * (`WHERE width IS NULL AND height IS NULL`) and only fills facts the bytes
 * already fix, so racing callers write the same values.
 */
export async function fillStickerCandidateDimensions(
  projectionIds: readonly string[],
  /** A send names only its own uploads: read no one else's file for it. */
  scope: Readonly<{ uploaderId?: string }> = {},
  storage: Pick<StorageBackend, "readRange"> | null = getStorage(),
): Promise<void> {
  if (projectionIds.length === 0 || !storage?.readRange) return;
  const readRange = storage.readRange.bind(storage);
  const candidates = await getDb()
    .selectDistinct({
      id: attachmentObjects.id,
      storageKey: attachmentObjects.storageKey,
      sizeBytes: attachmentObjects.sizeBytes,
    })
    .from(attachments)
    .innerJoin(attachmentObjects, eq(attachmentObjects.id, attachments.objectId))
    .where(and(
      inArray(attachments.id, [...new Set(projectionIds)]),
      scope.uploaderId === undefined ? undefined : eq(attachments.uploaderId, scope.uploaderId),
      eq(attachmentObjects.lifecycleState, "active"),
      inArray(attachmentObjects.mimeType, [...STICKER_LIMITS.mimeTypes]),
      lte(attachmentObjects.sizeBytes, STICKER_LIMITS.maxBytes),
      or(isNull(attachmentObjects.width), isNull(attachmentObjects.height)),
    ));
  // fanout-ok: one send's sticker attachments (or one reuse source), each a header read and at most one update.
  await Promise.all(candidates.map(async (object) => {
    if (object.sizeBytes <= 0) return;
    let header: Uint8Array;
    try {
      header = await readRange(object.storageKey, 0, Math.min(object.sizeBytes, IMAGE_HEADER_BYTES) - 1);
    } catch (err) {
      console.warn("[Stickers] Could not read a sticker candidate's header", { objectId: object.id }, err);
      return;
    }
    const dimensions = readImageHeaderDimensions(header);
    if (!dimensions) return;
    await getDb()
      .update(attachmentObjects)
      .set({ width: dimensions.width, height: dimensions.height })
      .where(and(
        eq(attachmentObjects.id, object.id),
        isNull(attachmentObjects.width),
        isNull(attachmentObjects.height),
      ));
  }));
}
