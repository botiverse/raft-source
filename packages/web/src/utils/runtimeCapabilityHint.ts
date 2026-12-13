import { getRuntimeRaftCapabilities, isRecommendedRuntime } from "@botiverse/raft-shared";
import type { ResolvedRuntimeRaftCapabilities, RuntimeRaftCapabilities } from "@botiverse/raft-shared";
import type { MessageId } from "../i18n/messages/en";

/**
 * The hint for a runtime in the runtime pickers (under the chosen runtime's
 * select; under its name in server setup's rows): what the runtime's
 * missing Raft capabilities cost. Prefers the server/Computer-reported
 * capabilities (`option.raftCapabilities`), falling back to the shared
 * `RUNTIME_RAFT_CAPABILITIES` table for older servers. One whole message per
 * combination, so each language words it as one sentence.
 * A combination no runtime has yet maps to nothing: add its copy here when a
 * runtime has it (runtimeCapabilityHint.test.ts fails until then).
 */
const HINTS: Readonly<Record<string, MessageId>> = {
  // What is missing: steering (mid-turn), sub-agents, compaction (reported).
  "subagents": "runtime.capabilityHint.noSubagents",
  "compaction": "runtime.capabilityHint.compactionUnreported",
  "subagents+compaction": "runtime.capabilityHint.noSubagentsCompactionUnreported",
  "steering+compaction": "runtime.capabilityHint.noSteeringCompactionUnreported",
  "steering+subagents": "runtime.capabilityHint.noSteeringNoSubagents",
  "steering+subagents+compaction": "runtime.capabilityHint.noSteeringNoSubagentsCompactionUnreported",
};

/** The capabilities a runtime lacks, as a HINTS key ("" when it has them all). */
export function missingRuntimeCapabilities(capabilities: RuntimeRaftCapabilities): string {
  return [
    capabilities.midTurnSteering ? null : "steering",
    capabilities.subagents ? null : "subagents",
    capabilities.compactionReported ? null : "compaction",
  ].filter(Boolean).join("+");
}

function resolveCapabilities(
  runtimeId: string,
  capabilities?: ResolvedRuntimeRaftCapabilities | RuntimeRaftCapabilities | null,
): RuntimeRaftCapabilities | undefined {
  if (capabilities && typeof capabilities === "object") return capabilities;
  return getRuntimeRaftCapabilities(runtimeId);
}

/** The hint's message for a runtime, or null when it has every capability (or Raft doesn't know it). */
export function runtimeCapabilityHintId(
  runtimeId: string,
  capabilities?: ResolvedRuntimeRaftCapabilities | RuntimeRaftCapabilities | null,
): MessageId | null {
  const resolved = resolveCapabilities(runtimeId, capabilities);
  if (!resolved) return null;
  return HINTS[missingRuntimeCapabilities(resolved)] ?? null;
}

/**
 * A deprecated runtime's hint in the pickers, for one that has somewhere
 * specific to move: Pi (Legacy SDK) was the bundled Pi runtime before Pi
 * moved to the user's own pi CLI (cs87, #triage:#793).
 */
const DEPRECATED_RUNTIME_HINTS: Readonly<Record<string, MessageId>> = {
  "pi-sdk": "runtime.deprecatedHint.piSdk",
};

/**
 * The profile's warning for an agent on a deprecated (not retired) runtime:
 * Pi (Legacy SDK) says nothing changed and how to move; any other one says
 * new agents can't pick it.
 */
export function deprecatedRuntimeWarningId(runtimeId: string): MessageId {
  return runtimeId === "pi-sdk" ? "agent.detail.piSdkRuntimeWarning" : "agent.detail.deprecatedRuntimeWarning";
}

/**
 * Limited: the runtime can't take new messages while it is working (no
 * mid-turn steering), so the pickers badge it where Recommended goes (cindyz,
 * #triage:#524). From the live capabilities (or bundled fallback), not a list;
 * a runtime Raft doesn't know is not limited.
 */
export function isLimitedRuntime(
  runtimeId: string,
  capabilities?: ResolvedRuntimeRaftCapabilities | RuntimeRaftCapabilities | null,
): boolean {
  return resolveCapabilities(runtimeId, capabilities)?.midTurnSteering === false;
}

/**
 * Whether a Recommended runtime still shows a limitation hint: only when a
 * Computer explicitly reported a missing capability (`source === "machine"`).
 * Default-table fallbacks (`source === "default"` or absent) keep Recommended
 * runtimes hint-free (#proj-runtime:#94).
 */
export function isMachineReportedCapabilities(
  capabilities?: ResolvedRuntimeRaftCapabilities | RuntimeRaftCapabilities | null,
): capabilities is ResolvedRuntimeRaftCapabilities {
  return Boolean(capabilities && "source" in capabilities && capabilities.source === "machine");
}

/**
 * A picker row's guidance: Recommended for Claude Code and Codex, Limited for
 * a non-recommended runtime without mid-turn steering (each a badge after the
 * name in the list), and the hint (the field's description once it is chosen)
 * for any non-recommended runtime with missing capabilities, or for a
 * recommended runtime whose Computer explicitly reported missing capabilities
 * (`source === "machine"`). A runtime this server lists as deprecated keeps
 * its deprecated label alone, except Pi (Legacy SDK), whose hint says it still
 * runs and how to move to Pi or Built-in Pi (cs87, #triage:#793).
 */
export function runtimePickerGuidance(
  runtimeId: string,
  deprecated: boolean,
  formatMessage: (descriptor: { id: MessageId }) => string,
  capabilities?: ResolvedRuntimeRaftCapabilities | RuntimeRaftCapabilities | null,
): { recommended?: true; limited?: true; hint?: string } {
  if (deprecated) {
    const deprecatedHintId = DEPRECATED_RUNTIME_HINTS[runtimeId];
    return deprecatedHintId ? { hint: formatMessage({ id: deprecatedHintId }) } : {};
  }
  const hintId = runtimeCapabilityHintId(runtimeId, capabilities);
  if (isRecommendedRuntime(runtimeId)) {
    return {
      recommended: true,
      ...(isMachineReportedCapabilities(capabilities) && hintId ? { hint: formatMessage({ id: hintId }) } : {}),
    };
  }
  return {
    ...(isLimitedRuntime(runtimeId, capabilities) ? { limited: true as const } : {}),
    ...(hintId ? { hint: formatMessage({ id: hintId }) } : {}),
  };
}

/**
 * Whether a model id (or typed display label) selects Antigravity's
 * dual-model Orchestrator (`gemini-pro-orchestrator`, `-neon`, `-argon`,
 * `-g1-pro`, or typed `"Orchestrator (...)"`).
 */
export function isAntigravityOrchestratorModel(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return /^gemini-pro-orchestrator(?:$|-)/.test(normalized)
    || /^orchestrator(?:\s*\(|$)/.test(normalized);
}

/**
 * Model-specific hint for a runtime's Model field, or null when the selected
 * model has no extra Raft-specific caveat.
 */
export function runtimeModelHintId(runtimeId: string | undefined, modelId: string): MessageId | null {
  if (runtimeId === "antigravity" && isAntigravityOrchestratorModel(modelId)) {
    return "runtime.modelHint.antigravityOrchestrator";
  }
  return null;
}
