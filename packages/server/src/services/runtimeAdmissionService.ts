import {
  OAR_ONLY_RUNTIME_IDS,
  RAFT_CLIENT_CAPABILITIES_HEADER,
  RUNTIME_RAFT_CAPABILITIES_BY_HOST,
  getExistingAgentRuntimeOptions,
  getRuntimeCapabilityRecord,
  getRuntimeDefaultCapabilityHost,
  getSetupRuntimeOptions,
  hasRuntimeOptionsCapabilitiesCapability,
  isRuntimeDeprecated,
  isRuntimeSelectableForNewAgent,
  RUNTIMES,
  type ReportedRuntimeHostCapabilities,
  type ResolvedRuntimeRaftCapabilities,
  type RuntimeAdmissionReason,
  type RuntimeCapabilityHostRoute,
  type RuntimeInfo,
  type RuntimeSelectionOption,
} from "@botiverse/raft-shared";
import { agentRuntimeOarFeatureFlagKey, evaluateFeatureFlags } from "./featureFlagService";
import { runtimeFormV1Entry } from "./runtimeFormDefinitionService";
import { RUNTIME_FORM_V2_MARKER, runtimeFormV2Entry } from "./runtimeFormV2Registry";

/**
 * Released mobile apps (1.12, 1.13) decode runtime options STRICTLY: any key
 * they do not know fails the whole catalog (`computer_runtime_options_contract_mismatch`),
 * so the create-agent runtime list never opens. Both `runtimeFormV2` and
 * `raftCapabilities` are therefore opt-in: only a client that asks for them
 * (`X-Raft-Runtime-Form-V2: 1`, `X-Raft-Client-Capabilities: runtime-options-capabilities@1`)
 * receives them; everyone else gets the pre-v2 key set unchanged.
 */
export interface RuntimeOptionProjection {
  includeRuntimeFormV2Marker: boolean;
  includeRaftCapabilities?: boolean;
}

const NO_RUNTIME_FORM_V2_MARKER: RuntimeOptionProjection = { includeRuntimeFormV2Marker: false };

/**
 * Per-machine and per-server inputs used to resolve `option.raftCapabilities`
 * (`docs/contracts/runtime-capabilities.md`).
 */
export interface RuntimeCapabilityResolutionContext {
  /**
   * Effective host route (`"oar"` or `"legacy"`) selected for each runtime on
   * this server + machine. Produced by `agentRuntimeOarRequestedFor`, so `"oar"`
   * is only set when the machine advertised the required `runtime-host:oar*`
   * daemon capability.
   */
  hostRoutes?: ReadonlyMap<string, RuntimeCapabilityHostRoute>;
  /** Per-runtime host capability records reported by the Computer in `ready.runtimeCapabilities`. */
  reportedCapabilities?: Readonly<Record<string, ReportedRuntimeHostCapabilities>>;
}

/**
 * Resolve `raftCapabilities` for a single runtime row on a Computer:
 * 1. If the Computer reported capabilities for this runtime, prefer the
 *    selected host route (`oar` / `legacy`), falling back to the sole reported
 *    route if only one exists on this machine/CLI -> `source: "machine"`.
 * 2. Otherwise (older/offline Computer or runtime not installed/probed), fall
 *    back to `RUNTIME_RAFT_CAPABILITIES_BY_HOST` for `selectedHost` (falling
 *    back to the sole route for OAR-only / single-route runtimes) ->
 *    `source: "default"`.
 */
export function resolveOptionRaftCapabilities(
  runtimeId: string,
  context?: RuntimeCapabilityResolutionContext,
): ResolvedRuntimeRaftCapabilities | undefined {
  const defaultHost = getRuntimeDefaultCapabilityHost(runtimeId);
  const selectedHost = context?.hostRoutes?.get(runtimeId) ?? defaultHost;
  const reported = context?.reportedCapabilities?.[runtimeId];
  if (reported) {
    const picked = reported[selectedHost] ?? reported.legacy ?? reported.oar;
    if (picked) return { ...picked, source: "machine" };
  }
  const byHost = RUNTIME_RAFT_CAPABILITIES_BY_HOST[runtimeId];
  if (!byHost) return undefined;
  const fallbackRecord = selectedHost === "oar"
    ? (byHost.oar ?? byHost.legacy)
    : (byHost.legacy ?? byHost.oar);
  const record = fallbackRecord ?? getRuntimeCapabilityRecord(runtimeId);
  return record ? { ...record, source: "default" } : undefined;
}

/**
 * Which runtimes this server admits for new agents and switches beyond what a
 * Computer reports. A runtime that runs only on the Computer's OAR host
 * (shared OAR_ONLY_RUNTIME_IDS) is gated only if it has a server flag
 * (`agent_runtime_oar_<id>`, default off): Bottega (`agent_runtime_oar_bottega`,
 * #oar-raft:#79), Muse Code (`agent_runtime_oar_muse`, #oar-raft:#102),
 * Devin CLI (`agent_runtime_oar_devin`, #oar-raft:#105) and MiniMax Code
 * (`agent_runtime_oar_minimax_code`, #oar-raft:#116); for
 * the others the Computer's report decides. An agent already on a gated runtime
 * keeps it.
 */
