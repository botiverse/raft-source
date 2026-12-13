import { type DatabaseExecutor } from "../db/index";
import {
  DurableTaskPermanentError,
  durableTaskKind,
  enqueueDurableTask,
  type DurableTaskSpec,
} from "./durableTasks";

// #wg-agent-migration:#34: the bundle chunks a migration uploads to object
// storage are deleted once the migration ended. The producer half lives here,
// apart from the handler (agentMigrationChunkCleanup.ts), so
// agentMigrationService can write the task without an import cycle.

export interface AgentMigrationChunkCleanupPayload {
  migrationId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** While the migration is still running the task only re-checks it this often (a deferral, no attempt spent). */
export const AGENT_MIGRATION_CHUNK_CLEANUP_POLL_MS = 5 * 60_000;

export const agentMigrationChunkCleanupSpec: DurableTaskSpec<AgentMigrationChunkCleanupPayload> = {
  kind: durableTaskKind("agent_migration.chunk_cleanup"),
  payloadVersion: 1,
  // Longest gap between extendLease() calls: one batch of chunk deletes.
  leaseMs: 2 * 60_000,
  // Real failures only (storage errors); waiting for the migration to end defers and spends none.
  maxAttempts: 10,
  decode(payload, version) {
    if (
      version !== 1
      || typeof payload !== "object"
      || payload === null
      || !("migrationId" in payload)
      || typeof payload.migrationId !== "string"
      || !UUID.test(payload.migrationId)
    ) {
      throw new DurableTaskPermanentError("AGENT_MIGRATION_CHUNK_CLEANUP_PAYLOAD_INVALID");
    }
    return { migrationId: payload.migrationId };
  },
};

/**
 * Written in the transaction that creates the migration, so every migration
 * that can upload chunks owns exactly one cleanup obligation from its first
 * moment, whichever way it later ends. Migrations created before this shipped
 * have none: their objects are left alone (stock cleanup is a separate, human
 * decision).
 */
export async function enqueueAgentMigrationChunkCleanup(
  executor: DatabaseExecutor,
  migrationId: string,
  now: Date,
): Promise<void> {
  await enqueueDurableTask(executor, {
    definition: agentMigrationChunkCleanupSpec,
    payload: { migrationId },
    now,
    dueAt: new Date(now.getTime() + AGENT_MIGRATION_CHUNK_CLEANUP_POLL_MS),
  });
}
