import { asc, eq } from "drizzle-orm";
import { currentDate } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agentMigrationChunkReceipts, agentMigrationPrecopyChunkReceipts, agentMigrations } from "../db/schema";
import { recordTraceEvent } from "../tracing/semanticTrace";
import {
  AGENT_MIGRATION_CHUNK_CLEANUP_POLL_MS,
  agentMigrationChunkCleanupSpec,
  type AgentMigrationChunkCleanupPayload,
} from "./agentMigrationChunkCleanupTask";
import {
  FINISHED_AGENT_MIGRATION_STATES,
  precopyChunkStorageKey,
  precopyRetransmitChunkStorageKey,
  resumableChunkStorageKey,
  type AgentMigrationRow,
} from "./agentMigrationService";
import {
  DurableTaskDeferral,
  DurableTaskRegistry,
  type DurableTaskContext,
  type DurableTaskDefinition,
} from "./durableTasks";
import { getStorage, type StorageBackend } from "./storageService";

// #wg-agent-migration:#34: delete a migration's bundle chunks from object
// storage once the migration has ended (decided in #raft-architecture:#44).
//
// One RFC 073 durable task per migration, written when the migration is
// created (agentMigrationChunkCleanupTask.ts). It re-checks the row every
// AGENT_MIGRATION_CHUNK_CLEANUP_POLL_MS while the migration runs (deferrals:
// no attempt spent), and once the row is in a finished state deletes every
// chunk key its receipts name, across every transport generation it ever had.
// Keys come from the database, never from listing the bucket. Deleting is
// idempotent (a missing key is a no-op), so a retry or a second replica
// running it again is harmless. The state transitions never wait on storage.

type CleanupRow = Pick<AgentMigrationRow, "id" | "state" | "transportSessionId" | "transportGeneration" | "transportExpiresAt">
  & Partial<Pick<AgentMigrationRow, "precopyRetransmits">>;

/**
 * A presigned chunk URL expires at the transport lease's end, or 60 s after it
 * was issued if that is later (storagePresignExpiresInSeconds). This margin
 * covers that minimum and clock skew between replicas and the storage service.
 */
export const AGENT_MIGRATION_CHUNK_URL_GRACE_MS = 5 * 60_000;

/** Deletes per lease extension, and in flight at once. 2048 chunks per generation at most. */
const DELETE_BATCH_SIZE = 64;
const DELETE_CONCURRENCY = 8;

const FINISHED_STATES: ReadonlySet<AgentMigrationRow["state"]> = new Set(FINISHED_AGENT_MIGRATION_STATES);

export type AgentMigrationChunkCleanupDecision =
  /** Nothing to delete yet: look again after `delayMs`. */
  | { action: "wait"; delayMs: number; reason: "migration_active" | "transport_urls_live" }
  /** Delete now; `sweepAgainInMs` set: run once more after it, when every URL is dead. */
  | { action: "delete"; sweepAgainInMs: number | null };

/**
 * When a migration's chunks may go.
 *
 * - Still running (any non-finished state): wait; the source may upload and
 *   the target download until the very end.
 * - `completed`: the target confirmed arrival, so nobody needs the chunks:
 *   delete at once. A source run of an older generation that was rotated away
 *   (reprovisionAgentMigrationTransport) may still hold a PUT URL until its
 *   lease ends, so run once more after every URL expired to catch a late write.
 * - `canceled_*`, `aborted`, `failed`: a daemon may still be mid-transfer
 *   (cancel cleanup and stop reach it asynchronously): wait until every
 *   presigned URL has expired, then delete. Teardown is only a timestamp, so
 *   lease expiry is what guarantees no reader or writer is cut off.
 *
 * `failed` with auto_start_failed can later settle to `completed`
 * (completeAgentMigration's settlesFailedAutoStart). That failure is after
 * the target arrived, so deleting the chunks does not affect it.
 */
