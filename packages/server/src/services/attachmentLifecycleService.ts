import { primaryJobReady } from "../db/primaryAvailability";
import { randomUUID } from "node:crypto";
import { clearClockInterval, setClockInterval, type Tracer } from "@botiverse/raft-shared";
import {
  and,
  asc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { Database, DatabaseExecutor, DatabaseTransaction } from "../db/index";
import { getDb } from "../db/index";
import {
  type AttachmentUploaderType,
  attachmentObjectArtifacts,
  attachmentObjectGcJobs,
  attachmentObjects,
  attachmentStorageArtifacts,
  attachments,
  attachmentUploadReservations,
} from "../db/schema";
import type { StorageBackend } from "./storageService";
import { getCdnStorage, getStorage } from "./storageService";
import {
  attachmentLifecycleGcJobs,
  attachmentLifecycleGcOldestPendingSeconds,
  attachmentLifecycleGcOutcomesTotal,
  attachmentLifecycleSweepsTotal,
  attachmentQuarantineGcEnqueueFailuresTotal,
} from "../metrics";
import { addTraceEvent, errorClassOf, withTraceRoot } from "../tracing/semanticTrace";
import {
  adoptAttachmentTransferIntentWithExecutor,
  buildAttachmentTransferArtifactPlan,
  cleanupAttachmentTransferArtifacts,
} from "./attachmentTransferIntentService";
import { ensureAttachmentArtifactOwnershipWithExecutor } from "./attachmentArtifactOwnershipService";
import {
  assertChannelWritableInTransaction,
  assertChannelWritableOrConversionDrainInTransaction,
} from "./channelConversionFenceService";
import {
  addAttachmentObjectHoldWithExecutor,
  attachmentObjectHasHoldSql,
  removeAttachmentObjectHoldsWithExecutor,
} from "./attachmentObjectHoldService";
import {
  isAttachmentUnheldQuarantineGcEnabled,
  quarantineDeleteAndPurgeArtifact,
} from "./attachmentQuarantineService";
import {
  CF_PURGE_MAX_TAGS_PER_REQUEST,
  purgeMediaCdnTagsTwoPass,
} from "./cloudflareCachePurge";

export const ATTACHMENT_RESERVATION_TTL_MS = 60 * 60 * 1000;
export const ATTACHMENT_LIFECYCLE_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
const ATTACHMENT_LIFECYCLE_BATCH_SIZE = 100;
const ATTACHMENT_GC_LEASE_MS = 60 * 1000;
const ATTACHMENT_GC_RETRY_MS = 30 * 1000;
const ATTACHMENT_GC_MAX_ATTEMPTS = 10;

export type AttachmentLifecycleFoundationInput = {
  transferIntentId: string;
  reservationId: string;
  objectId: string;
  serverId: string;
  channelId: string;
  creatorId: string;
  creatorType: AttachmentUploaderType;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  storageKey: string;
  thumbnailKey?: string | null;
};

type ReservationRow = typeof attachmentUploadReservations.$inferSelect;
type ArtifactRow = typeof attachmentStorageArtifacts.$inferSelect;

export type AttachmentLifecycleHooks = Readonly<{
  afterObjectAndReservationLock?: (
    reservation: ReservationRow,
    terminalState: "canceled" | "expired",
  ) => Promise<void>;
}>;

export type AttachmentLifecycleSweepHooks = Readonly<{
  afterGcJobLease?: (claim: { objectId: string; leaseId: string }) => Promise<void>;
  afterGcJobOutcome?: (result: {
    objectId: string;
    leaseId: string;
    outcome: AttachmentGcOutcome;
  }) => Promise<void>;
}>;

export type AttachmentGcOutcome = "completed" | "blocked" | "retry" | "dead_letter" | "lease_lost";

export async function resolveAttachmentLifecycleDatabaseNow(
  executor: DatabaseExecutor,
  explicitNow?: Date,
): Promise<Date> {
  if (explicitNow) return explicitNow;
  const result = await executor.execute(sql`SELECT CURRENT_TIMESTAMP AS now`);
  const [row] = result.rows as Array<{ now: Date | string }>;
  if (!row?.now) throw new Error("Database did not return CURRENT_TIMESTAMP.");
  return row.now instanceof Date ? row.now : new Date(row.now);
}

export class AttachmentLifecycleError extends Error {
  readonly code: "attachment_expired" | "attachment_canceled" | "attachment_lifecycle_conflict";

  constructor(
    code: "attachment_expired" | "attachment_canceled" | "attachment_lifecycle_conflict",
    message: string,
  ) {
    super(message);
    this.name = "AttachmentLifecycleError";
    this.code = code;
  }
}

/**
 * Publish the completed-upload reservation and every physical artifact in the
 * same transaction as object/charge creation. A uniqueness conflict is a
 * protocol violation: new uploads may not attach a new object to an existing
 * physical key.
 */
export async function createAttachmentLifecycleFoundationWithExecutor(
  executor: DatabaseTransaction,
  input: AttachmentLifecycleFoundationInput,
  explicitNow?: Date,
): Promise<ReservationRow> {
  const now = await resolveAttachmentLifecycleDatabaseNow(executor, explicitNow);
  await adoptAttachmentTransferIntentWithExecutor(executor, {
    id: input.transferIntentId,
    reservationId: input.reservationId,
    objectId: input.objectId,
    serverId: input.serverId,
    channelId: input.channelId,
    uploaderId: input.creatorId,
    uploaderType: input.creatorType,
    filename: input.filename,
    mimeType: input.mimeType,
    declaredSizeBytes: input.sizeBytes,
    storageKey: input.storageKey,
    thumbnailKey: input.thumbnailKey,
  }, now);

  const [reservation] = await executor.insert(attachmentUploadReservations).values({
    id: input.reservationId,
    objectId: input.objectId,
    originServerId: input.serverId,
    channelId: input.channelId,
    creatorId: input.creatorId,
    creatorType: input.creatorType,
    filename: input.filename,
    state: "pending",
    expiresAt: new Date(now.getTime() + ATTACHMENT_RESERVATION_TTL_MS),
    createdAt: now,
    updatedAt: now,
  }).returning();
  if (!reservation) {
    throw new AttachmentLifecycleError(
      "attachment_lifecycle_conflict",
      `Attachment reservation ${input.reservationId} was not created.`,
    );
  }
  await addAttachmentObjectHoldWithExecutor(executor, {
    holderType: "upload_reservation",
    holderId: reservation.id,
    objectId: reservation.objectId,
  });
  return reservation;
}

async function lockObjectThenReservation(
  executor: DatabaseExecutor,
  reservationId: string,
): Promise<{ reservation: ReservationRow; object: typeof attachmentObjects.$inferSelect } | null> {
  const [mapping] = await executor.select({ objectId: attachmentUploadReservations.objectId })
    .from(attachmentUploadReservations)
    .where(eq(attachmentUploadReservations.id, reservationId))
    .limit(1);
  if (!mapping) return null;

  const [object] = await executor.select().from(attachmentObjects)
    .where(eq(attachmentObjects.id, mapping.objectId))
    .for("update")
    .limit(1);
  if (!object) return null;
  const [reservation] = await executor.select().from(attachmentUploadReservations)
    .where(eq(attachmentUploadReservations.id, reservationId))
    .for("update")
    .limit(1);
  if (!reservation || reservation.objectId !== object.id) return null;
  return { reservation, object };
}

/**
 * Lock all new-model reservations for send using the canonical object-first
 * order. Legacy projections have no reservation and are returned separately
 * by the caller during the rolling compatibility phase.
 */
export async function lockAttachmentReservationsForConsumeWithExecutor(
  executor: DatabaseExecutor,
  reservationIds: string[],
  creatorId: string,
  explicitNow?: Date,
): Promise<Map<string, ReservationRow>> {
  if (reservationIds.length === 0) return new Map();
  const mappings = await executor.select({
    id: attachmentUploadReservations.id,
    objectId: attachmentUploadReservations.objectId,
  }).from(attachmentUploadReservations)
    .where(inArray(attachmentUploadReservations.id, reservationIds));
  if (mappings.length === 0) return new Map();
  const now = await resolveAttachmentLifecycleDatabaseNow(executor, explicitNow);

  const objectIds = [...new Set(mappings.map((row) => row.objectId))].sort();
  const objects = await executor.select().from(attachmentObjects)
    .where(inArray(attachmentObjects.id, objectIds))
    .orderBy(asc(attachmentObjects.id))
    .for("update");
  const activeObjectIds = new Set(
    objects.filter((object) => object.lifecycleState === "active").map((object) => object.id),
  );

  const rows = await executor.select().from(attachmentUploadReservations)
    .where(inArray(attachmentUploadReservations.id, reservationIds))
    .orderBy(asc(attachmentUploadReservations.id))
    .for("update");
  const result = new Map<string, ReservationRow>();
  for (const reservation of rows) {
    if (reservation.creatorId !== creatorId) {
      throw new AttachmentLifecycleError(
        "attachment_lifecycle_conflict",
        `Attachment ${reservation.id} is not available for this sender.`,
      );
    }
    if (reservation.state === "expired") {
      throw new AttachmentLifecycleError(
        "attachment_expired",
        `Attachment ${reservation.id} expired before the message was sent. Re-upload the file.`,
      );
    }
    if (reservation.state === "canceled") {
      throw new AttachmentLifecycleError(
        "attachment_canceled",
        `Attachment ${reservation.id} was canceled. Re-upload the file.`,
      );
    }
    if (!activeObjectIds.has(reservation.objectId)) {
      throw new AttachmentLifecycleError(
        "attachment_lifecycle_conflict",
        `Attachment ${reservation.id} is not available for this sender.`,
      );
    }
    if (reservation.state === "pending" && reservation.expiresAt <= now) {
      throw new AttachmentLifecycleError(
        "attachment_expired",
        `Attachment ${reservation.id} expired before the message was sent. Re-upload the file.`,
      );
    }
    result.set(reservation.id, reservation);
  }
  return result;
}

export async function consumeAttachmentReservationsWithExecutor(
  executor: DatabaseExecutor,
  reservations: Map<string, ReservationRow>,
  messageId: string,
  explicitNow?: Date,
): Promise<void> {
  if (reservations.size === 0) return;
  const now = await resolveAttachmentLifecycleDatabaseNow(executor, explicitNow);
  for (const reservation of reservations.values()) {
    if (reservation.state === "consumed") {
      if (reservation.consumedMessageId !== messageId) {
        throw new AttachmentLifecycleError(
          "attachment_lifecycle_conflict",
          `Attachment ${reservation.id} is already attached to another message.`,
        );
      }
      continue;
    }
    if (reservation.state !== "pending") {
      throw new AttachmentLifecycleError(
        "attachment_lifecycle_conflict",
        `Attachment ${reservation.id} is not pending.`,
      );
    }
    const [updated] = await executor.update(attachmentUploadReservations).set({
      state: "consumed",
      consumedMessageId: messageId,
      terminalAt: now,
      terminalReason: null,
      updatedAt: now,
    }).where(and(
      eq(attachmentUploadReservations.id, reservation.id),
      eq(attachmentUploadReservations.state, "pending"),
    )).returning({ id: attachmentUploadReservations.id });
    if (!updated) {
      throw new AttachmentLifecycleError(
        "attachment_lifecycle_conflict",
        `Attachment ${reservation.id} could not be consumed.`,
      );
    }
  }
  // The reservation's hold is handed to the linked attachment by the caller
  // (linkAttachmentsToMessageWithExecutor), in this same transaction.
}

/**
 * Queue the object for collection (gc_pending + a GC job) when nothing refers
 * to it any more: no linked unrevoked attachment, no pending reservation, no
 * hold. The caller holds the object FOR UPDATE. Returns the GC token, or null
 * when it is still referenced or no longer active.
 */
export async function claimObjectGcIfUnreferencedWithExecutor(
  executor: DatabaseExecutor,
  objectId: string,
  now: Date,
): Promise<string | null> {
  const [activeProjection] = await executor.select({ id: attachments.id }).from(attachments)
    .where(and(
      eq(attachments.objectId, objectId),
      isNull(attachments.revokedAt),
      isNotNull(attachments.messageId),
    ))
    .limit(1);
  const [pendingReservation] = await executor.select({ id: attachmentUploadReservations.id })
    .from(attachmentUploadReservations)
    .where(and(
      eq(attachmentUploadReservations.objectId, objectId),
      eq(attachmentUploadReservations.state, "pending"),
    ))
    .limit(1);
  if (activeProjection || pendingReservation) return null;
  // Holds are the platform's authority: any holder (including future app
  // holders that have no attachment row) keeps the bytes. The caller holds
  // the object FOR UPDATE, which conflicts with addHold's FOR NO KEY UPDATE,
  // so a hold either committed before this check or will find the object
  // gc_pending.
  const held = await executor.execute(sql`SELECT ${attachmentObjectHasHoldSql(objectId)} AS held`);
  if ((held.rows as Array<{ held: boolean }>)[0]?.held) return null;

  const gcToken = randomUUID();
  const [claimed] = await executor.update(attachmentObjects).set({
    lifecycleState: "gc_pending",
    gcToken,
    gcStartedAt: now,
  }).where(and(
    eq(attachmentObjects.id, objectId),
    eq(attachmentObjects.lifecycleState, "active"),
  )).returning({ id: attachmentObjects.id });
  if (!claimed) return null;
  await executor.insert(attachmentObjectGcJobs).values({
    objectId,
    gcToken,
    state: "ready",
    nextAttemptAt: now,
    createdAt: now,
    updatedAt: now,
  });
  return gcToken;
}

type LockedAttachmentObjectRow = {
  id: string;
  storage_key: string;
  thumbnail_key: string | null;
  mime_type: string;
};

function expandSiblingLookupKeys(keys: Iterable<string>): string[] {
  const lookup = new Set<string>();
  for (const key of keys) {
    lookup.add(key);
    if (key.startsWith("previews/")) lookup.add(`thumbs/${key.slice("previews/".length)}`);
    else if (key.startsWith("content/v2/previews/")) lookup.add(`content/v2/thumbs/${key.slice("content/v2/previews/".length)}`);
    else if (key.startsWith("attachments/v2/previews/")) lookup.add(`attachments/v2/thumbs/${key.slice("attachments/v2/previews/".length)}`);
  }
  return [...lookup];
}

function extractPgErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const direct = "code" in error ? (error as { code?: unknown }).code : undefined;
  if (typeof direct === "string") return direct;
  const cause = "cause" in error ? (error as { cause?: unknown }).cause : undefined;
  if (cause && typeof cause === "object" && "code" in cause) {
    const nested = (cause as { code?: unknown }).code;
    if (typeof nested === "string") return nested;
  }
  return undefined;
}

