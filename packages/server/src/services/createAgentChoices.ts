// What the Create Agent dialog offers, as one set of functions (#triage:#821).
//
// The dialog's routes (routes/servers.ts: GET .../runtime-options and GET
// .../runtime-forms/v2/:runtimeId/option-sources/:sourceId) and the agent API's
// read (GET /internal/agent-api/server/create-choices, `raft server runtimes`)
// call the same functions here, so what an agent is told cannot drift from
// what the dialog shows. Only who may ask differs: a person goes through
// canManageComputer (the Computer's attacher, or a role with editMachines);
// an agent through its OWN server role alone (an agent never attaches a
// Computer, so the attacher branch cannot apply), see buildAgentCreateChoices.

import {
  RUNTIMES,
  getRuntimeInfo,
  getStaticRuntimeModelSourceSet,
  type AgentApiCreateChoicesQuery,
  type AgentApiCreateChoicesEmit,
  type AgentCreateChoiceComputer,
  type AgentCreateChoiceComputerRuntime,
  type AgentCreateChoiceHosted,
  type AgentCreateChoiceModel,
  type AgentCreateChoiceModelList,
  type AgentCreateChoiceServerRuntime,
  type AgentCreateFormOption,
  type RuntimeSelectionOption,
  type ServerRole,
  AGENT_CREATE_CHOICES_PROBES_PER_AGENT,
  AGENT_CREATE_CHOICES_PROBES_PER_COMPUTER,
  AGENT_CREATE_CHOICES_PROBE_WINDOW_SECONDS,
} from "@botiverse/raft-shared";
import { RUNTIME_FORM_V3_CLIENT_CAPABILITY } from "@botiverse/raft-runtime-form";

import { actorRoleHasServerCapability, getActorServerRoleInServer } from "../lib/actorPermissions";
import { mapWithConcurrency } from "../lib/mapWithConcurrency";
import type { MachineLocalReplayFailure, MachineLocalRoutingResult } from "../machineLocalReplay";
import type { AgentOrchestrator } from "./agentOrchestrator";
import { getAgentRuntimeProviderAvailability } from "./agentRuntimeProviderFeature";
import { createBoundedRuntimeFormProbe, type BoundedRuntimeFormProbe } from "./boundedRuntimeFormProbe";
import { computerRoleAllows } from "./computerControlAuthorization";
import type { ComputerProbeCacheService, ComputerProbeFreshness } from "./computerProbeCacheService";
import { createFixedWindowCounter } from "./fixedWindowRateLimit";
import { getHostedRuntimeModels } from "./hostedAgentModelService";
import * as machineService from "./machineService";
import {
  newAgentAdmittedRuntimeIds,
  projectNewAgentRuntimeOptions,
  resolveRuntimeAdmissionPolicy,
  type RuntimeAdmissionPolicy,
  type RuntimeOptionProjection,
} from "./runtimeAdmissionService";
import { runtimeFormV2Entry, type RuntimeFormV2OptionSourceBody } from "./runtimeFormV2Registry";
import { optionSourceWithProbeState } from "./runtimeFormV2SourceStatus";
import { resolveRuntimeFormV3OptionSource, runtimeFormV3Revision } from "./runtimeFormV3";

/** The machine fields these reads use (a machine row, from getMachine or listMachines). */
export interface CreateChoicesMachine {
  id: string;
  name: string;
  description: string | null;
  runtimes: string[] | null;
  daemonVersion?: string | null;
  computerVersion?: string | null;
}

// ── The dialog's two reads, shared with its routes ──────────────────────────

/**
 * The runtime rows the Create Agent dialog offers on one Computer
 * (GET .../machines/:machineId/runtime-options): the Computer's effective
 * runtimes through this server's new-agent admission policy.
 */
