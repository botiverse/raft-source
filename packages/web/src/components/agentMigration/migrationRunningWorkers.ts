// The single move's running-Workers line (shared agentMigrationWorkers.ts, the
// batch card's `workers_running` text): the agent's Workers as its Computer's
// last snapshot names them (`GET /api/agents/:id/workers`, the Workers
// panel's read), read once when the dialog opens. A warning, never a block:
// the move's stop ends whatever runs then. Nothing is shown when the read
// fails or the snapshot is unknown or stale.
import { useEffect, useState } from "react";
import { agentMigrationRunningWorkers, formatAgentMigrationRunningWorkersWarning } from "@botiverse/raft-shared";
import type { WorkersReadResponse } from "@botiverse/raft-shared";
import api from "../../api/client";

/** The line for this read, or null (none running, unknown, stale). */
export function migrationRunningWorkersLine(agentId: string, read: WorkersReadResponse | null | undefined, nowMs: number): string | null {
  if (!read || read.status !== "known" || read.stale) return null;
  return formatAgentMigrationRunningWorkersWarning(agentMigrationRunningWorkers({ agentId, rows: read.workers, receivedAtMs: nowMs - Math.max(0, read.ageMs), nowMs }));
}

export function useMigrationRunningWorkersLine(agentId: string, enabled: boolean): string | null {
  // The line with the agent it was read for: another agent's (or a read while disabled) is not shown.
  const [read, setRead] = useState<{ agentId: string; line: string | null } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    api.get<WorkersReadResponse>(`/agents/${agentId}/workers`).then(
      ({ data }) => { if (current) setRead({ agentId, line: migrationRunningWorkersLine(agentId, data, Date.now()) }); },
      () => {},
    );
    return () => { current = false; };
  }, [agentId, enabled]);
  return enabled && read?.agentId === agentId ? read.line : null;
}
