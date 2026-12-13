// Inputs come from one snapshot of the serving fleet. Votes are scoped to
// this deployment and keyed by task identity, never counted by key scan.
export interface HistoryFleetObservation {
  observedAtMs: number;
  desiredCount: number;
  servingTaskIds: readonly string[];
  rolloutComplete: boolean;
  // Database clock at the last acknowledged primary heartbeat. Preserve
  // microseconds so a commit just before the heartbeat cannot pass by rounding.
  primaryCommitMicros: bigint | null;
  healthyProbeAtMs: ReadonlyMap<string, number>;
  unavailableProbeAtMs: ReadonlyMap<string, number>;
}

export interface HistoryReplayObservation {
  observedAtMs: number;
  receivedWalFullyReplayed: boolean;
  replayCommitMicros: bigint | null;
}

// 5s probes. Missing reports remain in the denominator for three intervals.
// Warden and Tenny accepted this maximum missed-commit window. Widening it can expose revoked access.
export const HISTORY_REPLAY_TOLERANCE_US = 300_000n;
const VOTE_LIFETIME_MS = 15_000;


function fresh(at: number, now: number, lifetime: number): boolean {
  return Number.isSafeInteger(at) && at >= 0 && at <= now && now - at < lifetime;
}

export function hasHistoryReplicaQuorum(
  taskId: string,
  fleet: HistoryFleetObservation | null,
  now: number,
): boolean {
  if (!fleet || !fleet.rolloutComplete || !fresh(fleet.observedAtMs, now, VOTE_LIFETIME_MS)) return false;
  const serving = new Set(fleet.servingTaskIds);
  if (!taskId || !serving.has(taskId) || serving.has("") || serving.size !== fleet.servingTaskIds.length) return false;
  // A positive probe, even from a task the inventory missed, vetoes reads.
  for (const at of fleet.healthyProbeAtMs.values()) {
    if (fresh(at, now, VOTE_LIFETIME_MS) || at > now) return false;
  }
  let unavailable = 0;
  for (const id of serving) {
    const at = fleet.unavailableProbeAtMs.get(id);
    if (at !== undefined && fresh(at, now, VOTE_LIFETIME_MS)) unavailable++;
    else if (id === taskId) return false;
  }
  return Number.isSafeInteger(fleet.desiredCount) && fleet.desiredCount === serving.size
    && unavailable > fleet.desiredCount / 2;
}

/** Structural view of #48's process snapshot. Request errors contribute only to fastFail. */
export interface HistoryPrimarySnapshot {
  fastFail: boolean;
  consecutiveProbeFailures: number;
  lastProbeAtMs: number | null;
  firstFailedProbeAtMs: number | null;
}

export function canReadHistoryReplica(
  primary: HistoryPrimarySnapshot,
  taskId: string,
  fleet: HistoryFleetObservation | null,
  current: HistoryReplayObservation | null,
  now: number,
): boolean {
  return primary.fastFail && primary.consecutiveProbeFailures >= 3
    && primary.lastProbeAtMs !== null && fresh(primary.lastProbeAtMs, now, VOTE_LIFETIME_MS)
    && primary.firstFailedProbeAtMs !== null && primary.firstFailedProbeAtMs <= primary.lastProbeAtMs
    && fleet !== null && fleet.primaryCommitMicros !== null && fleet.primaryCommitMicros > 0n
    && current !== null && current.replayCommitMicros !== null
    && current.replayCommitMicros >= fleet.primaryCommitMicros - HISTORY_REPLAY_TOLERANCE_US
    && current.replayCommitMicros <= fleet.primaryCommitMicros + HISTORY_REPLAY_TOLERANCE_US
    && hasHistoryReplicaQuorum(taskId, fleet, now)
    && current.receivedWalFullyReplayed && fresh(current.observedAtMs, now, 5_000);
}