export async function newAgentRuntimeOptionsForMachine(input: {
  serverId: string;
  machine: CreateChoicesMachine;
  policy: RuntimeAdmissionPolicy;
  projection: RuntimeOptionProjection;
  agentOrchestrator?: AgentOrchestrator;
}): Promise<RuntimeSelectionOption[]> {
  const { serverId, machine, policy, projection, agentOrchestrator } = input;
  const [capabilityContext, effectiveRuntimes] = await Promise.all([
    projection.includeRaftCapabilities && typeof agentOrchestrator?.resolveRuntimeCapabilityContext === "function"
      ? agentOrchestrator.resolveRuntimeCapabilityContext(serverId, machine.id, RUNTIMES.map((runtime) => runtime.id))
      : Promise.resolve(undefined),
    typeof agentOrchestrator?.resolveEffectiveMachineRuntimes === "function"
      ? agentOrchestrator.resolveEffectiveMachineRuntimes(serverId, machine.id, machine.runtimes ?? [])
      : Promise.resolve(machine.runtimes),
  ]);
  return projectNewAgentRuntimeOptions(effectiveRuntimes ?? [], projection, policy, capabilityContext);
}

export type CreateFormOptionSourceResult =
  | { kind: "unknown_runtime" }
  | { kind: "revision_stale" }
  | { kind: "unknown_source" }
  | { kind: "projection_drift"; issues: unknown[] }
  /** The response was already sent (the request was replayed to the Computer's replica). */
  | { kind: "handled" }
  | { kind: "reply"; status: number; body: Record<string, unknown> }
  /** The source with the probe's freshness applied (optionSourceWithProbeState). */
  | { kind: "source"; source: RuntimeFormV2OptionSourceBody; freshness: ComputerProbeFreshness | null };

/**
 * One option source of a runtime's create form on one Computer
 * (GET .../runtime-forms/v2/:runtimeId/option-sources/:sourceId), resolved
 * through `probe` (createBoundedRuntimeFormProbe: live within the dialog's
 * wait, or the shared cache only).
 */
export async function resolveCreateFormOptionSource(input: {
  runtimeId: string;
  sourceId: string;
  machine: CreateChoicesMachine;
  formRevision?: string;
  clientCapabilities: readonly string[];
  refresh: boolean;
  probe: BoundedRuntimeFormProbe;
}): Promise<CreateFormOptionSourceResult> {
  const entry = runtimeFormV2Entry(input.runtimeId);
  if (!entry) return { kind: "unknown_runtime" };
  // runtime_form.v3: the revision covers every v3 form; a mismatch means
  // the client refetches the form.
  const v3Form = entry.buildForm();
  if (input.formRevision !== undefined && input.formRevision !== runtimeFormV3Revision(input.runtimeId, v3Form, input.clientCapabilities)) {
    return { kind: "revision_stale" };
  }
  const resolution = await resolveRuntimeFormV3OptionSource(v3Form, {
    sourceId: input.sourceId,
    machineId: input.machine.id,
    machine: input.machine,
    formRevision: input.formRevision,
    clientCapabilities: input.clientCapabilities,
    // A client's retry of a non-live source (`option_source.status`).
    refresh: input.refresh,
    agentOrchestrator: input.probe.probe,
    routeToComputer: input.probe.routeToComputer,
  });
  if (resolution.kind === "handled") return { kind: "handled" };
  if (resolution.kind === "reply") return resolution;
  if (!resolution.source) return { kind: "unknown_source" };
  const projectionIssues = entry.validateProjection();
  if (projectionIssues.length > 0) return { kind: "projection_drift", issues: projectionIssues };
  const freshness = input.probe.freshness();
  return { kind: "source", source: optionSourceWithProbeState(resolution.source, freshness ?? { state: "ok" }), freshness };
}

// ── The member tier: server-wide, compiled into Raft, the same for every member agent ──

/**
 * The runtimes this server offers for new agents (its switches evaluated
 * server-wide, `userId: null`, as card prepare checks `suggestedRuntime`),
 * each with the model and effort list compiled into Raft when its catalog is
 * closed (getStaticRuntimeModelSourceSet: STATIC_RUNTIME_MODEL_SOURCE_IDS,
 * today claude, copilot and gemini, from NON_BUILTIN_RUNTIME_MODELS). Nothing
 * from a Computer, the probe cache or this server's configuration, so every
 * member agent of a server gets the same answer.
 */