function isTransientPgRetryCode(error: unknown): boolean {
  const code = extractPgErrorCode(error);
  return code === "40P01" || code === "40001";
}

function isLockTimeoutOrTransientPgCode(error: unknown): boolean {
  const code = extractPgErrorCode(error);
  return code === "55P03" || code === "40P01" || code === "40001";
}

async function convergeClaimedAndSiblingArtifactsWithExecutor(
  executor: DatabaseExecutor,
  claimedRow: LockedAttachmentObjectRow,
  now: Date,
): Promise<void> {
  const plan = buildAttachmentTransferArtifactPlan({
    storageKey: claimedRow.storage_key,
    thumbnailKey: claimedRow.thumbnail_key,
    mimeType: claimedRow.mime_type,
  });
  const identities = [...plan];
  const ownerships = plan.map((item) => ({ ...item, objectId: claimedRow.id }));

  const lookupKeys = expandSiblingLookupKeys(plan.map((item) => item.storageKey));
  if (lookupKeys.length > 0) {
    // Split into two separate indexable queries (no OR):
    // 1. storage_key IN (...) uses idx_attachment_objects_storage_key
    // 2. thumbnail_key IN (...) uses idx_attachment_objects_thumbnail_key (partial index migration required before enabling GC)
    const keyList = sql.join(lookupKeys.map((k) => sql`${k}`), sql`, `);
    const byStorageKey = await executor.execute(sql`
      SELECT id, storage_key, thumbnail_key, mime_type
        FROM attachment_objects
       WHERE lifecycle_state <> 'deleted'
         AND storage_key IN (${keyList})
    `);
    const byThumbnailKey = await executor.execute(sql`
      SELECT id, storage_key, thumbnail_key, mime_type
        FROM attachment_objects
       WHERE lifecycle_state <> 'deleted'
         AND thumbnail_key IN (${keyList})
    `);

    const seenSiblingIds = new Set<string>([claimedRow.id]);
    for (const sibling of [
      ...(byStorageKey.rows as LockedAttachmentObjectRow[]),
      ...(byThumbnailKey.rows as LockedAttachmentObjectRow[]),
    ]) {
      if (seenSiblingIds.has(sibling.id)) continue;
      seenSiblingIds.add(sibling.id);
      const siblingPlan = buildAttachmentTransferArtifactPlan({
        storageKey: sibling.storage_key,
        thumbnailKey: sibling.thumbnail_key,
        mimeType: sibling.mime_type,
      });
      for (const item of siblingPlan) {
        identities.push(item);
        ownerships.push({ ...item, objectId: sibling.id });
      }
    }
  }

  await ensureAttachmentArtifactOwnershipWithExecutor(executor, identities, ownerships, now);
}

