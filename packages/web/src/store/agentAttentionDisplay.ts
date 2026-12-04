import type { AgentActivity, AgentActivityDetailKind, AgentRuntimeErrorState, Readiness } from "@botiverse/raft-shared";
import { getActivityText, readinessAttentionOf, storedStartFailureAttentionOf } from "../utils/activity";
import type { AgentAttention } from "../utils/activity";
import type { AgentActivityState } from "./events/agentActivityEvents";
import type { AgentDisplayState } from "./agentStore";

/** The agent fields the attention states read. */
interface AttentionAgent {
  status: "active" | "inactive" | "stopped";
  runtime?: string;
  model?: string;
  readiness?: Readiness;
  lastRuntimeError?: AgentRuntimeErrorState | null;
}

/**
 * The error light for `attention`, keeping the activity's detail and kind (the
 * status badge's copy reads them). Its words are `formatAgentDisplayStateText`'s
 * (localized); the English `activityText` only says "Error".
 */
function attentionDisplayState(
  attention: AgentAttention,
  activityState: AgentActivityState | null | undefined,
  fallback: { detail?: string; detailKind?: AgentActivityDetailKind } = {},
): AgentDisplayState {
  const activityDetail = activityState?.activityDetail || fallback.detail || "";
  return {
    activity: "error",
    activityDetail,
    activityDetailKind: activityState?.detailKind ?? fallback.detailKind ?? "none",
    activityText: getActivityText("error"),
    isOnline: false,
    attention,
  };
}

/**
 * #triage:#655: someone must act before the agent can work (its readiness is
 * blocked): the error light and the readiness's title, whatever its last
 * activity, as its status badge shows. A Computer offline stays offline.
 */
export function readinessAttentionDisplay(
  agent: AttentionAgent | null | undefined,
  activityState: AgentActivityState | null | undefined,
): AgentDisplayState | null {
  const readiness = readinessAttentionOf(agent?.readiness);
  return readiness ? attentionDisplayState({ kind: "readiness", readiness, runtimeId: agent?.runtime ?? null }, activityState) : null;
}

/**
 * #triage:#655: offline after a failed start only a person gets out of
 * (model_unsupported, ...): it will not wake on its next message, so the
 * error light and the failed start's copy, not the offline light. A person's
 * stop is its own state. Cleared with the stored error (the next good start,
 * a runtime or model change).
 */
export function startFailureAttentionDisplay(
  agent: AttentionAgent | null | undefined,
  activityState: AgentActivityState | null | undefined,
  activity: AgentActivity,
): AgentDisplayState | null {
  if (activity !== "offline" || !agent || agent.status === "stopped") return null;
  const spawnFailure = storedStartFailureAttentionOf(agent.lastRuntimeError, activityState?.spawnFailure, agent.model);
  return spawnFailure
    // Before any activity loaded: what the server serves a failed start (offline + runtime_unavailable).
    ? attentionDisplayState({ kind: "start_failure", spawnFailure }, activityState, { detail: agent.lastRuntimeError?.message, detailKind: "runtime_unavailable" })
    : null;
}