export function serverWideRuntimeChoices(policy: RuntimeAdmissionPolicy): AgentCreateChoiceServerRuntime[] {
  return newAgentAdmittedRuntimeIds(policy).map((id) => {
    const staticSet = getStaticRuntimeModelSourceSet(id);
    return {
      id,
      displayName: getRuntimeInfo(id)?.displayName ?? id,
      staticModels: staticSet
        ? staticSet.models.map((model) => modelChoice({
          value: model.id,
          label: model.label,
          supportedReasoningEfforts: model.supportedReasoningEfforts,
          defaultReasoningEffort: model.defaultReasoningEffort,
        }))
        : null,
    };
  });
}

// ── The agent read ──────────────────────────────────────────────────────────

const probeCounter = createFixedWindowCounter({ deadlineMs: 150 });

/** Tests only: forget this process's probe counts. */
export function __resetCreateChoicesProbeCountsForTests(): void {
  if (process.env.NODE_ENV !== "test") throw new Error("Create choices probe count reset is test-only");
  probeCounter.clear();
}

/** Computers read at once by a listing; each read borrows DB connections. */
const CREATE_CHOICES_COMPUTER_CONCURRENCY = 8;

/** The form capabilities the agent read resolves with: protocol v3 shapes, no combobox. */
const AGENT_FORM_CLIENT_CAPABILITIES: readonly string[] = [RUNTIME_FORM_V3_CLIENT_CAPABILITY];

export type AgentCreateChoicesResult =
  | { kind: "ok"; body: AgentApiCreateChoicesEmit }
  | { kind: "forbidden" }
  | { kind: "computer_not_found" }
  /** More than one Computer of this server has the name asked for. */
  | { kind: "computer_ambiguous"; count: number }
  | { kind: "runtime_not_offered"; offered: string[] }
  | { kind: "rate_limited"; scope: "agent" | "computer"; limit: number; retryAfterSeconds: number }
  | { kind: "handled" };

export interface AgentCreateChoicesDeps {
  agentOrchestrator: AgentOrchestrator;
  probes: ComputerProbeCacheService;
  /** Machine-affinity routing for the one live probe (handleMachineLocalProbeRouting on this request). */
  routeToComputer(machineId: string): Promise<MachineLocalRoutingResult | MachineLocalReplayFailure>;
  /** This request is another replica's replay of an agent's live probe: it was counted there. */
  isVerifiedReplay(machineId: string): boolean;
  nowMs?: number;
}

/**
 * The Create Agent choices for one agent, by its own role on `serverId` (the
 * server of its credential, never one it names):
 * - without `viewMachines` (a guest's agent): forbidden;
 * - member tier: serverWideRuntimeChoices only, no Computer at all;
 * - with `editMachines`: every Computer's facts, runtimes and the models and
 *   efforts its form lists, from the shared cache only, unless `computer` and
 *   `runtime` are both given: then that Computer is asked now, bounded like the
 *   dialog and rate-limited per agent and per Computer;
 * - with `createAgents`: the hosted models.
 */