/**
 * When Phase 2b unheld quarantine GC is enabled (`ATTACHMENT_UNHELD_QUARANTINE_GC_ENABLED=1`,
 * complete `S3_ATTACHMENT_QUARANTINE_*`, and complete `CF_MEDIA_*`), lock the touched
 * objects in sorted order and immediately enqueue any object whose last hold was just
 * released. Each object's claim + sibling artifact ownership convergence runs inside its
 * own SAVEPOINT so an ownership conflict or convergence error never rolls back the
 * caller's message deletion / attachment revocation; on rollback the object stays `active`
 * with `unheld_since` intact for backfill or manual follow-up.
 */
export async function enqueueUnheldObjectsForQuarantineGcWithExecutor(
  executor: DatabaseExecutor,
  objectIds: readonly string[],
  now: Date,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  if (!isAttachmentUnheldQuarantineGcEnabled(env)) return [];
  const uniqueSorted = [...new Set(objectIds)].sort();
  if (uniqueSorted.length === 0) return [];
  const locked = await executor.execute(sql`
    SELECT id, storage_key, thumbnail_key, mime_type
      FROM attachment_objects
     WHERE id IN (${sql.join(uniqueSorted.map((id) => sql`${id}::uuid`), sql`, `)})
     ORDER BY id
       FOR UPDATE
  `);
  const lockedById = new Map(
    (locked.rows as LockedAttachmentObjectRow[]).map((row) => [row.id, row]),
  );
  const queued: string[] = [];

  for (const objectId of uniqueSorted) {
    try {
      const claimed = await executor.transaction(async (sp) => {
        const token = await claimObjectGcIfUnreferencedWithExecutor(sp, objectId, now);
        if (!token) return false;
        const row = lockedById.get(objectId);
        if (row) {
          await convergeClaimedAndSiblingArtifactsWithExecutor(sp, row, now);
        }
        return true;
      });
      if (claimed) queued.push(objectId);
    } catch (error) {
      if (isTransientPgRetryCode(error)) throw error;
      const reason = error instanceof Error && error.message.includes("ownership conflict")
        ? "ownership_conflict"
        : "unexpected_error";
      attachmentQuarantineGcEnqueueFailuresTotal.inc({ reason });
      console.warn(
        "[AttachmentLifecycle] Quarantine GC enqueue failed for object; rolled back savepoint so user deletion commits cleanly",
        { reason, errorClass: errorClassOf(error) },
      );
    }
  }

  return queued;
}

let _gcSweepKickInFlight: Promise<void> | null = null;
let _gcSweepKickPendingFull = false;
const _gcSweepKickPendingObjectIds = new Set<string>();

/**
 * Non-blocking single-flight trigger after a message retraction or attachment
 * revocation queues unheld objects for quarantine GC.
 *
 * When `priorityObjectIds` are supplied, runs targeted priority GC jobs for
 * those exact objects first — bypassing both historical upload-reservation
 * expiration and any FIFO backlog in `attachment_object_gc_jobs` so user
 * deletions reach quarantine + Media CDN purge in seconds. Coalesces bursts
 * so bulk deletions never spawn parallel storms.
 */
export function kickAttachmentLifecycleGcSweep(priorityObjectIds?: readonly string[]): void {
  if (priorityObjectIds && priorityObjectIds.length > 0) {
    for (const objectId of priorityObjectIds) {
      _gcSweepKickPendingObjectIds.add(objectId);
    }
  } else {
    _gcSweepKickPendingFull = true;
  }
  if (_gcSweepKickInFlight) {
    return;
  }
  const run = async () => {
    try {
      while (_gcSweepKickPendingObjectIds.size > 0 || _gcSweepKickPendingFull) {
        if (_gcSweepKickPendingObjectIds.size > 0) {
          const batch: string[] = [];
          for (const objectId of _gcSweepKickPendingObjectIds) {
            batch.push(objectId);
            _gcSweepKickPendingObjectIds.delete(objectId);
            if (batch.length >= ATTACHMENT_LIFECYCLE_BATCH_SIZE) break;
          }
          await runPriorityAttachmentGcJobs({ objectIds: batch });
          continue;
        }
        _gcSweepKickPendingFull = false;
        await runAttachmentLifecycleSweep();
      }
    } catch (error) {
      console.warn("[AttachmentLifecycle] Immediate quarantine GC kick failed; periodic sweep will retry", {
        errorClass: errorClassOf(error),
      });
    } finally {
      _gcSweepKickInFlight = null;
    }
  };
  _gcSweepKickInFlight = run();
}

