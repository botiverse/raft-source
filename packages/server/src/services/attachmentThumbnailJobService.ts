import { and, eq, exists, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { currentDate } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { attachmentThumbnailJobs, type AttachmentUploaderType } from "../db/schema";
import {
  ATTACHMENT_THUMBNAIL_LEASE_MS,
  ATTACHMENT_THUMBNAIL_MAX_ATTEMPTS,
  ATTACHMENT_THUMBNAIL_PENDING_HORIZON_MS,
  type AttachmentThumbnailClaim,
  type AttachmentThumbnailSource,
} from "./attachmentThumbnailWorkerService";

// A multipart upload's thumbnail made again (#raft-architecture:#75 §3.4).
// The upload request tries it inline first; when the decoder was too busy or
// could not run (AttachmentImageDecodeUnavailable, or a failed preview write),
// the upload writer records a job here in the transaction that creates the
// attachment, so the job commits or rolls back with it. The thumbnail worker
// (attachmentThumbnailWorkerService.ts) makes it like a direct upload's: same
// guards, same attempt and delay rules. When the bytes were at fault
// (AttachmentImageDecodeFailed) nothing is recorded: the same bytes would fail
// again.
//
// Behind SLOCK_ATTACHMENT_THUMBNAIL_RETRY=1 (off by default): read on first
// use, after the server loaded its environment; a restart applies a change.
// Off, no job is written (the worker still drains rows written while it was on).

/** Settled done and skipped jobs are deleted this long after they settled. */
export const ATTACHMENT_THUMBNAIL_JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Failed jobs are kept longer, for diagnosis, then deleted too: a row holds
 * the uploader, the storage key and the server, and no route reads it
 * (v1.64.0 audit L5).
 */
export const ATTACHMENT_THUMBNAIL_FAILED_JOB_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const CLEANUP_BATCH_SIZE = 1000;

let retryEnabled: boolean | null = null;

/** Whether a multipart thumbnail lost to a busy or unrunnable decoder is made again later. */
export function isAttachmentThumbnailRetryEnabled(): boolean {
  retryEnabled ??= process.env.SLOCK_ATTACHMENT_THUMBNAIL_RETRY?.trim() === "1";
  return retryEnabled;
}

/** Test seam: force the flag; null restores the environment's (read on next use). */
export function setAttachmentThumbnailRetryForTests(enabled: boolean | null): void {
  retryEnabled = enabled;
}

export type AttachmentThumbnailJobInput = Readonly<{
  objectId: string;
  attachmentId: string;
  serverId: string;
  uploaderType: AttachmentUploaderType;
  uploaderId: string;
  storageKey: string;
  sizeBytes: number;
}>;

/** Record a pending job in the caller's transaction (the one that creates the object). */
export async function enqueueAttachmentThumbnailJobWithExecutor(
  executor: DatabaseExecutor,
  input: AttachmentThumbnailJobInput,
  now: Date,
): Promise<void> {
  await executor.insert(attachmentThumbnailJobs).values({ ...input, createdAt: now, updatedAt: now })
    .onConflictDoNothing();
}

const pending = sql`${attachmentThumbnailJobs.state} = 'pending'`;

const heldBy = (claim: AttachmentThumbnailClaim) => and(
  eq(attachmentThumbnailJobs.objectId, claim.id),
  eq(attachmentThumbnailJobs.leaseExpiresAt, claim.leaseExpiresAt),
);

async function claimNext(now: Date): Promise<AttachmentThumbnailClaim | null> {
  const db = getDb();
  await db.update(attachmentThumbnailJobs).set({ state: "failed", leaseExpiresAt: null, updatedAt: now }).where(and(
    pending,
    or(isNull(attachmentThumbnailJobs.leaseExpiresAt), lt(attachmentThumbnailJobs.leaseExpiresAt, now)),
    or(
      gte(attachmentThumbnailJobs.attempts, ATTACHMENT_THUMBNAIL_MAX_ATTEMPTS),
      lt(attachmentThumbnailJobs.createdAt, new Date(now.getTime() - ATTACHMENT_THUMBNAIL_PENDING_HORIZON_MS)),
    ),
  ));
  const leaseExpiresAt = new Date(now.getTime() + ATTACHMENT_THUMBNAIL_LEASE_MS);
  const rows = await db.update(attachmentThumbnailJobs).set({
    leaseExpiresAt,
    attempts: sql`${attachmentThumbnailJobs.attempts} + 1`,
    updatedAt: now,
  }).where(eq(attachmentThumbnailJobs.objectId, sql`(
    SELECT ${attachmentThumbnailJobs.objectId} FROM ${attachmentThumbnailJobs}
    WHERE ${pending}
      AND (${attachmentThumbnailJobs.leaseExpiresAt} IS NULL
        OR ${attachmentThumbnailJobs.leaseExpiresAt} < ${now})
      AND ${attachmentThumbnailJobs.attempts} < ${ATTACHMENT_THUMBNAIL_MAX_ATTEMPTS}
    ORDER BY ${attachmentThumbnailJobs.createdAt}
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )`)).returning();
  const row = rows[0];
  if (!row) return null;
  return {
    source: multipartThumbnailSource,
    id: row.objectId,
    attachmentId: row.attachmentId,
    serverId: row.serverId,
    uploaderType: row.uploaderType,
    uploaderId: row.uploaderId,
    storageKey: row.storageKey,
    sizeBytes: row.sizeBytes,
    attempts: row.attempts,
    leaseExpiresAt,
  };
}

export const multipartThumbnailSource: AttachmentThumbnailSource = {
  name: "multipart",
  claimNext,
  release: async (executor, claim, change, now) => {
    const rows = await executor.update(attachmentThumbnailJobs).set("state" in change
      ? { state: change.state, leaseExpiresAt: null, updatedAt: now }
      : {
        leaseExpiresAt: change.retryAt,
        ...(change.refundAttempt ? { attempts: sql`${attachmentThumbnailJobs.attempts} - 1` } : {}),
        updatedAt: now,
      }).where(heldBy(claim)).returning({ objectId: attachmentThumbnailJobs.objectId });
    return rows.length > 0;
  },
  leaseHeld: (claim) => exists(getDb().select({ objectId: attachmentThumbnailJobs.objectId }).from(attachmentThumbnailJobs).where(heldBy(claim))),
};

/** Delete done and skipped jobs that settled over 7 days ago, and failed ones over 30 days ago. Returns how many. */
export async function cleanupSettledAttachmentThumbnailJobs(now: Date = currentDate()): Promise<number> {
  const rows = await getDb().delete(attachmentThumbnailJobs).where(inArray(attachmentThumbnailJobs.objectId, sql`(
    SELECT ${attachmentThumbnailJobs.objectId} FROM ${attachmentThumbnailJobs}
    WHERE (${attachmentThumbnailJobs.state} IN ('done', 'skipped')
        AND ${attachmentThumbnailJobs.updatedAt} < ${new Date(now.getTime() - ATTACHMENT_THUMBNAIL_JOB_RETENTION_MS)})
      OR (${attachmentThumbnailJobs.state} = 'failed'
        AND ${attachmentThumbnailJobs.updatedAt} < ${new Date(now.getTime() - ATTACHMENT_THUMBNAIL_FAILED_JOB_RETENTION_MS)})
    LIMIT ${CLEANUP_BATCH_SIZE}
  )`)).returning({ objectId: attachmentThumbnailJobs.objectId });
  return rows.length;
}