export function agentMigrationChunkCleanupDecision(row: CleanupRow, now: Date): AgentMigrationChunkCleanupDecision {
  if (!FINISHED_STATES.has(row.state)) {
    return { action: "wait", delayMs: AGENT_MIGRATION_CHUNK_CLEANUP_POLL_MS, reason: "migration_active" };
  }
  // No lease expiry recorded: no presigned URL can be outstanding, so treat
  // every URL as dead. (Recomputing from `now` would wait or sweep forever.)
  if (!row.transportExpiresAt) return { action: "delete", sweepAgainInMs: null };
  const urlsDeadAtMs = row.transportExpiresAt.getTime() + AGENT_MIGRATION_CHUNK_URL_GRACE_MS;
  const untilUrlsDeadMs = urlsDeadAtMs - now.getTime();
  if (row.state === "completed") {
    return { action: "delete", sweepAgainInMs: untilUrlsDeadMs > 0 ? untilUrlsDeadMs : null };
  }
  if (untilUrlsDeadMs > 0) return { action: "wait", delayMs: untilUrlsDeadMs, reason: "transport_urls_live" };
  return { action: "delete", sweepAgainInMs: null };
}

/**
 * Every object key the migration's chunk receipts name, pass 1's and pass 2's
 * retransmit rounds' included. A
 * receipt row exists before any URL for its chunk is issued
 * (registerAgentMigrationControlManifest, prepareAgentMigrationStreamedChunk,
 * and their precopy twins), so this covers every object that can exist. The
 * key needs the session of the receipt's generation: the row keeps
 * only the current one, and a rotated generation's session is its receipts'
 * lease id (every writer sets transport_lease_id = transport_session_id).
 * Generations are per migration (a fresh UUID each), so no other migration's
 * key can be among these.
 */
export async function agentMigrationChunkObjectKeys(row: CleanupRow): Promise<string[]> {
  const db = getDb();
  const receipts = await db
    .select({
      transportGeneration: agentMigrationChunkReceipts.transportGeneration,
      leaseId: agentMigrationChunkReceipts.leaseId,
      chunkIndex: agentMigrationChunkReceipts.chunkIndex,
    })
    .from(agentMigrationChunkReceipts)
    .where(eq(agentMigrationChunkReceipts.migrationId, row.id))
    .orderBy(asc(agentMigrationChunkReceipts.transportGeneration), asc(agentMigrationChunkReceipts.chunkIndex));
  // A two-pass move's pass-1 chunks (#wg-agent-migration:#32 §00.6 (2)): same
  // rules, their own receipts and `/precopy/` key namespace.
  const precopyReceipts = await db
    .select({
      transportGeneration: agentMigrationPrecopyChunkReceipts.transportGeneration,
      leaseId: agentMigrationPrecopyChunkReceipts.leaseId,
      chunkIndex: agentMigrationPrecopyChunkReceipts.chunkIndex,
    })
    .from(agentMigrationPrecopyChunkReceipts)
    .where(eq(agentMigrationPrecopyChunkReceipts.migrationId, row.id))
    .orderBy(asc(agentMigrationPrecopyChunkReceipts.transportGeneration), asc(agentMigrationPrecopyChunkReceipts.chunkIndex));
  const sessionOf = (receipt: { transportGeneration: string; leaseId: string }) =>
    receipt.transportGeneration === row.transportGeneration && row.transportSessionId
      ? row.transportSessionId
      : receipt.leaseId;
  const keys = new Set<string>();
  for (const receipt of receipts) {
    keys.add(resumableChunkStorageKey(sessionOf(receipt), receipt.transportGeneration, receipt.chunkIndex));
  }
  for (const receipt of precopyReceipts) {
    keys.add(precopyChunkStorageKey(sessionOf(receipt), receipt.transportGeneration, receipt.chunkIndex));
  }
  // Pass 2's retransmit rounds (PLAN-twopass PR 5): each round records every
  // chunk before its PUT URL is issued, with its generation's session.
  for (const round of row.precopyRetransmits ?? []) {
    for (const chunk of round.chunks) {
      keys.add(precopyRetransmitChunkStorageKey(round.sessionId, round.migrationGeneration, round.round, chunk.index));
    }
  }
  return [...keys];
}

