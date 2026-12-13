// Worker v1 and agent migration: the move's preflight warning (never a block)
// that names the parent's running Workers (docs/contracts/worker-migration.md).
// One list builder and one text, for the batch card's
// `workers_running` check (server agentMigrationBatchPrecheck.ts) and the
// single move's dialog (web AgentMigrationDialog.tsx, from `GET
// /api/agents/:id/workers`). A snapshot when the card or dialog is read: the
// move's stop ends whatever runs then (daemon core.ts `stopMovingAgent`), so
// confirmation does not check again.

import { RUNNING_WORKERS_FRESH_MS, type WorkersSnapshotWireRow } from "./workersSnapshot";

/** A running Worker as the warning names it: its name and the conversation it works on. */
export interface AgentMigrationRunningWorker {
  /** `w1`. */
  id: string;
  /** `#eng:#7`; null when it holds no full conversation (#22). */
  conversation: string | null;
}

/** The batch card's check name for it. Its status is `warn`: `ok` only looks at `fail`. */
export const AGENT_MIGRATION_WORKERS_RUNNING_CHECK = "workers_running";

/** Workers the text names before `and N more`. */
export const AGENT_MIGRATION_RUNNING_WORKERS_NAMED = 5;

type Row = Pick<WorkersSnapshotWireRow, "agentId" | "worker" | "state" | "object" | "conversations">;

/**
 * The agent's running (or starting) Workers, in snapshot order, from its
 * Computer's last Workers snapshot. Empty when none, or when the snapshot is
 * unknown or older than RUNNING_WORKERS_FRESH_MS (`receivedAtMs` null): the
 * warning is told only of what is known to run now.
 */
export function agentMigrationRunningWorkers(input: {
  agentId: string;
  rows: readonly Row[] | null | undefined;
  receivedAtMs: number | null | undefined;
  nowMs: number;
}): AgentMigrationRunningWorker[] {
  if (!input.rows || input.receivedAtMs == null || !Number.isFinite(input.receivedAtMs)) return [];
  if (input.nowMs - input.receivedAtMs > RUNNING_WORKERS_FRESH_MS) return [];
  return input.rows
    .filter((row) => row.agentId === input.agentId && (row.state === "running" || row.state === "starting"))
    .map((row) => ({
      id: row.worker,
      conversation: row.object ?? row.conversations?.find((holding) => holding.mode === "full")?.object ?? row.conversations?.[0]?.object ?? null,
    }));
}

/**
 * The warning, one line (the batch card's `message` and the single move's
 * dialog line): which Workers, and what the move does to them. Null with none.
 */
export function formatAgentMigrationRunningWorkersWarning(workers: readonly AgentMigrationRunningWorker[]): string | null {
  if (workers.length === 0) return null;
  const named = workers.slice(0, AGENT_MIGRATION_RUNNING_WORKERS_NAMED)
    .map((worker) => (worker.conversation ? `${worker.id} (${worker.conversation})` : worker.id));
  const more = workers.length - named.length;
  const list = more > 0 ? `${named.join(", ")} and ${more} more` : named.join(", ");
  const one = workers.length === 1;
  return `${one ? "1 Worker is" : `${workers.length} Workers are`} running: ${list}. Moving ends ${one ? "it" : "them"} and cuts off ${one ? "its" : "their"} unfinished turn; work left in ${one ? "its directory" : "their directories"} and messages ${one ? "it" : "they"} had not finished go with the agent to the new Computer.`;
}