export async function buildAgentCreateChoices(
  input: { serverId: string; agentId: string; query: AgentApiCreateChoicesQuery },
  deps: AgentCreateChoicesDeps,
): Promise<AgentCreateChoicesResult> {
  const { serverId, agentId, query } = input;
  const role: ServerRole | null = await getActorServerRoleInServer(serverId, "agent", agentId);
  if (!actorRoleHasServerCapability(role, "viewMachines")) return { kind: "forbidden" };
  const fullTier = computerRoleAllows(role, "edit");

  const policy = await resolveRuntimeAdmissionPolicy({ serverId, userId: null });
  const serverRuntimes = serverWideRuntimeChoices(policy);
  const runtimeFilter = query.runtime?.trim() || undefined;
  if (runtimeFilter && !serverRuntimes.some((runtime) => runtime.id === runtimeFilter)) {
    return { kind: "runtime_not_offered", offered: serverRuntimes.map((runtime) => runtime.id) };
  }
  const computerName = query.computer?.trim() || undefined;
  // A member agent sees no Computer: one it names is not found, as one that does not exist.
  if (computerName && !fullTier) return { kind: "computer_not_found" };
  const runtimes = runtimeFilter ? serverRuntimes.filter((runtime) => runtime.id === runtimeFilter) : serverRuntimes;

  if (!fullTier) return { kind: "ok", body: { tier: "member", runtimes, computers: null, hosted: null } };

  const allMachines = await machineService.listMachines(serverId);
  const machines = computerName ? allMachines.filter((machine) => machine.name === computerName) : allMachines;
  if (computerName && machines.length === 0) return { kind: "computer_not_found" };
  // Never pick one of several silently: the name does not say which Computer.
  if (computerName && machines.length > 1) return { kind: "computer_ambiguous", count: machines.length };

  const liveTarget = computerName && runtimeFilter ? machines[0]! : null;
  // The budget is spent only once the probe will really go out (the Computer is
  // online and offers the runtime), in computerChoices. A verified replay from
  // the replica that received the request was counted there. A Fly replay
  // (fly-replay 307, machineLocalReplay.ts) re-sends the request without our
  // signature, so it is counted again on the owner: an accepted double count
  // (no Fly configuration in this repository uses it for these reads).
  const admitLive = liveTarget && !deps.isVerifiedReplay(liveTarget.id)
    ? () => admitLiveProbe(agentId, liveTarget.id, deps.nowMs)
    : async () => null;

  // Computers are read a few at a time (Redis, DB and stored capabilities only
  // when listing; a live probe has exactly one Computer), so a server with many
  // Computers answers in about the time of its slowest few, not their sum.
  const answers = await mapWithConcurrency(machines, CREATE_CHOICES_COMPUTER_CONCURRENCY, (machine) => computerChoices({
    serverId,
    machine,
    policy,
    runtimeFilter,
    live: liveTarget?.id === machine.id,
    admitLive,
    deps,
  }));
  const computers: AgentCreateChoiceComputer[] = [];
  for (const computer of answers) {
    if (computer === "handled") return { kind: "handled" };
    if ("kind" in computer) return computer;
    computers.push(computer);
  }

  const hosted = actorRoleHasServerCapability(role, "createAgents") && !computerName
    ? await hostedChoices(serverId)
    : null;
  return { kind: "ok", body: { tier: "full", runtimes, computers, hosted } };
}

const agentProbeKey = (agentId: string) => `slock:agent-create-choices:probe:agent:${agentId}`;
const computerProbeKey = (machineId: string) => `slock:agent-create-choices:probe:machine:${machineId}`;

/** Tests only: how much of each probe window is spent. */
export async function __peekCreateChoicesProbeCountsForTests(agentId: string, machineId: string): Promise<{ agent: number; computer: number }> {
  if (process.env.NODE_ENV !== "test") throw new Error("Create choices probe count peek is test-only");
  const [agent, computer] = await Promise.all([
    probeCounter.peek(agentProbeKey(agentId), AGENT_CREATE_CHOICES_PROBE_WINDOW_SECONDS),
    probeCounter.peek(computerProbeKey(machineId), AGENT_CREATE_CHOICES_PROBE_WINDOW_SECONDS),
  ]);
  return { agent: agent.spent, computer: computer.spent };
}

type RateLimited = Extract<AgentCreateChoicesResult, { kind: "rate_limited" }>;

/**
 * One live probe's budget: the Computer's window is checked first, so a
 * Computer already at its limit costs the agent nothing; then the agent's slot
 * and the Computer's are spent.
 */
