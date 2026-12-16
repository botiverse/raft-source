import { and, eq, exists, gte, isNull, lt, or, sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { attachmentUploadSessions } from "../db/schema";
import {
  ATTACHMENT_THUMBNAIL_LEASE_MS,
  ATTACHMENT_THUMBNAIL_MAX_ATTEMPTS,
  type AttachmentThumbnailClaim,
  type AttachmentThumbnailSource,
} from "./attachmentThumbnailWorkerService";

// Direct uploads (upload sessions) go straight to object storage, so unlike the
// multipart path no thumbnail is written while uploading (task #57). The
// thumbnail worker (attachmentThumbnailWorkerService.ts) makes it after
// completion, never in the completing request; this is where it finds them:
// the session row's thumbnail state, attempts and lease.

const pending = sql`${attachmentUploadSessions.thumbnailState} = 'pending'`;
const leaseFree = (now: Date) => or(
  isNull(attachmentUploadSessions.thumbnailLeaseExpiresAt),
  lt(attachmentUploadSessions.thumbnailLeaseExpiresAt, now),
);

/** Only the holder of the claimed lease may write the outcome. */
const heldBy = (claim: AttachmentThumbnailClaim) => and(
  eq(attachmentUploadSessions.id, claim.id),
  eq(attachmentUploadSessions.thumbnailLeaseExpiresAt, claim.leaseExpiresAt),
);

async function claimNext(now: Date): Promise<AttachmentThumbnailClaim | null> {
  const db = getDb();
  await db.update(attachmentUploadSessions).set({
    thumbnailState: "failed",
    thumbnailLeaseExpiresAt: null,
    updatedAt: now,
  }).where(and(
    pending,
    leaseFree(now),
    // No pending horizon here (ATTACHMENT_THUMBNAIL_PENDING_HORIZON_MS is the
    // multipart jobs' only): a direct upload keeps its pre-#75 behaviour.
    gte(attachmentUploadSessions.thumbnailAttempts, ATTACHMENT_THUMBNAIL_MAX_ATTEMPTS),
  ));
  const leaseExpiresAt = new Date(now.getTime() + ATTACHMENT_THUMBNAIL_LEASE_MS);
  const rows = await db.update(attachmentUploadSessions).set({
    thumbnailLeaseExpiresAt: leaseExpiresAt,
    thumbnailAttempts: sql`${attachmentUploadSessions.thumbnailAttempts} + 1`,
    updatedAt: now,
  }).where(eq(attachmentUploadSessions.id, sql`(
    SELECT ${attachmentUploadSessions.id} FROM ${attachmentUploadSessions}
    WHERE ${pending}
      AND (${attachmentUploadSessions.thumbnailLeaseExpiresAt} IS NULL
        OR ${attachmentUploadSessions.thumbnailLeaseExpiresAt} < ${now})
      AND ${attachmentUploadSessions.thumbnailAttempts} < ${ATTACHMENT_THUMBNAIL_MAX_ATTEMPTS}
    ORDER BY ${attachmentUploadSessions.completedAt}
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )`)).returning();
  const row = rows[0];
  if (!row) return null;
  return {
    source: directUploadThumbnailSource,
    id: row.id,
    attachmentId: row.attachmentId,
    serverId: row.serverId,
    uploaderType: row.uploaderType,
    uploaderId: row.uploaderId,
    storageKey: row.storageKey,
    sizeBytes: row.verifiedSizeBytes ?? row.declaredSizeBytes,
    attempts: row.thumbnailAttempts,
    leaseExpiresAt,
  };
}

export const directUploadThumbnailSource: AttachmentThumbnailSource = {
  name: "direct",
  claimNext,
  release: async (executor, claim, change, now) => {
    const rows = await executor.update(attachmentUploadSessions).set("state" in change
      ? { thumbnailState: change.state, thumbnailLeaseExpiresAt: null, updatedAt: now }
      : {
        thumbnailLeaseExpiresAt: change.retryAt,
        ...(change.refundAttempt ? { thumbnailAttempts: sql`${attachmentUploadSessions.thumbnailAttempts} - 1` } : {}),
        updatedAt: now,
      }).where(heldBy(claim)).returning({ id: attachmentUploadSessions.id });
    return rows.length > 0;
  },
  leaseHeld: (claim) => exists(getDb().select({ id: attachmentUploadSessions.id }).from(attachmentUploadSessions).where(heldBy(claim))),
};