export interface RuntimeAdmissionPolicy {
  disabledRuntimeIds: ReadonlySet<string>;
}

const FLAG_GATED_RUNTIME_IDS = OAR_ONLY_RUNTIME_IDS.filter((runtime) => agentRuntimeOarFeatureFlagKey(runtime) !== null);

/** Fail closed: every flag-gated runtime off (a caller that did not resolve the policy). */
export const DEFAULT_RUNTIME_ADMISSION_POLICY: RuntimeAdmissionPolicy = { disabledRuntimeIds: new Set(FLAG_GATED_RUNTIME_IDS) };

/** The server flags that decide admission (`agent_runtime_oar_<id>` of each flag-gated OAR-only runtime). */
export function runtimeAdmissionFlagKeys(): string[] {
  return FLAG_GATED_RUNTIME_IDS.map((runtime) => agentRuntimeOarFeatureFlagKey(runtime)!);
}

/** The policy those flags give (`enabled`: a flag's answer for the server), as resolveRuntimeAdmissionPolicy reads it. */
export function runtimeAdmissionPolicyFrom(enabled: (flagKey: string) => boolean): RuntimeAdmissionPolicy {
  return { disabledRuntimeIds: new Set(FLAG_GATED_RUNTIME_IDS.filter((runtime) => !enabled(agentRuntimeOarFeatureFlagKey(runtime)!))) };
}

/**
 * A flag evaluation that fails leaves every gated runtime off, never a 500.
 * `userId: null` asks for the server's answer alone (an agent preparing a
 * Create Agent card, before any person picks): a rule that targets users does
 * not match.
 */
export async function resolveRuntimeAdmissionPolicy(
  input: { serverId: string; userId: string | null },
  evaluate: typeof evaluateFeatureFlags = evaluateFeatureFlags,
): Promise<RuntimeAdmissionPolicy> {
  if (FLAG_GATED_RUNTIME_IDS.length === 0) return { disabledRuntimeIds: new Set() };
  let evaluations: Awaited<ReturnType<typeof evaluateFeatureFlags>>;
  try {
    evaluations = await evaluate(FLAG_GATED_RUNTIME_IDS.map((runtime) => ({
      key: agentRuntimeOarFeatureFlagKey(runtime)!,
      serverId: input.serverId,
      userId: input.userId,
    })));
  } catch {
    return DEFAULT_RUNTIME_ADMISSION_POLICY;
  }
  const disabled = new Set<string>(FLAG_GATED_RUNTIME_IDS);
  FLAG_GATED_RUNTIME_IDS.forEach((runtime, index) => {
    if (evaluations[index]?.enabled) disabled.delete(runtime);
  });
  return { disabledRuntimeIds: disabled };
}

export function isRuntimeAdmittedForNewUse(runtime: string, policy: RuntimeAdmissionPolicy): boolean {
  return !policy.disabledRuntimeIds.has(runtime);
}

/** Request header a client sends to declare that it understands the `runtimeFormV2` marker. */
export const RUNTIME_FORM_V2_MARKER_HEADER = "x-raft-runtime-form-v2";

export function runtimeOptionProjectionFromHeaders(
  headers: Record<string, string | string[] | undefined>,
): RuntimeOptionProjection {
  const clientCapabilitiesHeader = headers[RAFT_CLIENT_CAPABILITIES_HEADER.toLowerCase()];
  const capabilitiesValue = Array.isArray(clientCapabilitiesHeader) ? clientCapabilitiesHeader.join(",") : clientCapabilitiesHeader;
  return {
    includeRuntimeFormV2Marker: headers[RUNTIME_FORM_V2_MARKER_HEADER] === "1",
    includeRaftCapabilities: hasRuntimeOptionsCapabilitiesCapability(capabilitiesValue),
  };
}

function capabilityStatus(
  runtime: RuntimeInfo,
  installedRuntimeIds: ReadonlySet<string>,
): RuntimeSelectionOption["capabilityStatus"] {
  if (installedRuntimeIds.has(runtime.id)) return "available";
  return runtime.binary === "" ? "update_required" : "not_installed";
}

