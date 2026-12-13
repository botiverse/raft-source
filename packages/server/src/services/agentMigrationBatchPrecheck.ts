// The live checks of a batch (#wg-agent-migration:#31 contract §4): what the
// confirm page shows and what confirmation re-runs. Each move gets the single
// move's own checks (validateComputerMigrationStart, the runtime preflight)
// with its error codes and sentences; the disk check is the batch's own:
// every move to one target adds up, and a move whose workspace size is not
// known blocks its target (fail-closed, never counted as 0).
import { and, eq, isNull } from "drizzle-orm";
import {
  AGENT_MIGRATION_TARGET_DISK_FULL,
  AGENT_MIGRATION_WORKERS_RUNNING_CHECK,
  formatAgentMigrationRunningWorkersWarning,
  agentMigrationPreflightShown,
  agentMigrationTargetDiskShortfall,
  formatAgentMigrationDiskBytes,
  runtimeAuthRuntimeFor,
  runtimeAuthStatusOnly,
  runtimePreflightRefuses,
  sharedCredentialsAuthRuntime,
  TARGET_RUNTIME_UNVERIFIED,
  asServerId,
  type AgentMigrationRunningWorker,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agents, machines, type AgentMigrationBatchManifest } from "../db/schema";
import { targetRuntimeNotReadyMessage, validateComputerMigrationStart, type ComputerMigrationStartFailure, type ValidatedComputerMigration } from "../routes/agentMigrationStart";
import type { AgentOrchestrator } from "./agentOrchestrator";
import { runMigrationTargetPreflight, seesComputerRuntimeAccounts, type MigrationPreflight } from "./agentMigrationPreflight";
import { runtimeAuthService } from "./runtimeAuthService";
import { loadAgentMigrationReadiness } from "./agentMigrationReadiness";
import { userMayMigrateAgent } from "./agentMigrationBatch";
import { canView } from "./visibilityService";
import { resolveWorkerConversation } from "./workerEventsService";

export type BatchPrecheckCheckName =
  | "permission" | "source_matches" | "no_active_migration" | "target_online"
  | "source_online" | "runtime" | "workspace_size" | "target_disk"
  | typeof AGENT_MIGRATION_WORKERS_RUNNING_CHECK;

export interface BatchPrecheckCheck {
  check: BatchPrecheckCheckName;
  /** `warn`: shown, never blocking (`ok` only looks at `fail`); only `workers_running` uses it. */
  status: "pass" | "fail" | "unknown" | "warn";
  code?: string;
  message?: string;
  details?: Record<string, unknown>;
}

export interface ItemPrecheck {
  index: number;
  agentId: string;
  sourceMachineId: string;
  targetMachineId: string;
  ok: boolean;
  checks: BatchPrecheckCheck[];
}

export interface BatchPrecheck {
  ok: boolean;
  checkedAt: string;
  items: ItemPrecheck[];
}

export const BATCH_SOURCE_MISMATCH = "BATCH_SOURCE_MISMATCH";
export { TARGET_RUNTIME_UNVERIFIED };
export const WORKSPACE_SIZE_UNKNOWN = "WORKSPACE_SIZE_UNKNOWN";

/** Which check a single move's refusal is (validateComputerMigrationStart answers one, the first). */
function checkOfStartFailure(code: string): BatchPrecheckCheckName {
  switch (code) {
    case "TARGET_COMPUTER_OFFLINE":
    case "TARGET_COMPUTER_NOT_IN_SERVER":
      return "target_online";
    case "SOURCE_COMPUTER_OFFLINE":
      return "source_online";
    case "MIGRATION_ALREADY_IN_PROGRESS":
      return "no_active_migration";
    case AGENT_MIGRATION_TARGET_DISK_FULL:
      return "target_disk";
    case "AGENT_NOT_FOUND":
    case "AGENT_HAS_NO_SOURCE_MACHINE":
    case "TARGET_COMPUTER_MATCHES_SOURCE":
      return "source_matches";
    default:
      return "runtime";
  }
}

const fail = (check: BatchPrecheckCheckName, code: string, message: string, details?: Record<string, unknown>): BatchPrecheckCheck =>
  ({ check, status: "fail", code, message, ...(details ? { details } : {}) });

/**
 * The runtime check from the target's preflight answer (contract §4, Q2:
 * `unverified` blocks). `runtime`: the agent's (Raft's runtime id).
 */
