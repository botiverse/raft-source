// Everything an `updateActivity` call carries besides the agent and its activity,
// by name: two optional fields of the same shape can never swap places
// (a positional `runningWorkers` once fit the `serviceTier` slot).
import type { CredentialHoldActivityDiagnostic, RaftCredentialHoldActivityDiagnostic, DeliveryConsumptionActivityDiagnostic, DeliveryHoldActivityDiagnostic, RuntimeErrorCode, SpawnFailureActivityDiagnostic, ToolStuckActivityDiagnostic, WakeCrashLoopActivityDiagnostic } from "@botiverse/raft-shared";
import type { AgentActivityTraceJoin } from "../utils/webAgentActivityTrace";

export type AgentActivityUpdate = {
  /** Defaults to "". */
  activityDetail?: string;
  serverSeq?: number;
  /** Defaults to Date.now(). */
  timestamp?: number;
  joinKeys?: { launchId?: string; clientSeq?: number; probeId?: string };
  activityKind?: string;
  detailKind?: string;
  traceJoin?: AgentActivityTraceJoin;
  isHeartbeat?: boolean;
  isRefreshOnly?: boolean;
  deliveryConsumption?: DeliveryConsumptionActivityDiagnostic;
  wakeCrashLoop?: WakeCrashLoopActivityDiagnostic;
  spawnFailure?: SpawnFailureActivityDiagnostic;
  toolStuck?: ToolStuckActivityDiagnostic;
  credentialHold?: CredentialHoldActivityDiagnostic;
  /** #proj-o11y:#47: the refused Raft credential (idle only). */
  raftCredentialHold?: RaftCredentialHoldActivityDiagnostic;
  /** #wg-rbac:#57: the push's errorCode. */
  errorCode?: RuntimeErrorCode;
  /** The daemon's delivery hold. */
  deliveryHold?: DeliveryHoldActivityDiagnostic;
  /** The live service tier. */
  serviceTier?: string;
  /** The live applied reasoning effort. */
  appliedReasoningEffort?: string;
  /** Its running Workers. */
  runningWorkers?: number;
};
