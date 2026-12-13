import { primaryJobReady } from "../db/primaryAvailability";
import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { and, eq, gte, isNull, lt, or, sql } from "drizzle-orm";
import { clearClockInterval, currentDate, noopTracer, setClockInterval, type Tracer } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { attachmentObjects, attachments, attachmentUploadSessions } from "../db/schema";
import { errorClassOf, withTraceRoot } from "../tracing/semanticTrace";
import type { StorageBackend } from "./storageService";

// The sha256 of an agent's direct upload (#wg-agent-migration:#32, design §B2
// step 0). A buffer upload hashes its bytes while writing them
// (attachmentUploadWriterService); a direct upload goes straight to object
// storage, so this worker reads the stored object back after completion and
// writes `attachment_objects.content_hash`. A later agent migration skips a
// workspace file only when it matches that hash, so the hash must be of the
// bytes storage holds: the object key is written once (the presigned PUT is
// conditional on If-None-Match: *), so what is read here is what any later
// download returns. Until this finishes the hash is null, which every reader
// treats as unknown.
//
// Object-storage checksums (x-amz-checksum-sha256 bound into the presign) were
// not used: the client would have to hash the whole file before asking for
// the URL, older CLIs and browsers would still need this path, and R2 does not
// document returning a full-object SHA-256 from HeadObject.

/** Hashes running at once in one server process: each streams, holding one chunk. */
export const DIRECT_UPLOAD_CONTENT_HASH_CONCURRENCY = 2;
/** Tries before a hash is given up (the attachment keeps a null hash). */
export const DIRECT_UPLOAD_CONTENT_HASH_MAX_ATTEMPTS = 3;
/** A read that takes longer is abandoned and retried (200 MB at ~1 MB/s). */
export const DIRECT_UPLOAD_CONTENT_HASH_READ_TIMEOUT_MS = 5 * 60 * 1000;
const LEASE_MS = 10 * 60 * 1000;
const RETRY_DELAY_MS = 60 * 1000;
const DEFAULT_INTERVAL_MS = 60 * 1000;

type SessionRow = typeof attachmentUploadSessions.$inferSelect;
/** A claimed row: the lease it was claimed with guards every later write. */
export type DirectUploadContentHashClaim = SessionRow & { contentHashLeaseExpiresAt: Date };
export type DirectUploadContentHashOutcome = "done" | "skipped" | "failed" | "retry" | "lost_lease" | "idle";

export type DirectUploadContentHashDeps = Readonly<{
  /** Reads originals; the routed attachment storage reaches the direct-upload bucket. */
  storage: StorageBackend;
  now?: () => Date;
  readTimeoutMs?: number;
}>;

const pending = sql`${attachmentUploadSessions.contentHashState} = 'pending'`;
const leaseFree = (now: Date) => or(
  isNull(attachmentUploadSessions.contentHashLeaseExpiresAt),
  lt(attachmentUploadSessions.contentHashLeaseExpiresAt, now),
);

/**
 * Claim the oldest pending hash whose lease is free, counting the attempt. A
 * row that already used every attempt is failed here, not processed: its last
 * attempt may have taken the process down before it could record that.
 */
async function claimNext(now: Date): Promise<DirectUploadContentHashClaim | null> {
  const db = getDb();
  await db.update(attachmentUploadSessions).set({
    contentHashState: "failed",
    contentHashLeaseExpiresAt: null,
    updatedAt: now,
  }).where(and(
    pending,
    leaseFree(now),
    gte(attachmentUploadSessions.contentHashAttempts, DIRECT_UPLOAD_CONTENT_HASH_MAX_ATTEMPTS),
  ));
  const leaseExpiresAt = new Date(now.getTime() + LEASE_MS);
  const rows = await db.update(attachmentUploadSessions).set({
    contentHashLeaseExpiresAt: leaseExpiresAt,
    contentHashAttempts: sql`${attachmentUploadSessions.contentHashAttempts} + 1`,
    updatedAt: now,
  }).where(eq(attachmentUploadSessions.id, sql`(
    SELECT ${attachmentUploadSessions.id} FROM ${attachmentUploadSessions}
    WHERE ${pending}
      AND (${attachmentUploadSessions.contentHashLeaseExpiresAt} IS NULL
        OR ${attachmentUploadSessions.contentHashLeaseExpiresAt} < ${now})
      AND ${attachmentUploadSessions.contentHashAttempts} < ${DIRECT_UPLOAD_CONTENT_HASH_MAX_ATTEMPTS}
    ORDER BY ${attachmentUploadSessions.completedAt}
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )`)).returning();
  const row = rows[0];
  return row ? { ...row, contentHashLeaseExpiresAt: leaseExpiresAt } : null;
}

/** Only the holder of the claimed lease may write the outcome. */
const heldBy = (claim: DirectUploadContentHashClaim) => and(
  eq(attachmentUploadSessions.id, claim.id),
  eq(attachmentUploadSessions.contentHashLeaseExpiresAt, claim.contentHashLeaseExpiresAt),
);

async function settle<S extends "skipped" | "failed">(
  claim: DirectUploadContentHashClaim,
  state: S,
  now: Date,
): Promise<S | "lost_lease"> {
  const rows = await getDb().update(attachmentUploadSessions).set({
    contentHashState: state,
    contentHashLeaseExpiresAt: null,
    updatedAt: now,
  }).where(heldBy(claim)).returning({ id: attachmentUploadSessions.id });
  return rows.length > 0 ? state : "lost_lease";
}

