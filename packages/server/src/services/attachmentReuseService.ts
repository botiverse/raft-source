import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { stickerRefusal, type StickerRefusalCode } from "@botiverse/raft-shared/src/attachmentPresentation";
import { getDb } from "../db/index";
import { attachmentObjects, attachments } from "../db/schema";
import { createIdempotentPendingAttachmentProjectionForExistingObjectWithExecutor } from "./attachmentProjectionWriterService";
import type { ResolvedAttachment } from "./attachmentRecord";
import { withAttachmentObjectMetadata } from "./attachmentRecord";
import { fillStickerCandidateDimensions } from "./stickerDimensionsService";

/**
 * Send an already-stored sticker again without uploading it
 * (#proj-mobile:#667, `POST /api/attachments/{attachmentId}/reuse`).
 *
 * The caller has already been checked by the route: it can read the source
 * attachment now (the download route's check) and may post files in the
 * target channel (the upload route's checks). This makes a new pending
 * attachment in that channel on the source's stored object, through the one
 * projection writer for existing objects: a pending upload reservation holds
 * the bytes (attachment_object_holds) until the send's link hands the hold to
 * the new attachment, so the object is never collectable while the link
 * exists. No bytes are copied and no quota is charged (the object's charge
 * row is the original upload's).
 *
 * v1 reuses only files that pass the sticker rules; any other file is refused.
 */
export type AttachmentReuseResult =
  | { ok: true; attachment: ResolvedAttachment }
  | { ok: false; refusal: "not_found" | "idempotency_conflict" }
  | { ok: false; refusal: StickerRefusalCode };

/**
 * The new attachment's id, fixed by who asked and their clientRequestId, so a
 * retry finds the attachment the first request made. A v8 (custom) UUID.
 */
export function reusedAttachmentId(serverId: string, userId: string, clientRequestId: string): string {
  const hex = createHash("sha256")
    .update(`attachment-reuse\0${serverId}\0${userId}\0${clientRequestId.toLowerCase()}`)
    .digest("hex");
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function reuseStickerAttachment(input: Readonly<{
  serverId: string;
  userId: string;
  /** The readable source, as the route's access check resolved it. */
  source: Pick<ResolvedAttachment, "id" | "objectId" | "filename">;
  channelId: string;
  clientRequestId: string;
}>): Promise<AttachmentReuseResult> {
  const id = reusedAttachmentId(input.serverId, input.userId, input.clientRequestId);

  // A retry: the attachment the first request made, whatever has happened to
  // it since (sent, or its reservation expired); any other source or channel
  // under the same clientRequestId is a conflict.
  const [existing] = await getDb().select({ projection: attachments, object: attachmentObjects })
    .from(attachments)
    .innerJoin(attachmentObjects, eq(attachmentObjects.id, attachments.objectId))
    .where(eq(attachments.id, id))
    .limit(1);
  if (existing) {
    const same = existing.projection.objectId === input.source.objectId
      && existing.projection.channelId === input.channelId
      && existing.projection.uploaderType === "user"
      && existing.projection.uploaderId === input.userId;
    return same
      ? { ok: true, attachment: withAttachmentObjectMetadata(existing.projection, existing.object) }
      : { ok: false, refusal: "idempotency_conflict" };
  }

  await fillStickerCandidateDimensions([input.source.id]);
  const [object] = await getDb().select().from(attachmentObjects)
    .where(eq(attachmentObjects.id, input.source.objectId)).limit(1);
  // Only this server's own stored files: the projection writer reuses an
  // object only on its origin server (a joint channel's file from another
  // server is not reusable in v1).
  if (!object || object.lifecycleState !== "active" || object.originServerId !== input.serverId) {
    return { ok: false, refusal: "not_found" };
  }
  const refusal = stickerRefusal(object);
  if (refusal) return { ok: false, refusal };

  try {
    const attachment = await getDb().transaction((tx) =>
      createIdempotentPendingAttachmentProjectionForExistingObjectWithExecutor(tx, {
        id,
        objectId: object.id,
        serverId: input.serverId,
        channelId: input.channelId,
        uploaderId: input.userId,
        uploaderType: "user",
        filename: input.source.filename,
        mimeType: object.mimeType,
        sizeBytes: object.sizeBytes,
        contentHash: object.contentHash,
      }));
    return { ok: true, attachment };
  } catch (err) {
    // The object stopped being active between the read and the lock (the
    // writer refuses it), or a concurrent retry won with other inputs.
    const [raced] = await getDb().select({ objectId: attachments.objectId, channelId: attachments.channelId, uploaderId: attachments.uploaderId })
      .from(attachments).where(eq(attachments.id, id)).limit(1);
    if (raced) {
      return raced.objectId === object.id && raced.channelId === input.channelId && raced.uploaderId === input.userId
        ? reuseStickerAttachment(input)
        : { ok: false, refusal: "idempotency_conflict" };
    }
    const [current] = await getDb().select({ lifecycleState: attachmentObjects.lifecycleState })
      .from(attachmentObjects).where(eq(attachmentObjects.id, object.id)).limit(1);
    if (current?.lifecycleState !== "active") return { ok: false, refusal: "not_found" };
    throw err;
  }
}