async function admitLiveProbe(agentId: string, machineId: string, nowMs?: number): Promise<RateLimited | null> {
  const computerWindow = await probeCounter.peek(computerProbeKey(machineId), AGENT_CREATE_CHOICES_PROBE_WINDOW_SECONDS, nowMs);
  if (computerWindow.spent >= AGENT_CREATE_CHOICES_PROBES_PER_COMPUTER) {
    return { kind: "rate_limited", scope: "computer", limit: AGENT_CREATE_CHOICES_PROBES_PER_COMPUTER, retryAfterSeconds: Math.max(1, computerWindow.retryAfterSeconds) };
  }
  const perAgent = await probeCounter.admit(
    agentProbeKey(agentId),
    AGENT_CREATE_CHOICES_PROBES_PER_AGENT,
    AGENT_CREATE_CHOICES_PROBE_WINDOW_SECONDS,
    nowMs,
  );
  if (!perAgent.admitted) {
    return { kind: "rate_limited", scope: "agent", limit: AGENT_CREATE_CHOICES_PROBES_PER_AGENT, retryAfterSeconds: perAgent.retryAfterSeconds };
  }
  const perComputer = await probeCounter.admit(
    computerProbeKey(machineId),
    AGENT_CREATE_CHOICES_PROBES_PER_COMPUTER,
    AGENT_CREATE_CHOICES_PROBE_WINDOW_SECONDS,
    nowMs,
  );
  if (!perComputer.admitted) {
    return { kind: "rate_limited", scope: "computer", limit: AGENT_CREATE_CHOICES_PROBES_PER_COMPUTER, retryAfterSeconds: perComputer.retryAfterSeconds };
  }
  return null;
}

/** The agent read's runtime-options projection: the v2 marker (which runtimes have a form), no capability context. */
const AGENT_RUNTIME_OPTION_PROJECTION: RuntimeOptionProjection = { includeRuntimeFormV2Marker: true, includeRaftCapabilities: false };

async function computerChoices(input: {
  serverId: string;
  machine: CreateChoicesMachine;
  policy: RuntimeAdmissionPolicy;
  runtimeFilter: string | undefined;
  live: boolean;
  /** Spends the live probe's budget; null when admitted. */
  admitLive: () => Promise<RateLimited | null>;
  deps: AgentCreateChoicesDeps;
}): Promise<AgentCreateChoiceComputer | RateLimited | "handled"> {
  const { serverId, machine, policy, runtimeFilter, live, admitLive, deps } = input;
  const online = (await deps.agentOrchestrator.getMachineStatus(machine.id)) === "online";
  const options = await newAgentRuntimeOptionsForMachine({
    serverId,
    machine,
    policy,
    projection: AGENT_RUNTIME_OPTION_PROJECTION,
    agentOrchestrator: deps.agentOrchestrator,
  });
  const runtimes: AgentCreateChoiceComputerRuntime[] = [];
  for (const option of options) {
    if (runtimeFilter && option.runtimeId !== runtimeFilter) continue;
    const selectable = option.canSelectInThisContext;
    const reason = option.capabilityStatus === "not_installed" || option.capabilityStatus === "update_required"
      ? option.capabilityStatus
      : null;
    // The dialog lists models only for a runtime it offers on an online Computer;
    // only then does a live probe go out and spend its budget.
    // A runtime whose create form has no model source asks the Computer nothing, so it spends nothing.
    const readModels = selectable && online && modelSourceIdOf(option.runtimeId) !== null;
    if (readModels && live) {
      const refused = await admitLive();
      if (refused) return refused;
    }
    const models = readModels ? await modelChoices({ machine, runtimeId: option.runtimeId, live, deps }) : null;
    if (models === "handled") return "handled";
    runtimes.push({ id: option.runtimeId, selectable, reason, models });
  }
  // An explicit allow-list: nothing else of the machine row goes out.
  return {
    name: machine.name,
    description: machine.description?.trim() ? machine.description : null,
    online,
    runtimes,
  };
}

/** The create form's option source for `/model`, or null when the runtime's form has none (nothing to ask a Computer). */
function modelSourceIdOf(runtimeId: string): string | null {
  const entry = runtimeFormV2Entry(runtimeId);
  if (!entry) return null;
  return Object.values(entry.buildForm().optionSources ?? {}).find((ref) => ref.pointer === "/model")?.sourceId ?? null;
}