/** Await any in-flight `kickAttachmentLifecycleGcSweep()` run (used by tests & graceful shutdown). */
export async function waitForAttachmentLifecycleGcSweepKick(): Promise<void> {
  while (_gcSweepKickInFlight) {
    await _gcSweepKickInFlight;
  }
}

export async function terminateAttachmentReservationWithExecutor(
  executor: DatabaseExecutor,
  reservationId: string,
  terminalState: "canceled" | "expired",
  reason: string,
  now: Date,
  hooks: AttachmentLifecycleHooks = {},
  allowConversionDrain = false,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReservationRow | null> {
  const locked = await lockObjectThenReservation(executor, reservationId);
  if (!locked) return null;
  const { reservation, object } = locked;
  if (allowConversionDrain) {
    await assertChannelWritableOrConversionDrainInTransaction(executor, reservation.channelId, {
      kind: "reservation",
      id: reservation.id,
    });
  } else {
    await assertChannelWritableInTransaction(executor, reservation.channelId);
  }
  await hooks.afterObjectAndReservationLock?.(reservation, terminalState);
  if (reservation.state !== "pending") return reservation;
  if (terminalState === "expired" && reservation.expiresAt > now) return null;

  const [updated] = await executor.update(attachmentUploadReservations).set({
    state: terminalState,
    terminalAt: now,
    terminalReason: reason,
    consumedMessageId: null,
    updatedAt: now,
  }).where(and(
    eq(attachmentUploadReservations.id, reservation.id),
    eq(attachmentUploadReservations.state, "pending"),
  )).returning();
  if (!updated) return null;
  await removeAttachmentObjectHoldsWithExecutor(executor, [{
    holderType: "upload_reservation",
    holderId: reservation.id,
    objectId: object.id,
  }], now);

  // Remove only the rollback-compatible pending projection while holding the
  // same object/reservation fence. A concurrently consumed projection cannot
  // satisfy message_id IS NULL after the consumer wins the reservation lock.
  await executor.delete(attachments).where(and(
    eq(attachments.id, reservation.id),
    eq(attachments.objectId, object.id),
    isNull(attachments.messageId),
  ));
  const gcToken = await claimObjectGcIfUnreferencedWithExecutor(executor, object.id, now);
  if (gcToken && isAttachmentUnheldQuarantineGcEnabled(env)) {
    try {
      await executor.transaction((sp) =>
        convergeClaimedAndSiblingArtifactsWithExecutor(sp, {
          id: object.id,
          storage_key: object.storageKey,
          thumbnail_key: object.thumbnailKey,
          mime_type: object.mimeType,
        }, now),
      );
    } catch (error) {
      if (isTransientPgRetryCode(error)) throw error;
      console.warn(
        "[AttachmentLifecycle] Reservation termination artifact inventory convergence failed; GC job will retry/block safely",
        { errorClass: errorClassOf(error) },
      );
    }
  }
  return updated;
}

export async function expireAttachmentReservation(
  reservationId: string,
  explicitNow?: Date,
  db: Database = getDb(),
  hooks: AttachmentLifecycleHooks = {},
  allowConversionDrain = false,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReservationRow | null> {
  return db.transaction(async (tx) => {
    const now = await resolveAttachmentLifecycleDatabaseNow(tx, explicitNow);
    return terminateAttachmentReservationWithExecutor(
      tx,
      reservationId,
      "expired",
      "Completed upload expired before it was sent.",
      now,
      hooks,
      allowConversionDrain,
      env,
    );
  });
}

export async function cancelAttachmentReservation(
  reservationId: string,
  explicitNow?: Date,
  db: Database = getDb(),
  hooks: AttachmentLifecycleHooks = {},
  allowConversionDrain = false,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReservationRow | null> {
  return db.transaction(async (tx) => {
    const now = await resolveAttachmentLifecycleDatabaseNow(tx, explicitNow);
    return terminateAttachmentReservationWithExecutor(
      tx,
      reservationId,
      "canceled",
      "Canceled by member.",
      now,
      hooks,
      allowConversionDrain,
      env,
    );
  });
}

type GcClaim = {
  job: typeof attachmentObjectGcJobs.$inferSelect;
  leaseId: string;
  artifacts: Array<ArtifactRow & { role: string }>;
};

async function selectClaimedArtifacts(
  executor: DatabaseExecutor,
  objectId: string,
): Promise<Array<ArtifactRow & { role: string }>> {
  return executor.select({
    id: attachmentStorageArtifacts.id,
    backend: attachmentStorageArtifacts.backend,
    storageKey: attachmentStorageArtifacts.storageKey,
    lifecycleState: attachmentStorageArtifacts.lifecycleState,
    availabilityState: attachmentStorageArtifacts.availabilityState,
    availabilityObservedAt: attachmentStorageArtifacts.availabilityObservedAt,
    deleteToken: attachmentStorageArtifacts.deleteToken,
    deleteLeaseId: attachmentStorageArtifacts.deleteLeaseId,
    deleteLeaseExpiresAt: attachmentStorageArtifacts.deleteLeaseExpiresAt,
    deleteAttempts: attachmentStorageArtifacts.deleteAttempts,
    lastErrorClass: attachmentStorageArtifacts.lastErrorClass,
    createdAt: attachmentStorageArtifacts.createdAt,
    updatedAt: attachmentStorageArtifacts.updatedAt,
    role: attachmentObjectArtifacts.role,
  }).from(attachmentObjectArtifacts)
    .innerJoin(
      attachmentStorageArtifacts,
      eq(attachmentStorageArtifacts.id, attachmentObjectArtifacts.artifactId),
    )
    .where(eq(attachmentObjectArtifacts.objectId, objectId))
    .orderBy(asc(attachmentStorageArtifacts.id));
}

async function claimNextGcJob(
  db: Database,
  explicitNow?: Date,
  targetObjectIds?: readonly string[],
): Promise<GcClaim | null> {
  if (targetObjectIds && targetObjectIds.length === 0) return null;
  return db.transaction(async (tx) => {
    // Always resolve a fresh per-job DB timestamp (unless a test pins `explicitNow`)
    // so long sweeps never mint `leaseExpiresAt` relative to a stale sweep-start clock.
    const now = await resolveAttachmentLifecycleDatabaseNow(tx, explicitNow);
    const eligible = targetObjectIds
      ? or(
        eq(attachmentObjectGcJobs.state, "ready"),
        and(
          inArray(attachmentObjectGcJobs.state, ["retry", "blocked"]),
          lte(attachmentObjectGcJobs.nextAttemptAt, now),
        ),
        and(
          eq(attachmentObjectGcJobs.state, "leased"),
          lt(attachmentObjectGcJobs.leaseExpiresAt, now),
        ),
      )
      : or(
        and(
          inArray(attachmentObjectGcJobs.state, ["ready", "retry", "blocked"]),
          lte(attachmentObjectGcJobs.nextAttemptAt, now),
        ),
        and(
          eq(attachmentObjectGcJobs.state, "leased"),
          lt(attachmentObjectGcJobs.leaseExpiresAt, now),
        ),
      );
    const [candidate] = await tx.select().from(attachmentObjectGcJobs)
      .where(targetObjectIds ? and(inArray(attachmentObjectGcJobs.objectId, targetObjectIds), eligible) : eligible)
      .orderBy(
        sql`CASE WHEN ${attachmentObjectGcJobs.state} = 'blocked' THEN 1 ELSE 0 END`,
        asc(attachmentObjectGcJobs.nextAttemptAt),
        asc(attachmentObjectGcJobs.objectId),
      )
      .for("update", { skipLocked: true })
      .limit(1);
    if (!candidate) return null;
    const leaseId = randomUUID();
    const [job] = await tx.update(attachmentObjectGcJobs).set({
      state: "leased",
      leaseId,
      leaseExpiresAt: new Date(now.getTime() + ATTACHMENT_GC_LEASE_MS),
      attempts: candidate.attempts + 1,
      updatedAt: now,
    }).where(and(
      eq(attachmentObjectGcJobs.objectId, candidate.objectId),
      eq(attachmentObjectGcJobs.gcToken, candidate.gcToken),
      eq(attachmentObjectGcJobs.state, candidate.state),
    )).returning();
    if (!job) return null;
    const artifacts = await selectClaimedArtifacts(tx, job.objectId);
    return { job, leaseId, artifacts };
  });
}

function backendForArtifact(
  artifact: Pick<ArtifactRow, "backend">,
  storage: StorageBackend | null,
  cdnStorage: StorageBackend | null,
): StorageBackend | null {
  return artifact.backend === "attachment" ? storage : cdnStorage;
}

async function markJobForRetry(
  db: Database,
  claim: GcClaim,
  explicitNow: Date | undefined,
  state: "retry" | "blocked",
  errorClass: string,
): Promise<"retry" | "blocked" | "dead_letter" | "lease_lost"> {
  const now = await resolveAttachmentLifecycleDatabaseNow(db, explicitNow);
  const nextState = state === "retry" && claim.job.attempts >= ATTACHMENT_GC_MAX_ATTEMPTS
    ? "dead_letter"
    : state;
  const [updated] = await db.update(attachmentObjectGcJobs).set({
    state: nextState,
    leaseId: null,
    leaseExpiresAt: null,
    nextAttemptAt: new Date(now.getTime() + ATTACHMENT_GC_RETRY_MS),
    lastErrorClass: errorClass,
    updatedAt: now,
  }).where(and(
    eq(attachmentObjectGcJobs.objectId, claim.job.objectId),
    eq(attachmentObjectGcJobs.gcToken, claim.job.gcToken),
    eq(attachmentObjectGcJobs.state, "leased"),
    eq(attachmentObjectGcJobs.leaseId, claim.leaseId),
  )).returning({ objectId: attachmentObjectGcJobs.objectId });
  return updated ? nextState : "lease_lost";
}

async function deleteClaimedArtifact(
  db: Database,
  claim: GcClaim,
  artifact: GcClaim["artifacts"][number],
  explicitNow: Date | undefined,
  storage: StorageBackend | null,
  cdnStorage: StorageBackend | null,
  mediaPurgeTagCollector: Set<string>,
): Promise<"deleted" | "blocked" | "retry" | "lease_lost"> {
  if (artifact.lifecycleState === "deleted") return "deleted";
  const artifactLeaseId = randomUUID();
  const deleteToken = artifact.deleteToken ?? randomUUID();
  const claimed = await db.transaction(async (tx) => {
    // Resolve a fresh DB timestamp per artifact and atomically verify + extend
    // the parent GC job lease in the same transaction so long copies cannot
    // race a sibling replica that stole an expired job lease.
    const artifactNow = await resolveAttachmentLifecycleDatabaseNow(tx, explicitNow);
    const [renewedJob] = await tx.update(attachmentObjectGcJobs).set({
      leaseExpiresAt: new Date(artifactNow.getTime() + ATTACHMENT_GC_LEASE_MS),
      updatedAt: artifactNow,
    }).where(and(
      eq(attachmentObjectGcJobs.objectId, claim.job.objectId),
      eq(attachmentObjectGcJobs.gcToken, claim.job.gcToken),
      eq(attachmentObjectGcJobs.state, "leased"),
      eq(attachmentObjectGcJobs.leaseId, claim.leaseId),
      gte(attachmentObjectGcJobs.leaseExpiresAt, artifactNow),
    )).returning({ objectId: attachmentObjectGcJobs.objectId });
    if (!renewedJob) return { status: "lease_lost" as const };

    const [locked] = await tx.select().from(attachmentStorageArtifacts)
      .where(eq(attachmentStorageArtifacts.id, artifact.id))
      .for("update")
      .limit(1);
    if (!locked) return { status: "retry" as const };
    if (locked.lifecycleState === "deleted") return { status: "deleted" as const };
    if (
      locked.lifecycleState === "delete_pending"
      && locked.deleteLeaseId
      && locked.deleteLeaseExpiresAt
      && locked.deleteLeaseExpiresAt > artifactNow
    ) {
      return { status: "retry" as const };
    }
    const [activeSibling] = await tx.select({ id: attachmentObjects.id })
      .from(attachmentObjectArtifacts)
      .innerJoin(attachmentObjects, eq(attachmentObjects.id, attachmentObjectArtifacts.objectId))
      .where(and(
        eq(attachmentObjectArtifacts.artifactId, artifact.id),
        eq(attachmentObjects.lifecycleState, "active"),
      ))
      .limit(1);
    if (activeSibling) return { status: "blocked" as const };
    const [updated] = await tx.update(attachmentStorageArtifacts).set({
      lifecycleState: "delete_pending",
      deleteToken,
      deleteLeaseId: artifactLeaseId,
      deleteLeaseExpiresAt: new Date(artifactNow.getTime() + ATTACHMENT_GC_LEASE_MS),
      deleteAttempts: locked.deleteAttempts + 1,
      updatedAt: artifactNow,
    }).where(eq(attachmentStorageArtifacts.id, artifact.id)).returning();
    if (!updated) return { status: "retry" as const };
    return { status: "claimed" as const, artifact: updated, now: artifactNow };
  });
  if (claimed.status !== "claimed") return claimed.status;
  const claimedArtifact = claimed.artifact;
  const artifactNow = claimed.now;

  addTraceEvent("attachment.gc.artifact.claimed", {
    gc_token: claim.job.gcToken,
    gc_lease_id: claim.leaseId,
    artifact_delete_token: deleteToken,
    artifact_delete_lease_id: artifactLeaseId,
    artifact_backend: claimedArtifact.backend,
    artifact_role: artifact.role,
  });

  const backend = backendForArtifact(claimedArtifact, storage, cdnStorage);
  if (!backend) {
    const finishNow = await resolveAttachmentLifecycleDatabaseNow(db, explicitNow);
    await db.update(attachmentStorageArtifacts).set({
      deleteLeaseId: null,
      deleteLeaseExpiresAt: null,
      lastErrorClass: "STORAGE_BACKEND_UNAVAILABLE",
      updatedAt: finishNow,
    }).where(and(
      eq(attachmentStorageArtifacts.id, claimedArtifact.id),
      eq(attachmentStorageArtifacts.lifecycleState, "delete_pending"),
      eq(attachmentStorageArtifacts.deleteToken, deleteToken),
      eq(attachmentStorageArtifacts.deleteLeaseId, artifactLeaseId),
    ));
    addTraceEvent("attachment.gc.artifact.delete.finished", {
      artifact_delete_token: deleteToken,
      artifact_delete_lease_id: artifactLeaseId,
      outcome: "backend_unavailable",
    });
    return "retry";
  }
  try {
    await quarantineDeleteAndPurgeArtifact({
      backend: claimedArtifact.backend === "cdn" ? "cdn" : "attachment",
      storageKey: claimedArtifact.storageKey,
      activeBackend: backend,
      deleteAttempts: claimedArtifact.deleteAttempts,
      mediaPurgeTagCollector,
      now: artifactNow,
    });
  } catch (error) {
    const finishNow = await resolveAttachmentLifecycleDatabaseNow(db, explicitNow);
    await db.update(attachmentStorageArtifacts).set({
      deleteLeaseId: null,
      deleteLeaseExpiresAt: null,
      lastErrorClass: errorClassOf(error),
      updatedAt: finishNow,
    }).where(and(
      eq(attachmentStorageArtifacts.id, claimedArtifact.id),
      eq(attachmentStorageArtifacts.lifecycleState, "delete_pending"),
      eq(attachmentStorageArtifacts.deleteToken, deleteToken),
      eq(attachmentStorageArtifacts.deleteLeaseId, artifactLeaseId),
    ));
    addTraceEvent("attachment.gc.artifact.delete.finished", {
      artifact_delete_token: deleteToken,
      artifact_delete_lease_id: artifactLeaseId,
      outcome: "retry",
      error_class: errorClassOf(error),
    });
    return "retry";
  }
  const finishNow = await resolveAttachmentLifecycleDatabaseNow(db, explicitNow);
  const [finished] = await db.update(attachmentStorageArtifacts).set({
    lifecycleState: "deleted",
    availabilityState: "missing",
    availabilityObservedAt: finishNow,
    deleteLeaseId: null,
    deleteLeaseExpiresAt: null,
    lastErrorClass: null,
    updatedAt: finishNow,
  }).where(and(
    eq(attachmentStorageArtifacts.id, claimedArtifact.id),
    eq(attachmentStorageArtifacts.lifecycleState, "delete_pending"),
    eq(attachmentStorageArtifacts.deleteToken, deleteToken),
    eq(attachmentStorageArtifacts.deleteLeaseId, artifactLeaseId),
  )).returning({ id: attachmentStorageArtifacts.id });
  addTraceEvent("attachment.gc.artifact.delete.finished", {
    artifact_delete_token: deleteToken,
    artifact_delete_lease_id: artifactLeaseId,
    outcome: finished ? "deleted" : "lease_lost",
  });
  return finished ? "deleted" : "retry";
}

async function convergeMissingArtifactsForGcClaim(
  db: Database,
  claim: GcClaim,
  explicitNow: Date | undefined,
): Promise<GcClaim["artifacts"] | "lease_lost" | "retry"> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      const convergeNow = await resolveAttachmentLifecycleDatabaseNow(tx, explicitNow);
      const locked = await tx.execute(sql`
        SELECT id, storage_key, thumbnail_key, mime_type
          FROM attachment_objects
         WHERE id = ${claim.job.objectId}::uuid
           AND lifecycle_state = 'gc_pending'
           AND gc_token = ${claim.job.gcToken}::uuid
           FOR UPDATE
      `);
      const [row] = locked.rows as LockedAttachmentObjectRow[];
      if (!row) return "lease_lost" as const;
      const [ownedJob] = await tx.select({ objectId: attachmentObjectGcJobs.objectId })
        .from(attachmentObjectGcJobs)
        .where(and(
          eq(attachmentObjectGcJobs.objectId, claim.job.objectId),
          eq(attachmentObjectGcJobs.gcToken, claim.job.gcToken),
          eq(attachmentObjectGcJobs.state, "leased"),
          eq(attachmentObjectGcJobs.leaseId, claim.leaseId),
          gte(attachmentObjectGcJobs.leaseExpiresAt, convergeNow),
        ))
        .limit(1);
      if (!ownedJob) return "lease_lost" as const;
      if (!row.storage_key) return [];
      await convergeClaimedAndSiblingArtifactsWithExecutor(tx, row, convergeNow);
      return selectClaimedArtifacts(tx, claim.job.objectId);
    });
  } catch (error) {
    if (isLockTimeoutOrTransientPgCode(error)) {
      console.warn(
        "[AttachmentLifecycle] Legacy artifact inventory convergence hit lock contention/deadlock; retrying job",
        { errorClass: errorClassOf(error), code: extractPgErrorCode(error) },
      );
      return "retry";
    }
    console.warn(
      "[AttachmentLifecycle] Legacy artifact inventory convergence during GC failed; keeping job blocked",
      { errorClass: errorClassOf(error) },
    );
    return [];
  }
}