async function deleteKeys(
  storage: StorageBackend,
  keys: readonly string[],
  context: Pick<DurableTaskContext, "extendLease">,
): Promise<boolean> {
  for (let start = 0; start < keys.length; start += DELETE_BATCH_SIZE) {
    const batch = keys.slice(start, start + DELETE_BATCH_SIZE);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(DELETE_CONCURRENCY, batch.length) }, async () => {
      while (next < batch.length) {
        const key = batch[next++]!;
        await storage.delete(key);
      }
    }));
    // Fenced out (another replica took the task over): stop; it deletes the rest.
    if (!(await context.extendLease())) return false;
  }
  return true;
}

export async function runAgentMigrationChunkCleanup(
  payload: AgentMigrationChunkCleanupPayload,
  context: Pick<DurableTaskContext, "extendLease">,
  deps: { storage?: StorageBackend | null; now?: () => Date } = {},
): Promise<void> {
  const now = deps.now ?? currentDate;
  const [row] = await getDb()
    .select({
      id: agentMigrations.id,
      state: agentMigrations.state,
      transportSessionId: agentMigrations.transportSessionId,
      transportGeneration: agentMigrations.transportGeneration,
      transportExpiresAt: agentMigrations.transportExpiresAt,
      precopyRetransmits: agentMigrations.precopyRetransmits,
    })
    .from(agentMigrations)
    .where(eq(agentMigrations.id, payload.migrationId))
    .limit(1);
  if (!row) {
    // Deleted with its agent or server: the receipts cascaded with it, so the
    // keys are no longer known. Recorded; nothing to retry.
    recordTraceEvent("server.agent_migration.chunk_cleanup", { migration_id: payload.migrationId, outcome: "migration_gone" });
    return;
  }
  const decision = agentMigrationChunkCleanupDecision(row, now());
  if (decision.action === "wait") throw new DurableTaskDeferral(decision.delayMs, `AGENT_MIGRATION_CHUNK_CLEANUP_WAIT_${decision.reason.toUpperCase()}`);
  const storage = deps.storage === undefined ? getStorage() : deps.storage;
  // Retryable: a replica without storage configured cannot be the one to delete.
  if (!storage) throw new Error("AGENT_MIGRATION_CHUNK_CLEANUP_STORAGE_UNAVAILABLE");
  const keys = await agentMigrationChunkObjectKeys(row);
  if (!(await deleteKeys(storage, keys, context))) return;
  recordTraceEvent("server.agent_migration.chunk_cleanup", {
    migration_id: row.id,
    state: row.state,
    outcome: decision.sweepAgainInMs === null ? "deleted" : "deleted_sweep_pending",
    deleted_keys: keys.length,
  });
  if (decision.sweepAgainInMs !== null) {
    throw new DurableTaskDeferral(decision.sweepAgainInMs, "AGENT_MIGRATION_CHUNK_CLEANUP_WAIT_FINAL_SWEEP");
  }
}

const agentMigrationChunkCleanupDefinition: DurableTaskDefinition<AgentMigrationChunkCleanupPayload> = {
  ...agentMigrationChunkCleanupSpec,
  errorCode(error) {
    return error instanceof Error && /^AGENT_MIGRATION_CHUNK_CLEANUP_[A-Z_]+$/.test(error.message)
      ? error.message
      : "AGENT_MIGRATION_CHUNK_CLEANUP_STORAGE_ERROR";
  },
  async handle(payload, context) {
    await runAgentMigrationChunkCleanup(payload, context);
  },
};

// Its own recovery lane on every replica, independent of the legacy
// DURABLE_TASKS_ENABLED switch (as jointHostSideArchiveRegistry). A replica
// that does not know the kind never claims its tasks (claims filter by kind).
export const agentMigrationChunkCleanupRegistry = new DurableTaskRegistry().register(agentMigrationChunkCleanupDefinition);