async function modelChoices(input: {
  machine: CreateChoicesMachine;
  runtimeId: string;
  live: boolean;
  deps: AgentCreateChoicesDeps;
}): Promise<AgentCreateChoiceModelList | null | "handled"> {
  const { machine, runtimeId, live, deps } = input;
  const modelSourceId = modelSourceIdOf(runtimeId);
  if (modelSourceId === null) return null;
  const probe = createBoundedRuntimeFormProbe({
    machine,
    probes: deps.probes,
    orchestrator: deps.agentOrchestrator,
    route: () => deps.routeToComputer(machine.id),
    cacheOnly: !live,
  });
  let result: CreateFormOptionSourceResult;
  try {
    result = await resolveCreateFormOptionSource({
      runtimeId,
      sourceId: modelSourceId,
      machine,
      clientCapabilities: AGENT_FORM_CLIENT_CAPABILITIES,
      // An explicit live probe bypasses the daemon's own model-list cache, so "asked now" is true.
      refresh: live,
      probe,
    });
  } catch {
    // A stale or refused catalog (the dialog's 409s): nothing to list here.
    return { state: "unavailable", reason: "probe_failed", groups: [] };
  }
  if (result.kind === "handled") return "handled";
  if (result.kind !== "source") return { state: "unavailable", reason: "probe_failed", groups: [] };
  return modelListOf(result.source, result.freshness, live);
}

function modelListOf(
  source: RuntimeFormV2OptionSourceBody,
  freshness: ComputerProbeFreshness | null,
  live: boolean,
): AgentCreateChoiceModelList {
  const groups = source.kind === "dependent_select"
    ? Object.entries(source.optionsByValue).map(([value, options]) => ({
      when: { field: source.dependsOn.replace(/^\//, ""), value },
      ...(source.defaultValueByValue[value] ? { defaultModel: source.defaultValueByValue[value] } : {}),
      models: options.map(modelChoice),
    }))
    : [{
      ...(source.defaultValue ? { defaultModel: source.defaultValue } : {}),
      models: source.options.map(modelChoice),
    }];
  if (freshness?.state === "stale") return { state: "cached", fetchedAt: freshness.fetchedAt, groups };
  if (freshness?.state === "unavailable") {
    return live
      ? { state: "unavailable", reason: source.reason ?? "probe_timeout", groups }
      : { state: "not_cached", groups };
  }
  if (source.status === "fallback" || source.status === "unavailable") {
    return { state: "unavailable", ...(source.reason ? { reason: source.reason } : {}), groups };
  }
  return { state: "live", groups };
}

function modelChoice(option: Pick<AgentCreateFormOption, "value" | "label" | "supportedReasoningEfforts" | "defaultReasoningEffort">): AgentCreateChoiceModel {
  const efforts = option.supportedReasoningEfforts?.filter((effort) => typeof effort === "string" && effort !== "") ?? [];
  return {
    id: option.value,
    label: option.label,
    ...(efforts.length > 0 ? { efforts } : {}),
    ...(efforts.length > 0 && option.defaultReasoningEffort && efforts.includes(option.defaultReasoningEffort)
      ? { defaultEffort: option.defaultReasoningEffort }
      : {}),
  };
}

/** The hosted (cloud) models, as GET /agent-runtime-providers/antiproton/models answers the dialog. */
async function hostedChoices(serverId: string): Promise<AgentCreateChoiceHosted> {
  const unavailable: AgentCreateChoiceHosted = { available: false, models: [], defaultModel: null, locked: false };
  try {
    const availability = await getAgentRuntimeProviderAvailability(serverId, "antiproton");
    if (!availability.available) return unavailable;
    const result = await getHostedRuntimeModels(serverId, "antiproton");
    if (result.kind !== "ok") return unavailable;
    const view = result.view;
    // No picker on this server (antiproton_model_picker off), or an administrator decides: no model to suggest.
    const locked = view.locked || view.picker === false;
    return {
      available: true,
      models: locked ? [] : view.models.map((model) => ({ id: model.id, label: model.label })),
      defaultModel: view.default,
      locked,
    };
  } catch {
    return unavailable;
  }
}