async function processGcClaim(
  db: Database,
  claim: GcClaim,
  explicitNow: Date | undefined,
  storage: StorageBackend | null,
  cdnStorage: StorageBackend | null,
  mediaPurgeTagCollector: Set<string>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AttachmentGcOutcome> {
  let artifacts = claim.artifacts;
  if (artifacts.length === 0 && isAttachmentUnheldQuarantineGcEnabled(env)) {
    const converged = await convergeMissingArtifactsForGcClaim(db, claim, explicitNow);
    if (converged === "lease_lost") return "lease_lost";
    if (converged === "retry") {
      return markJobForRetry(db, claim, explicitNow, "retry", "ARTIFACT_CONVERGENCE_RETRY");
    }
    artifacts = converged;
  }
  if (artifacts.length === 0) {
    return markJobForRetry(db, claim, explicitNow, "blocked", "ARTIFACT_INVENTORY_MISSING");
  }
  for (const artifact of artifacts) {
    const outcome = await deleteClaimedArtifact(
      db,
      claim,
      artifact,
      explicitNow,
      storage,
      cdnStorage,
      mediaPurgeTagCollector,
    );
    if (outcome === "lease_lost") return "lease_lost";
    if (outcome === "blocked") {
      return markJobForRetry(db, claim, explicitNow, "blocked", "ARTIFACT_STILL_SHARED");
    }
    if (outcome === "retry") {
      return markJobForRetry(db, claim, explicitNow, "retry", "ARTIFACT_DELETE_RETRY");
    }
  }

  return db.transaction(async (tx) => {
    const finalNow = await resolveAttachmentLifecycleDatabaseNow(tx, explicitNow);
    const [ownedJob] = await tx.select({ objectId: attachmentObjectGcJobs.objectId })
      .from(attachmentObjectGcJobs)
      .where(and(
        eq(attachmentObjectGcJobs.objectId, claim.job.objectId),
        eq(attachmentObjectGcJobs.gcToken, claim.job.gcToken),
        eq(attachmentObjectGcJobs.state, "leased"),
        eq(attachmentObjectGcJobs.leaseId, claim.leaseId),
        gte(attachmentObjectGcJobs.leaseExpiresAt, finalNow),
      ))
      .for("update")
      .limit(1);
    if (!ownedJob) return "lease_lost" as const;
    const [remaining] = await tx.select({ id: attachmentStorageArtifacts.id })
      .from(attachmentObjectArtifacts)
      .innerJoin(
        attachmentStorageArtifacts,
        eq(attachmentStorageArtifacts.id, attachmentObjectArtifacts.artifactId),
      )
      .where(and(
        eq(attachmentObjectArtifacts.objectId, claim.job.objectId),
        ne(attachmentStorageArtifacts.lifecycleState, "deleted"),
      ))
      .limit(1);
    if (remaining) return "lease_lost" as const;
    const [completedObject] = await tx.update(attachmentObjects).set({ lifecycleState: "deleted" })
      .where(and(
        eq(attachmentObjects.id, claim.job.objectId),
        eq(attachmentObjects.lifecycleState, "gc_pending"),
        eq(attachmentObjects.gcToken, claim.job.gcToken),
      )).returning({ id: attachmentObjects.id });
    if (!completedObject) return "lease_lost" as const;
    const [completedJob] = await tx.update(attachmentObjectGcJobs).set({
      state: "completed",
      leaseId: null,
      leaseExpiresAt: null,
      lastErrorClass: null,
      updatedAt: finalNow,
    }).where(and(
      eq(attachmentObjectGcJobs.objectId, claim.job.objectId),
      eq(attachmentObjectGcJobs.gcToken, claim.job.gcToken),
      eq(attachmentObjectGcJobs.state, "leased"),
      eq(attachmentObjectGcJobs.leaseId, claim.leaseId),
    )).returning({ objectId: attachmentObjectGcJobs.objectId });
    if (!completedJob) {
      throw new Error(`Attachment GC job ${claim.job.objectId} lost its lease during finalization.`);
    }
    return "completed" as const;
  });
}

const GC_JOB_STATES = ["ready", "leased", "retry", "blocked", "dead_letter", "completed"] as const;

export type AttachmentLifecycleSweepMetrics = Readonly<{
  onGcOutcome?: (outcome: AttachmentGcOutcome) => void;
  onGcBacklog?: (state: typeof GC_JOB_STATES[number], count: number) => void;
  onGcOldestPendingSeconds?: (seconds: number) => void;
}>;

const defaultAttachmentLifecycleSweepMetrics: AttachmentLifecycleSweepMetrics = {
  onGcOutcome: (outcome) => attachmentLifecycleGcOutcomesTotal.inc({ outcome }),
  onGcBacklog: (state, count) => attachmentLifecycleGcJobs.set({ state }, count),
  onGcOldestPendingSeconds: (seconds) => attachmentLifecycleGcOldestPendingSeconds.set(seconds),
};

async function runClaimedGcBatch(input: {
  db: Database;
  explicitNow?: Date;
  storage: StorageBackend | null;
  cdnStorage: StorageBackend | null;
  hooks?: AttachmentLifecycleSweepHooks;
  metrics: AttachmentLifecycleSweepMetrics | null;
  maxJobs: number;
  targetObjectIds?: readonly string[];
  env?: NodeJS.ProcessEnv;
}): Promise<number> {
  let gcCompleted = 0;
  const env = input.env ?? process.env;
  const remainingTargetIds = input.targetObjectIds ? new Set(input.targetObjectIds) : null;
  const batchMediaPurgeTags = new Set<string>();
  const flushMediaPurgeTags = async (minBatchSize: number): Promise<void> => {
    while (batchMediaPurgeTags.size >= minBatchSize) {
      const chunk = [...batchMediaPurgeTags].slice(0, CF_PURGE_MAX_TAGS_PER_REQUEST);
      for (const tag of chunk) batchMediaPurgeTags.delete(tag);
      await purgeMediaCdnTagsTwoPass({ tags: chunk }).catch((error) => {
        console.warn("[AttachmentLifecycle] Batched media CDN Cache-Tag purge threw unexpectedly", {
          tagCount: chunk.length,
          errorClass: errorClassOf(error),
        });
      });
    }
  };
  try {
    for (let index = 0; index < input.maxJobs; index += 1) {
      if (remainingTargetIds && remainingTargetIds.size === 0) break;
      const claim = await claimNextGcJob(
        input.db,
        input.explicitNow,
        remainingTargetIds ? [...remainingTargetIds] : undefined,
      );
      if (!claim) break;
      remainingTargetIds?.delete(claim.job.objectId);
      addTraceEvent("attachment.gc.job.claimed", {
        gc_token: claim.job.gcToken,
        gc_lease_id: claim.leaseId,
        artifact_count: claim.artifacts.length,
        attempt: claim.job.attempts,
      });
      await input.hooks?.afterGcJobLease?.({ objectId: claim.job.objectId, leaseId: claim.leaseId });
      const outcome = await processGcClaim(
        input.db,
        claim,
        input.explicitNow,
        input.storage,
        input.cdnStorage,
        batchMediaPurgeTags,
        env,
      );
      input.metrics?.onGcOutcome?.(outcome);
      addTraceEvent("attachment.gc.job.finished", {
        gc_token: claim.job.gcToken,
        gc_lease_id: claim.leaseId,
        outcome,
      });
      await input.hooks?.afterGcJobOutcome?.({
        objectId: claim.job.objectId,
        leaseId: claim.leaseId,
        outcome,
      });
      if (outcome === "completed") gcCompleted += 1;
      // Flush immediately once a full 30-tag Cloudflare batch is ready so a
      // mid-sweep restart cannot drop Pass #1 purges for earlier objects.
      await flushMediaPurgeTags(CF_PURGE_MAX_TAGS_PER_REQUEST);
    }
  } finally {
    await flushMediaPurgeTags(1);
  }
  return gcCompleted;
}

/**
 * Drain only the specified `objectIds` from `attachment_object_gc_jobs`,
 * skipping historical upload-reservation expiration and unrelated FIFO backlog.
 */
export async function runPriorityAttachmentGcJobs(input: {
  objectIds: readonly string[];
  db?: Database;
  now?: Date;
  storage?: StorageBackend | null;
  cdnStorage?: StorageBackend | null;
  hooks?: AttachmentLifecycleSweepHooks;
  metrics?: AttachmentLifecycleSweepMetrics | null;
  env?: NodeJS.ProcessEnv;
}): Promise<{ gcCompleted: number }> {
  const uniqueIds = [...new Set(input.objectIds)];
  if (uniqueIds.length === 0) return { gcCompleted: 0 };
  const db = input.db ?? getDb();
  const storage = input.storage === undefined ? getStorage() : input.storage;
  const cdnStorage = input.cdnStorage === undefined ? getCdnStorage() : input.cdnStorage;
  const metrics = input.metrics === undefined ? defaultAttachmentLifecycleSweepMetrics : input.metrics;
  const gcCompleted = await runClaimedGcBatch({
    db,
    explicitNow: input.now,
    storage,
    cdnStorage,
    hooks: input.hooks,
    metrics,
    maxJobs: uniqueIds.length,
    targetObjectIds: uniqueIds,
    env: input.env,
  });
  return { gcCompleted };
}

export async function runAttachmentLifecycleSweep(input: {
  db?: Database;
  now?: Date;
  storage?: StorageBackend | null;
  cdnStorage?: StorageBackend | null;
  hooks?: AttachmentLifecycleSweepHooks;
  metrics?: AttachmentLifecycleSweepMetrics | null;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<{
  expired: number;
  gcCompleted: number;
  transferArtifactsDeleted: number;
  transferArtifactFailures: number;
}> {
  const db = input.db ?? getDb();
  const env = input.env ?? process.env;
  const now = await resolveAttachmentLifecycleDatabaseNow(db, input.now);
  const storage = input.storage === undefined ? getStorage() : input.storage;
  const cdnStorage = input.cdnStorage === undefined ? getCdnStorage() : input.cdnStorage;
  const metrics = input.metrics === undefined ? defaultAttachmentLifecycleSweepMetrics : input.metrics;
  const candidates = await db.select({ id: attachmentUploadReservations.id })
    .from(attachmentUploadReservations)
    .where(and(
      eq(attachmentUploadReservations.state, "pending"),
      lte(attachmentUploadReservations.expiresAt, now),
    ))
    .orderBy(asc(attachmentUploadReservations.expiresAt), asc(attachmentUploadReservations.id))
    .limit(ATTACHMENT_LIFECYCLE_BATCH_SIZE);
  let expired = 0;
  for (const candidate of candidates) {
    const result = await expireAttachmentReservation(candidate.id, input.now, db, {}, false, env);
    if (result?.state === "expired") expired += 1;
  }

  const gcCompleted = await runClaimedGcBatch({
    db,
    explicitNow: input.now,
    storage,
    cdnStorage,
    hooks: input.hooks,
    metrics,
    maxJobs: ATTACHMENT_LIFECYCLE_BATCH_SIZE,
    env,
  });
  const afterGcNow = await resolveAttachmentLifecycleDatabaseNow(db, input.now);
  const transferCleanup = await cleanupAttachmentTransferArtifacts({
    db,
    now: afterGcNow,
    storage,
    cdnStorage,
    limit: ATTACHMENT_LIFECYCLE_BATCH_SIZE,
  });
  if (metrics) {
    const result = await db.execute(sql`
      SELECT state, count(*)::int AS count
        FROM attachment_object_gc_jobs
       GROUP BY state
    `);
    const counts = new Map(
      (result.rows as Array<{ state: string; count: number | string }>)
        .map((row) => [row.state, Number(row.count)]),
    );
    for (const state of GC_JOB_STATES) metrics.onGcBacklog?.(state, counts.get(state) ?? 0);

    const oldestResult = await db.execute(sql`
      SELECT min(created_at) AS oldest
        FROM attachment_object_gc_jobs
       WHERE state <> 'completed'
    `);
    const [oldestRow] = oldestResult.rows as Array<{ oldest: Date | string | null }>;
    const oldest = oldestRow?.oldest
      ? oldestRow.oldest instanceof Date ? oldestRow.oldest : new Date(oldestRow.oldest)
      : null;
    metrics.onGcOldestPendingSeconds?.(
      oldest ? Math.max(0, (afterGcNow.getTime() - oldest.getTime()) / 1_000) : 0,
    );
  }
  return {
    expired,
    gcCompleted,
    transferArtifactsDeleted: transferCleanup.deleted,
    transferArtifactFailures: transferCleanup.failed,
  };
}

export type AttachmentFoundationReadiness = Readonly<{
  eligible: boolean;
  activeObjectsWithoutVerifiedOriginal: number;
  activeDetachedObjects: number;
  objectBackedPendingWithoutReservation: number;
  legacyObjectlessPending: number;
  gcDeadLetters: number;
}>;

/**
 * Aggregate-only DB gate used by migration/capability consumers. A database
 * relationship is not byte evidence: active/gc-pending objects require an
 * active original artifact whose latest inventory state is verified.
 */
export async function getAttachmentFoundationReadiness(
  db: Database = getDb(),
): Promise<AttachmentFoundationReadiness> {
  const result = await db.execute(sql`
    SELECT
      (
        SELECT count(*)::int
        FROM attachment_objects object
        LEFT JOIN attachment_object_artifacts ownership
          ON ownership.object_id = object.id
         AND ownership.role = 'original'
        LEFT JOIN attachment_storage_artifacts artifact
          ON artifact.id = ownership.artifact_id
        WHERE object.lifecycle_state IN ('active', 'gc_pending')
          AND (
            artifact.id IS NULL
            OR artifact.lifecycle_state <> 'active'
            OR artifact.availability_state <> 'verified'
            OR artifact.availability_observed_at IS NULL
          )
      ) AS "activeObjectsWithoutVerifiedOriginal",
      (
        SELECT count(*)::int
        FROM attachment_objects object
        WHERE object.lifecycle_state = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM attachments projection
             WHERE projection.object_id = object.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM attachment_upload_reservations reservation
             WHERE reservation.object_id = object.id
               AND reservation.state = 'pending'
          )
      ) AS "activeDetachedObjects",
      (
        SELECT count(*)::int
        FROM attachments projection
        LEFT JOIN attachment_upload_reservations reservation
          ON reservation.id = projection.id
         AND reservation.object_id = projection.object_id
        WHERE projection.message_id IS NULL
          AND projection.object_id IS NOT NULL
          AND reservation.id IS NULL
      ) AS "objectBackedPendingWithoutReservation",
      (
        SELECT count(*)::int
        FROM attachments projection
        WHERE projection.message_id IS NULL
          AND projection.object_id IS NULL
      ) AS "legacyObjectlessPending",
      (
        SELECT count(*)::int
        FROM attachment_object_gc_jobs job
        WHERE job.state = 'dead_letter'
      ) AS "gcDeadLetters"
  `);
  const [raw] = result.rows as Array<Record<string, number | string>>;
  if (!raw) throw new Error("Attachment foundation readiness query returned no row.");
  const readiness = {
    activeObjectsWithoutVerifiedOriginal: Number(raw.activeObjectsWithoutVerifiedOriginal),
    activeDetachedObjects: Number(raw.activeDetachedObjects),
    objectBackedPendingWithoutReservation: Number(raw.objectBackedPendingWithoutReservation),
    legacyObjectlessPending: Number(raw.legacyObjectlessPending),
    gcDeadLetters: Number(raw.gcDeadLetters),
  };
  return {
    eligible: Object.values(readiness).every((value) => value === 0),
    ...readiness,
  };
}

let lifecycleTimer: unknown | null = null;

export function isAttachmentLifecycleSweepEnabled(): boolean {
  return process.env.ATTACHMENT_LIFECYCLE_SWEEP_ENABLED?.trim().toLowerCase() === "true";
}

export function startAttachmentLifecycleSweep(input: { tracer?: Tracer } = {}): () => void {
  if (!isAttachmentLifecycleSweepEnabled()) return () => undefined;
  if (lifecycleTimer) return () => undefined;
  const ready = primaryJobReady();
  const run = () => ready() && withTraceRoot(
    input.tracer,
    "attachment.lifecycle.sweep",
    { surface: "server", kind: "consumer" },
    () => runAttachmentLifecycleSweep(),
  ).then(() => {
    attachmentLifecycleSweepsTotal.inc({ outcome: "success" });
  }).catch((error) => {
    attachmentLifecycleSweepsTotal.inc({ outcome: "error" });
    console.error("[attachment-lifecycle] sweep failed", error);
  });
  run();
  lifecycleTimer = setClockInterval(run, ATTACHMENT_LIFECYCLE_SWEEP_INTERVAL_MS);
  return () => {
    if (!lifecycleTimer) return;
    clearClockInterval(lifecycleTimer);
    lifecycleTimer = null;
  };
}
