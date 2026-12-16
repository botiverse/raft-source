import { isRuntimeErrorCode, sameDeliveryHold } from "@botiverse/raft-shared";
import type { AgentActivityDetailKind, CredentialHoldActivityDiagnostic, RaftCredentialHoldActivityDiagnostic, DeliveryConsumptionActivityDiagnostic, DeliveryHoldActivityDiagnostic, RuntimeErrorCode, SpawnFailureActivityDiagnostic, ToolStuckActivityDiagnostic, WakeCrashLoopActivityDiagnostic } from "@botiverse/raft-shared";

import type { AgentActivityState } from "./agentActivityEvents";

/**
 * The daemon holds the agent's deliveries (credential invalid, provider
 * limit): it can't respond, whatever the activity. Every frame of a current
 * daemon states it, and the coarse state carries it; a later activity
 * without it means "not held". An older daemon never sends it.
 */
export interface DeliveryHoldCarrier {
  deliveryHold?: DeliveryHoldActivityDiagnostic;
  /** The session's reported live service tier (e.g. `default`, `priority`, `fast`), when known. */
  serviceTier?: string;
  /** The session's reported live applied reasoning effort (e.g. `medium`, `high`), when known. */
  appliedReasoningEffort?: string;
}

/**
 * How many of the agent's Workers are working (the server's `runningWorkers`;
 * a joint channel's peer agent: 1 for some, never the count). Every push and
 * read states it; one without it means none.
 */
export interface RunningWorkersCarrier {
  runningWorkers?: number;
}

/**
 * #proj-o11y:#47: the server refuses the agent's Raft credential and its
 * Computer could not get it a new one. Present only while detailKind ===
 * "idle"; the daemon states it on every idle frame while it lasts, so a later
 * frame without it means it ended. An older daemon never sends it. Clients get
 * the reason only (the server strips the refusal code).
 */
export interface RaftCredentialHoldCarrier {
  raftCredentialHold?: RaftCredentialHoldActivityDiagnostic;
}

/** A positive whole count, or nothing. */
export function runningWorkersOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** Whether two states hold the same delivery hold, live service tier, and live reasoning effort (absent equals absent). */
export function sameDeliveryHoldCarrier(a: DeliveryHoldCarrier & RaftCredentialHoldCarrier | undefined, b: DeliveryHoldCarrier & RaftCredentialHoldCarrier | undefined): boolean {
  return sameDeliveryHold(a?.deliveryHold, b?.deliveryHold)
    && a?.raftCredentialHold?.reason === b?.raftCredentialHold?.reason
    && a?.serviceTier === b?.serviceTier
    && a?.appliedReasoningEffort === b?.appliedReasoningEffort;
}

/** The typed carriers an activity snapshot (socket push or REST read) may bring. */
export interface ActivityTypedCarriers extends DeliveryHoldCarrier, RunningWorkersCarrier, RaftCredentialHoldCarrier {
  deliveryConsumption?: DeliveryConsumptionActivityDiagnostic;
  wakeCrashLoop?: WakeCrashLoopActivityDiagnostic;
  spawnFailure?: SpawnFailureActivityDiagnostic;
  toolStuck?: ToolStuckActivityDiagnostic;
  credentialHold?: CredentialHoldActivityDiagnostic;
  /** #wg-rbac:#57: the error's code (REST `activityErrorCode`; the socket's `errorCode`). */
  activityErrorCode?: RuntimeErrorCode;
}

/**
 * task #1116 / #1119: REST snapshots carry a typed carrier only with its own
 * activityDetailKind; attach each there and nowhere else.
 */