export function runtimeCheckOf(preflight: MigrationPreflight, shown: ReturnType<typeof agentMigrationPreflightShown> | null, runtime: string): BatchPrecheckCheck {
  if (runtimePreflightRefuses(preflight.result)) {
    return fail("runtime", "TARGET_RUNTIME_NOT_READY", targetRuntimeNotReadyMessage(shown ?? preflight.result), { preflight: shown ?? preflight.result });
  }
  // A runtime with no sign-in on the Computer (DeepSeek Harness, Bottega:
  // `runtimeAuthStatusOnly`) has nothing to verify there (#wg-agent-migration:#41):
  // it passes as in the single move, whether the target says so (`no_sign_in`)
  // or answers `unverified` (a Computer from before that answer, or no answer
  // at all: there is still nothing to verify). One not installed on the
  // target is refused earlier (validateComputerMigrationStart's runtime check).
  if (preflight.result.kind === "no_sign_in") return { check: "runtime", status: "pass", details: { preflight: "no_sign_in" } };
  if (preflight.result.kind === "unverified") {
    // An agent on its own credentials or provider is never asked (the single
    // move does not ask either): nothing on the target to verify.
    if (preflight.source === "not_asked") return { check: "runtime", status: "pass", details: { preflight: "not_asked" } };
    const authRuntime = runtimeAuthRuntimeFor(runtime);
    if (authRuntime && runtimeAuthStatusOnly(authRuntime)) return { check: "runtime", status: "pass", details: { preflight: "no_sign_in" } };
    return fail("runtime", TARGET_RUNTIME_UNVERIFIED, "The target Computer could not confirm that this agent's runtime is signed in there; move this agent on its own, or make sure the target is up to date and signed in.");
  }
  return { check: "runtime", status: "pass" };
}

/** The target's preflight for one move, as the executor and the precheck ask it (the person's rate limit). */
export async function batchRuntimePreflight(orchestrator: AgentOrchestrator | undefined, userId: string | null, validated: ValidatedComputerMigration): Promise<MigrationPreflight> {
  return await runMigrationTargetPreflight({
    orchestrator,
    userId: userId ?? "",
    targetMachineId: validated.targetMachineId,
    agent: validated.agentRuntime,
    // Without a person (the prepare snapshot) the Computer is not asked: its stored sign-in status answers.
    ...(userId ? {} : { deps: { allow: async () => false, storedStatus: (machineId) => runtimeAuthService.getStatus(machineId) } }),
  }).catch((): MigrationPreflight => ({ result: { kind: "unverified" }, source: "stored_status" }));
}

/**
 * The workspace bytes a move brings: a live measure of its directory on the
 * source first (the Computer's workspace scan, asked on whichever replica
 * holds the source's connection; a partial scan is a lower bound and counts
 * as unknown), else what its last move packed (which may be months old).
 * Null: neither is known (fail-closed, contract §4). `agentIdsOnSource`: every
 * agent of the batch on that source, the only workspaces the scan measures
 * (#wg-agent-migration:#41; a Computer before it measures them all).
 */
async function workspaceBytes(
  orchestrator: AgentOrchestrator | undefined,
  agentId: string,
  sourceMachineId: string,
  agentIdsOnSource: readonly string[],
  scans: Map<string, Promise<Map<string, { bytes: number; partial: boolean }> | null>>,
): Promise<number | null> {
  if (orchestrator?.scanMachineWorkspaces) {
    if (!scans.has(sourceMachineId)) {
      scans.set(sourceMachineId, orchestrator.scanMachineWorkspaces(sourceMachineId, { agentIds: [...agentIdsOnSource] })
        .then((directories) => new Map(directories.map((dir) => [dir.directoryName, { bytes: dir.totalSizeBytes, partial: dir.partial === true }])))
        .catch(() => null));
    }
    const measured = (await scans.get(sourceMachineId))?.get(agentId);
    if (measured && !measured.partial && Number.isSafeInteger(measured.bytes) && measured.bytes >= 0) return measured.bytes;
  }
  const lastMeasured = (await loadAgentMigrationReadiness(agentId)).lastMeasured;
  return lastMeasured?.source === "packed" ? lastMeasured.bytes : null;
}

/**
 * The running Workers as the viewer may see them: a conversation is named
 * only to a person who reads it (as `GET /api/agents/:id/workers` leaves out a
 * row its viewer cannot read); the Worker still counts, by its name alone.
 * Without a viewer (the prepare snapshot) no conversation is named.
 */
