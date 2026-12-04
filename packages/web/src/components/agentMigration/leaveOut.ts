import { agentMigrationLeaveOutProblem, normalizeAgentMigrationLeaveOutPath } from "@botiverse/raft-shared";
import type { AgentMigrationLeaveOutProblem } from "@botiverse/raft-shared";
import { migrationFailureCopyCode, migrationLargestEntries } from "./errors";
import { endedComputerMigration } from "./presentation";
import type { AgentMigrationNotice } from "./realtime";

/**
 * Leaving paths out on a retry of a migration over the size limit
 * (#wg-agent-migration:#26): the person picks what not to move this time; the
 * start sends them as `leaveOut`, the server checks them and the source writes
 * them to `.raftbackupignore.user`. Shown in AgentMigrationDialog (LeaveOutPicker).
 */

/** A path offered to leave out: one the failed migration measured, with its size before compression. */
export interface LeaveOutCandidate {
  path: string;
  sizeBytes: number;
}

/** Where the source lumps paths it will not name (secrets, `.env`): nothing to pick. */
const UNNAMED_ACCOUNTING_PATH = "other/";

/**
 * The paths to offer when the agent's last migration failed for being over
 * the size limit from the Computer it is still on: the largest the source
 * measured (at most three), without ones that always move. Null when the
 * picker is not offered (no such failure, or the agent is on another Computer
 * now). An empty list still offers it: a path can be typed.
 */
export function migrationLeaveOutCandidates(
  notice: AgentMigrationNotice | null | undefined,
  sourceMachineId: string | null,
): LeaveOutCandidate[] | null {
  if (!notice || !sourceMachineId || notice.targetKind === "hosted") return null;
  if (endedComputerMigration(notice) !== "failed" || notice.sourceMachineId !== sourceMachineId) return null;
  if (migrationFailureCopyCode(notice.transportErrorCode, notice.failureReason) !== "MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE") {
    return null;
  }
  return migrationLargestEntries(notice.transportErrorMessage)
    .filter((entry) => entry.path !== UNNAMED_ACCOUNTING_PATH && agentMigrationLeaveOutProblem(entry.path) === null)
    .map((entry) => ({ path: normalizeAgentMigrationLeaveOutPath(entry.path), sizeBytes: entry.sizeBytes }));
}

/** A typed path: what it is sent as, or why it cannot be. */
export function readTypedLeaveOutPath(value: string):
  | { path: string }
  | { problem: AgentMigrationLeaveOutProblem } {
  const problem = agentMigrationLeaveOutProblem(value);
  return problem ? { problem } : { path: normalizeAgentMigrationLeaveOutPath(value) };
}