export function withTypedCarriers(state: AgentActivityState, carriers: ActivityTypedCarriers): AgentActivityState {
  // task #25: not tied to a detail kind; rides with any activity.
  if (carriers.toolStuck) state = { ...state, toolStuck: carriers.toolStuck };
  // Not tied to a detail kind either: the daemon holds its deliveries.
  if (carriers.deliveryHold) state = { ...state, deliveryHold: carriers.deliveryHold };
  // Not tied to a detail kind either: the session's reported live service tier and applied reasoning effort.
  if (carriers.serviceTier) state = { ...state, serviceTier: carriers.serviceTier };
  if (carriers.appliedReasoningEffort) state = { ...state, appliedReasoningEffort: carriers.appliedReasoningEffort };
  const runningWorkers = runningWorkersOf(carriers.runningWorkers);
  if (runningWorkers) state = { ...state, runningWorkers };
  // #wg-rbac:#57: the code rides only an error (a known code; a newer one is none).
  if (state.activity === "error" && isRuntimeErrorCode(carriers.activityErrorCode)) {
    state = { ...state, errorCode: carriers.activityErrorCode };
  }
  if (state.detailKind === "delivery_unconsumed" && carriers.deliveryConsumption) {
    return { ...state, deliveryConsumption: carriers.deliveryConsumption };
  }
  if (state.detailKind === "wake_crash_loop_blocked" && carriers.wakeCrashLoop) {
    return { ...state, wakeCrashLoop: carriers.wakeCrashLoop };
  }
  // task #1123: the daemon's typed spawn-failure reason rides runtime_unavailable.
  if (state.detailKind === "runtime_unavailable" && carriers.spawnFailure) {
    return { ...state, spawnFailure: carriers.spawnFailure };
  }
  // Reconciler step 4b: the held notice's typed reason rides idle.
  if (state.detailKind === "idle" && carriers.credentialHold) {
    state = { ...state, credentialHold: carriers.credentialHold };
  }
  // #proj-o11y:#47: so does the refused Raft credential.
  if (state.detailKind === "idle" && carriers.raftCredentialHold) {
    state = { ...state, raftCredentialHold: carriers.raftCredentialHold };
  }
  return state;
}

/**
 * The socket push's carriers, kept next to the state they describe (mutates
 * the fresh `nextActivity`, so a later plain activity naturally drops them).
 */
export function attachSocketTypedCarriers(nextActivity: AgentActivityState, detailKind: AgentActivityDetailKind, event: ActivityTypedCarriers): void {
  // task #1116: attached only for the delivery_unconsumed frame.
  if (detailKind === "delivery_unconsumed" && event.deliveryConsumption) {
    nextActivity.deliveryConsumption = event.deliveryConsumption;
  }
  // task #1119: same rule for the server's wake crash-loop carrier.
  if (detailKind === "wake_crash_loop_blocked" && event.wakeCrashLoop) {
    nextActivity.wakeCrashLoop = event.wakeCrashLoop;
  }
  // task #1123: same rule for the typed spawn-failure reason.
  if (detailKind === "runtime_unavailable" && event.spawnFailure) {
    nextActivity.spawnFailure = event.spawnFailure;
  }
  // #wg-rbac:#57: the code rides only an error frame.
  if (nextActivity.activity === "error" && isRuntimeErrorCode(event.activityErrorCode)) {
    nextActivity.errorCode = event.activityErrorCode;
  }
  // task #25: any frame may carry it; a frame without it means "not stuck".
  if (event.toolStuck) {
    nextActivity.toolStuck = event.toolStuck;
  }
  // Any frame (and the coarse state) may carry it; one without it means "not held".
  if (event.deliveryHold) {
    nextActivity.deliveryHold = event.deliveryHold;
  }
  // Any frame (and the coarse state) may carry the session's live service tier and applied reasoning effort.
  if (event.serviceTier) {
    nextActivity.serviceTier = event.serviceTier;
  }
  if (event.appliedReasoningEffort) {
    nextActivity.appliedReasoningEffort = event.appliedReasoningEffort;
  }
  // Any frame (and the coarse state) states it; one without it means none.
  const runningWorkers = runningWorkersOf(event.runningWorkers);
  if (runningWorkers) nextActivity.runningWorkers = runningWorkers;
  // Reconciler step 4b: the held notice's reason rides only an idle frame.
  if (detailKind === "idle" && event.credentialHold) {
    nextActivity.credentialHold = event.credentialHold;
  }
  // #proj-o11y:#47: so does the refused Raft credential.
  if (detailKind === "idle" && event.raftCredentialHold) {
    nextActivity.raftCredentialHold = event.raftCredentialHold;
  }
}