async function runningWorkersForViewer(
  serverId: string,
  agentId: string,
  workers: readonly AgentMigrationRunningWorker[],
  viewerUserId: string | null,
): Promise<AgentMigrationRunningWorker[]> {
  if (workers.length === 0) return [];
  if (!viewerUserId) return workers.map((worker) => ({ id: worker.id, conversation: null }));
  try {
    const channelIds: Array<string | null> = [];
    for (const worker of workers) {
      channelIds.push(worker.conversation
        ? (await resolveWorkerConversation(serverId, agentId, worker.conversation, /:#\d+$/u.test(worker.conversation) ? "task" : "thread"))?.channelId ?? null
        : null);
    }
    const homes = channelIds.flatMap((channelId) => (channelId === null ? [] : [{ kind: "conversation" as const, channelId }]));
    const visible = await canView({ type: "user", id: viewerUserId, serverId: asServerId(serverId) }, homes);
    const readable = new Set(homes.filter((_, index) => visible[index]).map((home) => home.channelId));
    return workers.map((worker, index) => ({ id: worker.id, conversation: channelIds[index] && readable.has(channelIds[index]!) ? worker.conversation : null }));
  } catch {
    return workers.map((worker) => ({ id: worker.id, conversation: null }));
  }
}

/**
 * Runs every check of every move now (contract §4). `viewerUserId`: the
 * person looking or confirming (their migrateAgents, their preflight rate
 * limit, whether they may see the target's runtime accounts); null for the
 * prepare snapshot (permission unknown, the target not asked).
 */
export async function runAgentMigrationBatchPrecheck(input: {
  serverId: string;
  manifest: Pick<AgentMigrationBatchManifest, "items">;
  orchestrator: AgentOrchestrator | undefined;
  viewerUserId: string | null;
  now: Date;
}): Promise<BatchPrecheck> {
  const { orchestrator } = input;
  const scans = new Map<string, Promise<Map<string, { bytes: number; partial: boolean }> | null>>();
  const preflights = new Map<string, Promise<MigrationPreflight>>();
  const sizes: Array<number | null> = [];
  // One question per target, runtime and login: several moves to one Computer ask it once.
  const runtimeCheck = async (validated: ValidatedComputerMigration): Promise<BatchPrecheckCheck> => {
    const key = `${validated.targetMachineId}:${sharedCredentialsAuthRuntime(validated.agentRuntime) ?? "own"}:${validated.agentRuntime.runtime}:${validated.agentRuntime.model ?? ""}`;
    if (!preflights.has(key)) preflights.set(key, batchRuntimePreflight(orchestrator, input.viewerUserId, validated));
    const preflight = await preflights.get(key)!;
    if (!runtimePreflightRefuses(preflight.result)) return runtimeCheckOf(preflight, null, validated.agentRuntime.runtime);
    // The reason is the target's account state: a person who may not see it is told `not_ready` (as the single move).
    const sees = input.viewerUserId ? await seesComputerRuntimeAccounts(input.serverId, validated.targetMachineId, input.viewerUserId) : false;
    return runtimeCheckOf(preflight, agentMigrationPreflightShown(preflight.result, sees), validated.agentRuntime.runtime);
  };
  const items: ItemPrecheck[] = [];

  for (const [index, item] of input.manifest.items.entries()) {
    const checks: BatchPrecheckCheck[] = [];
    checks.push(input.viewerUserId === null
      ? { check: "permission", status: "unknown" }
      : await userMayMigrateAgent(input.serverId, input.viewerUserId, item.agentId)
        ? { check: "permission", status: "pass" }
        : fail("permission", "not_supported", "You may not move this agent."));

    const [agent] = await getDb().select({ machineId: agents.machineId }).from(agents)
      .where(and(eq(agents.id, item.agentId), eq(agents.serverId, input.serverId), isNull(agents.deletedAt))).limit(1);
    const sourceMatches = agent?.machineId === item.sourceMachineId;
    checks.push(sourceMatches
      ? { check: "source_matches", status: "pass" }
      : fail("source_matches", BATCH_SOURCE_MISMATCH, "This agent is no longer on the Computer the card names; prepare the card again."));

    if (!sourceMatches) {
      for (const name of ["no_active_migration", "target_online", "source_online", "runtime"] as const) checks.push({ check: name, status: "unknown" });
    } else {
      const validation = await validateComputerMigrationStart({
        serverId: input.serverId, agentId: item.agentId, targetComputer: item.targetMachineId, orchestrator, now: input.now,
      });
      if ("failure" in validation && validation.failure.code !== AGENT_MIGRATION_TARGET_DISK_FULL) {
        const failure: ComputerMigrationStartFailure = validation.failure;
        const failed = checkOfStartFailure(failure.code);
        if (failed === "source_matches") checks.splice(1, 1, fail("source_matches", failure.code, failure.error));
        for (const name of ["no_active_migration", "target_online", "source_online", "runtime"] as const) {
          checks.push(name === failed ? fail(name, failure.code, failure.error, failure.details as Record<string, unknown> | undefined) : { check: name, status: "unknown" });
        }
      } else {
        // Passed, or refused only for the single move's disk check, its last
        // step: that is judged below with the batch's sum instead.
        const validated = "validated" in validation ? validation.validated : null;
        checks.push({ check: "no_active_migration", status: "pass" }, { check: "target_online", status: "pass" });
        checks.push(validated?.placeWithoutSource
          ? fail("source_online", "AGENT_HAS_NO_SOURCE_MACHINE", "This agent's Computer can no longer bring it over (its access was revoked); move it on its own.")
          : { check: "source_online", status: "pass" });
        checks.push(validated && !validated.placeWithoutSource ? await runtimeCheck(validated) : { check: "runtime", status: "unknown" });
      }
    }

    // A warning, never a block: the move's stop ends the Workers running then (agentMigrationWorkers.ts).
    if (sourceMatches) {
      const running = await orchestrator?.getAgentMigrationRunningWorkers?.(item.agentId, item.sourceMachineId) ?? [];
      const workers = await runningWorkersForViewer(input.serverId, item.agentId, running, input.viewerUserId);
      const message = formatAgentMigrationRunningWorkersWarning(workers);
      if (message) checks.push({ check: AGENT_MIGRATION_WORKERS_RUNNING_CHECK, status: "warn", message, details: { workers } });
    }

    const agentIdsOnSource = input.manifest.items.filter((other) => other.sourceMachineId === item.sourceMachineId).map((other) => other.agentId);
    const bytes = await workspaceBytes(orchestrator, item.agentId, item.sourceMachineId, agentIdsOnSource, scans);
    sizes.push(bytes);
    checks.push(bytes === null
      ? fail("workspace_size", WORKSPACE_SIZE_UNKNOWN, "This agent's workspace size could not be measured, so the target's free space cannot be checked; make sure its Computer is online and try again.")
      : { check: "workspace_size", status: "pass", details: { bytes } });
    items.push({ index, agentId: item.agentId, sourceMachineId: item.sourceMachineId, targetMachineId: item.targetMachineId, ok: true, checks });
  }

  // Every move to one target, added up (scenario 1.2): its free space must hold them all plus the headroom.
  const targets = [...new Set(input.manifest.items.map((item) => item.targetMachineId))];
  for (const targetMachineId of targets) {
    const onTarget = items.filter((item) => item.targetMachineId === targetMachineId);
    const disk = await orchestrator?.getMachineDiskStatus?.(targetMachineId) ?? null;
    let check: BatchPrecheckCheck;
    if (onTarget.some((item) => sizes[item.index] === null)) {
      check = fail("target_disk", WORKSPACE_SIZE_UNKNOWN, "A workspace moving to this Computer has no known size, so its free space cannot be checked for the whole batch.", { aggregated: true });
    } else if (!disk) {
      // As the single move: a target with no disk report is not refused.
      check = { check: "target_disk", status: "unknown" };
    } else {
      const total = onTarget.reduce((sum, item) => sum + (sizes[item.index] ?? 0), 0);
      const shortfall = agentMigrationTargetDiskShortfall({ disk, workspaceBytes: total });
      if (shortfall) {
        const [target] = await getDb().select({ name: machines.name }).from(machines).where(eq(machines.id, targetMachineId)).limit(1);
        check = fail("target_disk", AGENT_MIGRATION_TARGET_DISK_FULL,
          `${target?.name ?? "The target"} has ${formatAgentMigrationDiskBytes(shortfall.availableBytes)} free; the ${onTarget.length} moves to it need at least ${formatAgentMigrationDiskBytes(shortfall.requiredBytes)} together (their workspaces plus room for the agents to work).`,
          { ...shortfall, aggregated: true });
      } else {
        check = { check: "target_disk", status: "pass", details: { workspaceBytes: total, availableBytes: disk.availableBytes, aggregated: true } };
      }
    }
    for (const item of onTarget) item.checks.push(check);
  }
  for (const item of items) item.ok = !item.checks.some((check) => check.status === "fail");
  return { ok: items.every((item) => item.ok), checkedAt: input.now.toISOString(), items };
}

/** Whether a precheck failed only because a move's source changed (confirmation answers BATCH_MANIFEST_STALE then). */
export function precheckSourceChanged(precheck: BatchPrecheck): boolean {
  return precheck.items.some((item) => item.checks.some((check) => check.check === "source_matches" && check.status === "fail"));
}