function projectRuntimeOption(input: {
  runtime: RuntimeInfo;
  installedRuntimeIds: ReadonlySet<string>;
  currentRuntime: string | null;
  admissionReason: RuntimeAdmissionReason;
  projection: RuntimeOptionProjection;
  capabilityContext?: RuntimeCapabilityResolutionContext;
}): RuntimeSelectionOption {
  const current = input.runtime.id === input.currentRuntime;
  const capability = capabilityStatus(input.runtime, input.installedRuntimeIds);
  const admissionStatus = input.admissionReason === null
    ? "available_for_new" as const
    : "grandfathered_current" as const;
  const availableForNew = admissionStatus === "available_for_new";
  const capabilityAvailable = capability === "available";
  // Keeping an agent's current runtime is not a new selection (#proj-runtime:#116):
  // its row stays selectable whatever the Computer reports and whether it is
  // online, so editing model or env vars never locks out an existing agent.
  const manageableForCurrentAgent = current;
  const canSelectInThisContext = current || (capabilityAvailable && availableForNew);
  const v1Form = runtimeFormV1Entry(input.runtime.id);
  const raftCapabilities = input.projection.includeRaftCapabilities
    ? resolveOptionRaftCapabilities(input.runtime.id, input.capabilityContext)
    : undefined;

  return {
    runtimeId: input.runtime.id,
    capabilityStatus: capability,
    admissionStatus,
    admissionReason: input.admissionReason,
    current,
    availableForNew,
    manageableForCurrentAgent,
    canSelectInThisContext,
    // Two independent opt-ins: `formDefinitionRef` for the frozen v1 form (web
    // schema path, installed v1 apps), `runtimeFormV2` for the v2 form. A
    // runtime that only has a v2 form carries no v1 ref.
    ...(v1Form && (availableForNew || current) ? { formDefinitionRef: v1Form.ref } : {}),
    ...(input.projection.includeRuntimeFormV2Marker && runtimeFormV2Entry(input.runtime.id) && (availableForNew || current)
      ? { runtimeFormV2: RUNTIME_FORM_V2_MARKER }
      : {}),
    ...(raftCapabilities ? { raftCapabilities } : {}),
  };
}

function projectNewUseOptions(
  candidates: RuntimeInfo[],
  installedRuntimeIds: readonly string[],
  projection: RuntimeOptionProjection,
  policy: RuntimeAdmissionPolicy,
  capabilityContext?: RuntimeCapabilityResolutionContext,
): RuntimeSelectionOption[] {
  const installed = new Set(installedRuntimeIds);
  return candidates
    .filter((runtime) => isRuntimeAdmittedForNewUse(runtime.id, policy))
    .map((runtime) => projectRuntimeOption({
      runtime,
      installedRuntimeIds: installed,
      currentRuntime: null,
      admissionReason: null,
      projection,
      capabilityContext,
    }));
}

export function projectNewAgentRuntimeOptions(
  installedRuntimeIds: readonly string[],
  projection: RuntimeOptionProjection = NO_RUNTIME_FORM_V2_MARKER,
  policy: RuntimeAdmissionPolicy = DEFAULT_RUNTIME_ADMISSION_POLICY,
  capabilityContext?: RuntimeCapabilityResolutionContext,
): RuntimeSelectionOption[] {
  return projectNewUseOptions(
    RUNTIMES.filter(isRuntimeSelectableForNewAgent),
    installedRuntimeIds,
    projection,
    policy,
    capabilityContext,
  );
}

/**
 * The runtime ids this server offers for a new agent now, in catalog order:
 * the ids of projectNewAgentRuntimeOptions' rows (what Create Agent offers and
 * the create route admits), whatever a Computer reports.
 */
export function newAgentAdmittedRuntimeIds(policy: RuntimeAdmissionPolicy = DEFAULT_RUNTIME_ADMISSION_POLICY): string[] {
  return projectNewAgentRuntimeOptions([], NO_RUNTIME_FORM_V2_MARKER, policy).map((option) => option.runtimeId);
}

/** Server setup state never carries the marker: no client opens a v2 form from it. */
export function projectSetupRuntimeOptions(
  installedRuntimeIds: readonly string[],
  policy: RuntimeAdmissionPolicy = DEFAULT_RUNTIME_ADMISSION_POLICY,
): RuntimeSelectionOption[] {
  return projectNewUseOptions(getSetupRuntimeOptions(), installedRuntimeIds, NO_RUNTIME_FORM_V2_MARKER, policy);
}

export function projectExistingAgentRuntimeOptions(
  installedRuntimeIds: readonly string[],
  currentRuntime: string,
  projection: RuntimeOptionProjection = NO_RUNTIME_FORM_V2_MARKER,
  policy: RuntimeAdmissionPolicy = DEFAULT_RUNTIME_ADMISSION_POLICY,
  capabilityContext?: RuntimeCapabilityResolutionContext,
): RuntimeSelectionOption[] {
  const installed = new Set(installedRuntimeIds);
  return getExistingAgentRuntimeOptions(currentRuntime)
    .filter((runtime) => runtime.id === currentRuntime || isRuntimeAdmittedForNewUse(runtime.id, policy))
    .map((runtime) => {
      const admissionReason: RuntimeAdmissionReason = runtime.id === currentRuntime
        ? isRuntimeDeprecated(runtime.id)
          ? "deprecated"
          : !isRuntimeAdmittedForNewUse(runtime.id, policy)
            ? "feature_flag_off"
            : null
        : null;
      return projectRuntimeOption({
        runtime,
        installedRuntimeIds: installed,
        currentRuntime,
        admissionReason,
        projection,
        capabilityContext,
      });
    });
}