async function retryLater(claim: DirectUploadContentHashClaim, now: Date): Promise<"retry" | "failed" | "lost_lease"> {
  if (claim.contentHashAttempts >= DIRECT_UPLOAD_CONTENT_HASH_MAX_ATTEMPTS) return settle(claim, "failed", now);
  const rows = await getDb().update(attachmentUploadSessions).set({
    contentHashLeaseExpiresAt: new Date(now.getTime() + RETRY_DELAY_MS),
    updatedAt: now,
  }).where(heldBy(claim)).returning({ id: attachmentUploadSessions.id });
  return rows.length > 0 ? "retry" : "lost_lease";
}

/** Stream the stored object through sha256, abandoning a stalled read. */
async function hashStoredObject(
  storage: StorageBackend,
  key: string,
  timeoutMs: number,
): Promise<{ sha256: string; bytes: number }> {
  const source: Readable = await storage.get(key);
  const timer = setTimeout(() => source.destroy(new Error("content hash read timed out")), timeoutMs);
  try {
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of source) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      bytes += buffer.length;
      hash.update(buffer);
    }
    return { sha256: hash.digest("hex"), bytes };
  } finally {
    clearTimeout(timer);
    source.destroy();
  }
}

/** Hash one claimed session's object. Exported for tests. */
export async function processDirectUploadContentHash(
  deps: DirectUploadContentHashDeps,
  claim: DirectUploadContentHashClaim,
): Promise<DirectUploadContentHashOutcome> {
  const now = deps.now ?? currentDate;
  const db = getDb();

  const [projection] = await db.select({ objectId: attachments.objectId }).from(attachments)
    .where(eq(attachments.id, claim.attachmentId)).limit(1);
  const objectId = projection?.objectId ?? null;
  const [object] = objectId
    ? await db.select().from(attachmentObjects).where(eq(attachmentObjects.id, objectId)).limit(1)
    : [];
  if (!object || object.lifecycleState !== "active" || object.contentHash) return settle(claim, "skipped", now());

  let read: { sha256: string; bytes: number };
  try {
    read = await hashStoredObject(
      deps.storage,
      object.storageKey,
      deps.readTimeoutMs ?? DIRECT_UPLOAD_CONTENT_HASH_READ_TIMEOUT_MS,
    );
  } catch (err) {
    console.error("[direct-upload-content-hash] read failed", {
      uploadId: claim.id,
      attempt: claim.contentHashAttempts,
      errorClass: errorClassOf(err),
    });
    return retryLater(claim, now());
  }
  // Completion verified the size with HeadObject; a body of another length is
  // not the object that was verified (or was cut short), so no hash is stored.
  if (read.bytes !== object.sizeBytes) {
    console.error("[direct-upload-content-hash] stored object length differs from the verified size", {
      uploadId: claim.id,
      verifiedBytes: object.sizeBytes,
      readBytes: read.bytes,
    });
    return settle(claim, "failed", now());
  }

  const outcome = await db.transaction(async (tx) => {
    const at = now();
    const [locked] = await tx.select({
      lifecycleState: attachmentObjects.lifecycleState,
      contentHash: attachmentObjects.contentHash,
    }).from(attachmentObjects).where(eq(attachmentObjects.id, object.id)).for("update");
    const held = await tx.update(attachmentUploadSessions).set({
      contentHashState: locked?.lifecycleState === "active" && !locked.contentHash ? "done" : "skipped",
      contentHashLeaseExpiresAt: null,
      updatedAt: at,
    }).where(heldBy(claim)).returning({ id: attachmentUploadSessions.id });
    if (held.length === 0) return "lost_lease" as const;
    if (!locked || locked.lifecycleState !== "active" || locked.contentHash) return "skipped" as const;
    await tx.update(attachmentObjects).set({ contentHash: read.sha256 })
      .where(and(eq(attachmentObjects.id, object.id), isNull(attachmentObjects.contentHash)));
    return "done" as const;
  });
  return outcome;
}

/** Claim and process the next pending hash, if any. */
export async function processNextDirectUploadContentHash(
  deps: DirectUploadContentHashDeps,
): Promise<DirectUploadContentHashOutcome> {
  const claim = await claimNext((deps.now ?? currentDate)());
  if (!claim) return "idle";
  return processDirectUploadContentHash(deps, claim);
}

/** Claim without processing. Exported for tests (a worker that dies mid-way). */
export const claimNextDirectUploadContentHashForTests = claimNext;

export type DirectUploadContentHashWorker = Readonly<{
  /** Wake the worker (after an upload completes); returns at once. */
  kick: () => void;
  stop: () => void;
}>;

/**
 * Drains pending hashes at most `concurrency` at a time, on a kick and on an
 * interval (which also resumes work a restart or an expired lease left).
 */
export function startDirectUploadContentHashWorker(
  deps: DirectUploadContentHashDeps,
  opts: { concurrency?: number; intervalMs?: number; tracer?: Tracer } = {},
): DirectUploadContentHashWorker {
  const concurrency = Math.max(1, Math.trunc(opts.concurrency ?? DIRECT_UPLOAD_CONTENT_HASH_CONCURRENCY));
  const tracer = opts.tracer ?? noopTracer;
  let running = 0;
  let stopped = false;
  const ready = primaryJobReady();
  const drainOne = (): void => {
    if (!ready()) return;
    if (stopped || running >= concurrency) return;
    running += 1;
    withTraceRoot(
      tracer,
      "server.attachment_direct_upload_content_hash.process",
      { surface: "server", kind: "internal" },
      () => processNextDirectUploadContentHash(deps),
      "server.attachment_direct_upload_content_hash.error",
    ).then((outcome) => {
      running -= 1;
      if (outcome !== "idle") drainOne();
    }, (err) => {
      // A DB or storage outage: wait for the next interval instead of spinning.
      running -= 1;
      console.error("[direct-upload-content-hash] worker run failed", { errorClass: errorClassOf(err) });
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
