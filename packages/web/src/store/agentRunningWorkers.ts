// An agent whose Worker is working shows as busy (docs/contracts/worker-snapshot.md
// "Presence"): the part of an agent's display state that comes from its
// running Workers (the server's `runningWorkers`). agentStore
// `resolveAgentDisplayState` composes it.
import type { AgentActivity, AgentActivityDetailKind, RuntimeErrorCode, ServerRole } from "@botiverse/raft-shared";

import { getActivityText, getRunningWorkersText } from "../utils/activity";
import type { AgentActivityState } from "./events/agentActivityEvents";

export interface RunningWorkersDisplay {
  /**
   * How many of its Workers are working (the server's `runningWorkers`),
   * while nothing it shows comes first (an error, offline, a delivery hold,
   * a held Computer, paused). Online with Workers shows busy, "Working
   * through a Worker" (`activityPresence`, `formatAgentDisplayStateText`);
   * thinking or working itself shows its own state.
   */
  runningWorkers?: number;
  /** Another server's agent (a joint channel), or any agent to a Guest: its Workers are known only as some, never the count. */
  runningWorkersPresenceOnly?: true;
}

/**
 * The display state's Workers: none while an error or offline (the activity
 * says so), or while its deliveries are held (it can't respond, busy or not).
 * Another server's agent (`serverId` not the viewer's), or a Guest viewer
 * (the server sends a Guest 1, not the count): presence only.
 */
export function displayRunningWorkers(
  agent: { serverId?: string | null } | null | undefined,
  activityState: AgentActivityState | null | undefined,
  viewer: { id: string; role: ServerRole } | null | undefined,
): RunningWorkersDisplay | null {
  const count = activityState?.runningWorkers;
  if (!count || count <= 0) return null;
  if (activityState.activity === "offline" || activityState.activity === "error") return null;
  if (activityState.deliveryHold || activityState.credentialHold || activityState.raftCredentialHold) return null;
  const peer = Boolean(agent?.serverId && viewer && agent.serverId !== viewer.id);
  return peer || viewer?.role === "guest" ? { runningWorkers: 1, runningWorkersPresenceOnly: true } : { runningWorkers: count };
}

/** The display text: online with Workers reads "Working through ..."; anything else, its activity's own. */
export function displayActivityText(
  activity: AgentActivity,
  detail: string,
  detailKind: AgentActivityDetailKind,
  errorCode: RuntimeErrorCode | undefined,
  workers: RunningWorkersDisplay | null,
): string {
  return workers?.runningWorkers && activity === "online"
    ? getRunningWorkersText(workers.runningWorkers, workers.runningWorkersPresenceOnly === true)
    : getActivityText(activity, detail, detailKind, errorCode);
}
