import {
  type CredentialHoldActivityDiagnostic,
  type RaftCredentialHoldActivityDiagnostic,
  type AgentWaitNoticeDiagnostic,
  type DeliveryHoldActivityDiagnostic,
  type DeliveryConsumptionActivityDiagnostic,
  type AgentActivityDetailKind,
  type AgentActivityKind,
  type DaemonTrajectoryEntry,
  isAgentActivityDetailKind,
  type MachineToServerMessage,
  type RuntimeErrorActivityDiagnostic,
  type ToolStuckActivityDiagnostic,
  type TrajectoryEntry,
} from "@botiverse/raft-shared";

export type DaemonActivityInput = {
  agentId: string;
  activityKind: AgentActivityKind;
  detail: string;
  detailKind: AgentActivityDetailKind | string | undefined;
  entries?: readonly TrajectoryEntry[];
  launchId?: string;
  daemonInstanceId?: string;
  probeId?: string;
  clientSeq?: number;
  producerFactId?: string;
  observedAtMs?: number;
  isHeartbeat: boolean;
  runtimeError?: RuntimeErrorActivityDiagnostic;
  providerRequest?: import("@botiverse/raft-shared").ProviderRequestActivity;
  deliveryConsumption?: DeliveryConsumptionActivityDiagnostic;
  toolStuck?: ToolStuckActivityDiagnostic;
  /** Reconciler step 4b: only on the idle frame that shows the credential-invalid held notice. */
  credentialHold?: CredentialHoldActivityDiagnostic;
  /** #proj-o11y:#47: only on idle frames, while the agent's Raft credential is refused and could not be renewed. */
  raftCredentialHold?: RaftCredentialHoldActivityDiagnostic;
  /** The agent's delivery hold, on every frame while it lasts (DAEMON_CAPABILITY_DELIVERY_HOLD_V1). */
  deliveryHold?: DeliveryHoldActivityDiagnostic;
  /** #proj-runtime:#108: a long wait the owner is told about, on every frame while it lasts. */
  waitNotice?: AgentWaitNoticeDiagnostic;
  /** The session's reported live service tier (e.g. `default`, `priority`, `fast`). */
  serviceTier?: string;
  /** The session's reported live applied reasoning effort (e.g. `medium`, `high`). */
  appliedReasoningEffort?: string;
};

export type DaemonActivityDrop = {
  agentId: string;
  activity: AgentActivityKind;
  detailKind: string;
  reason: "unknown_activity_detail_kind" | "non_fact_activity_detail_kind";
  isHeartbeat: boolean;
};

export type RuntimeTrajectoryKind = "thinking" | "text";

export type DaemonActivityBuildResult =
  | { ok: true; message: Extract<MachineToServerMessage, { type: "agent:activity" }>; entries?: DaemonTrajectoryEntry[] }
  | { ok: false; drop: DaemonActivityDrop };

const NON_FACT_ACTIVITY_DETAIL_KINDS = new Set<AgentActivityDetailKind>([
  "none",
  "daemon_activity",
  "external_activity",
  "slock_action",
  "other",
]);

export function normalizeDaemonActivityEntries(entries: readonly TrajectoryEntry[]): DaemonTrajectoryEntry[] {
  return entries.map((entry) => {
    if (entry.kind !== "status") return entry;
    const { activity: _activity, activityKind: _activityKind, ...rest } = entry;
    return rest;
  });
}

export function daemonActivityDropTraceAttrs(drop: DaemonActivityDrop): Record<string, unknown> {
  return {
    agentId: drop.agentId,
    activity: drop.activity,
    detail_kind: drop.detailKind,
    reason: drop.reason,
    is_heartbeat: drop.isHeartbeat,
  };
}

export function trajectoryActivityProjection(kind: RuntimeTrajectoryKind): {
  activityKind: AgentActivityKind;
  detailKind: AgentActivityDetailKind;
} {
  return kind === "thinking"
    ? { activityKind: "thinking", detailKind: "thinking_started" }
    : { activityKind: "working", detailKind: "model_response_started" };
}

export function runtimeEventEndsThinking(kind: string): boolean {
  return kind === "text"
    || kind === "tool_call"
    || kind === "tool_output"
    || kind === "compaction_started"
    || kind === "compaction_finished"
    || kind === "review_started"
    || kind === "review_finished"
    || kind === "turn_end"
    || kind === "error";
}

export function buildDaemonActivityMessage(input: DaemonActivityInput): DaemonActivityBuildResult {
  const detailKind = input.detailKind;
  if (typeof detailKind !== "string" || !isAgentActivityDetailKind(detailKind)) {
    return {
      ok: false,
      drop: {
        agentId: input.agentId,
        activity: input.activityKind,
        detailKind: typeof detailKind === "string" ? detailKind : "non_string",
        reason: "unknown_activity_detail_kind",
        isHeartbeat: input.isHeartbeat,
      },
    };
  }
  if (NON_FACT_ACTIVITY_DETAIL_KINDS.has(detailKind)) {
    return {
      ok: false,
      drop: {
        agentId: input.agentId,
        activity: input.activityKind,
        detailKind,
        reason: "non_fact_activity_detail_kind",
        isHeartbeat: input.isHeartbeat,
      },
    };
  }

  const entries = input.entries ? normalizeDaemonActivityEntries(input.entries) : undefined;
  return {
    ok: true,
    entries,
    message: {
      type: "agent:activity",
      agentId: input.agentId,
      detail: input.detail,
      detailKind,
      ...(entries ? { entries } : {}),
      ...(input.launchId ? { launchId: input.launchId } : {}),
      ...(input.daemonInstanceId ? { daemonInstanceId: input.daemonInstanceId } : {}),
      ...(input.probeId ? { probeId: input.probeId } : {}),
      ...(typeof input.clientSeq === "number" ? { clientSeq: input.clientSeq } : {}),
      ...(input.producerFactId ? { producerFactId: input.producerFactId } : {}),
      ...(typeof input.observedAtMs === "number" ? { observedAtMs: input.observedAtMs } : {}),
      isHeartbeat: input.isHeartbeat,
      ...(input.runtimeError ? { runtimeError: input.runtimeError } : {}),
      ...(input.providerRequest ? { providerRequest: input.providerRequest } : {}),
      ...(input.deliveryConsumption ? { deliveryConsumption: input.deliveryConsumption } : {}),
      ...(input.toolStuck ? { toolStuck: input.toolStuck } : {}),
      ...(input.credentialHold ? { credentialHold: input.credentialHold } : {}),
      ...(input.raftCredentialHold ? { raftCredentialHold: input.raftCredentialHold } : {}),
      ...(input.deliveryHold ? { deliveryHold: input.deliveryHold } : {}),
      ...(input.waitNotice ? { waitNotice: input.waitNotice } : {}),
      ...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
      ...(input.appliedReasoningEffort ? { appliedReasoningEffort: input.appliedReasoningEffort } : {}),
    },
  };
}
