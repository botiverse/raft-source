// Starting a migration to another Computer: the checks and the provisioning
// that `POST /api/agents/:id/migrate` (a person, routes/agents.ts) and
// `POST /internal/agent-api/migrations/retry` (an agent retrying its
// size-failed migration once, routes/internalAgentApi.ts) share, so both
// starts check the same things in the same order and provision the same way.
// Each route answers the failures in its own words and codes.
import { codexAccessMoveRefusal } from "../services/codexAccessGate";
import type { Request, Response } from "express";
import type { Server as SocketServer } from "socket.io";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import {
  AGENT_MIGRATION_SOURCE_DRAIN_CAPABILITY,
  AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY,
  readAgentMigrationLeaveOut,
  type AgentMigrationLeaveOutProblem,
  type AgentMigrationLeaveOutRecord,
  hydrateRuntimeConfig,
  isBuiltInRuntimeConfigMissingProvider,
  isExternalAgentRuntime,
  type AgentMigrationUserErrorCode,
  type RuntimeConfig,
  type RuntimeConfigHydrationInput,
  type RuntimePreflightResult,
  type AgentMigrationPreflightShown,
} from "@botiverse/raft-shared";
import { getDb, type DatabaseTransaction } from "../db/index";
import { agentMigrations, agents, machines } from "../db/schema";
import * as agentMigrationService from "../services/agentMigrationService";
import type { AgentOrchestrator, MachineMigrationTransportState } from "../services/agentOrchestrator";
import {
  computerSupportsRuntimeForServer,
  type ServerRuntimeAvailabilityContext,
} from "../services/machineRuntimeAvailability";
import { emitAgentMigrationUpdated } from "../services/agentMigrationRealtime";
import { findAccessRevokedMachineIds } from "../services/computerAgents";
import { BuiltInModelCatalogError, isBuiltInCatalogCheckedSelection } from "../services/builtinModelCatalogCompatibility";
import { MachineCatalogStaleError } from "../services/machineCatalogAuthority";
import { requireTeamBillingFeature } from "../services/planService";
import { handleMachineLocalRouting } from "../machineLocalReplay";
import { openAgentRowSecrets } from "../services/agentSecretCrypto";

export const MIGRATION_MACHINE_ONLINE_MAX_AGE_MS = 2 * 60 * 1000;

export function sendBuiltInCatalogError(
  res: Response,
  error: BuiltInModelCatalogError | MachineCatalogStaleError,
): void {
  if (error instanceof MachineCatalogStaleError) {
    // refusal-ok: top-level recovery tells the migration dialog what to do next (web agentMigration/errors.ts)
    res
      .status(409)
      .json({ error: error.message, code: error.code, recovery: "retry" });
    return;
  }
  // refusal-ok: top-level requestedModel / versions / recovery, read by the migration dialog (web agentMigration/errors.ts)
  res.status(409).json({
    error: error.message,
    code: error.code,
    requestedModel: error.requestedModel,
    daemonVersion: error.daemonVersion,
    computerVersion: error.computerVersion,
    catalogRuntimeVersion: error.catalogRuntimeVersion,
    recovery: error.recovery,
  });
}

export function sendBuiltInCatalogUnavailable(
  res: Response,
  versions: { daemonVersion?: string | null; computerVersion?: string | null } = {},
): void {
  sendBuiltInCatalogError(
    res,
    new BuiltInModelCatalogError(
      "builtin_catalog_unavailable",
      "The target Computer's Built-in model catalog is unavailable. Retry after the Computer reconnects.",
      {
        daemonVersion: versions.daemonVersion ?? null,
        computerVersion: versions.computerVersion ?? null,
        recovery: "retry",
      },
    ),
  );
}

/**
 * Catalog-missing is a diagnostic on the write paths, not a rejection.
 *
 * Ruled by @artin (#proj-daemon task #322): a model id absent from the target Computer's catalog
 * must not, on its own, refuse a write. The catalog reports what one machine currently advertises;
 * it is not the backend's final statement of what can run. Each machine upgrades on its own
 * schedule, so rejecting on absence blocks agents one machine at a time rather than failing once,
 * loudly.
 *
 * DELIBERATELY NARROW -- only `builtin_model_unsupported_by_target` is demoted:
 *   - `builtin_catalog_unavailable` still rejects. That code means the catalog could not be read at
 *     all, i.e. UNKNOWN, not KNOWN-ABSENT. Treating unknown as permission is a separate decision
 *     and nobody has made it. (Scope confirmed by @Huaihuai before this change was written.)
 *   - every other error, and every other config/permission check on these routes, is untouched:
 *     this only removes catalog absence as a *sufficient* reason to reject.
 *
 * Returning null puts the caller on the exact path it already takes for a non-preset config, so no
 * catalog authority is leased -- there is no catalog-supported model to pin.
 */
export async function validateBuiltInPresetForWrite(
  agentOrchestrator: AgentOrchestrator,
  machineId: string,
  runtimeConfig: RuntimeConfig,
): Promise<
  Awaited<ReturnType<AgentOrchestrator["validateBuiltInPresetForMachine"]>>
> {
  try {
    return await agentOrchestrator.validateBuiltInPresetForMachine(
      machineId,
      runtimeConfig,
    );
  } catch (error) {
    if (
      error instanceof BuiltInModelCatalogError &&
      error.code === "builtin_model_unsupported_by_target"
    ) {
      console.warn(
        `[agents] Built-in catalog on machine ${machineId} does not list ${
          error.requestedModel ?? "the requested model"
        }; accepting the write (task #322). Start-time behaviour is unchanged.`,
      );
      return null;
    }
    throw error;
  }
}

export type MigrationTransferProvisioner = typeof agentMigrationService.provisionAgentMigrationObjectStoreTransfer;
export type MigrationLeaseDelivery = agentMigrationService.AgentMigrationTransportLeaseDelivery;

export class MigrationRoutePreflightError extends Error {
  constructor(
    readonly status: number,
    readonly code: "MIGRATION_TRANSPORT_NOT_PROVISIONED" | "MIGRATION_TRANSPORT_LOST" | "MIGRATION_TRANSPORT_PROVISION_FAILED",
    message: string,
  ) {
    super(message);
    this.name = "MigrationRoutePreflightError";
  }
}

export function machineSupportsRuntime(
  runtimes: string[] | null,
  runtime: string,
  context?: ServerRuntimeAvailabilityContext,
): boolean {
  return computerSupportsRuntimeForServer(runtimes, runtime, context);
}

export type MigrationComputerCapabilitySide = "source" | "target";
export type MigrationComputerCapabilityReason = "runtime_unconfirmed" | "runtime_missing";

export interface MigrationComputerCapabilityFailure {
  side: MigrationComputerCapabilitySide;
  reason: MigrationComputerCapabilityReason;
  runtime: string;
}

export interface MigrationComputerCapabilityDetails {
  failures: MigrationComputerCapabilityFailure[];
}

/** task #1268: why the target cannot accept the migration right now (retryable). */
export interface MigrationTargetRuntimeDetectionDetails {
  side: "target";
  runtime: string;
  detectionStatus: "pending" | "incomplete";
  reason?: "deadline" | "child_failed" | "cancelled";
  retryable: true;
}

/** #proj-raft-computer:#135: why the target's runtime could not answer there (TARGET_RUNTIME_NOT_READY). */
export interface MigrationTargetRuntimeNotReadyDetails {
  side: "target";
  runtime: string;
  computerName: string;
  /** The answer as this person may see it: `not_ready` when they may not see the target's runtime accounts. */
  preflight: AgentMigrationPreflightShown;
}

export type MigrationErrorDetails = (
  | MigrationResumableCapabilityDetail
  | MigrationComputerCapabilityDetails
  | MigrationTargetRuntimeDetectionDetails
  | MigrationTargetRuntimeNotReadyDetails
  | MigrationLeaveOutInvalidDetails
);

/** MIGRATION_LEAVE_OUT_INVALID: the first refused path (null when `leaveOut` itself is malformed). */
export interface MigrationLeaveOutInvalidDetails {
  path: string | null;
  problem: AgentMigrationLeaveOutProblem;
}

export function computerRuntimeFailures(args: {
  /** undefined: no source Computer (an agent placed on the target without one). */
  sourceRuntimes: string[] | null | undefined;
  targetRuntimes: string[] | null;
  runtime: string;
  sourceAvailability?: ServerRuntimeAvailabilityContext;
  targetAvailability?: ServerRuntimeAvailabilityContext;
}): MigrationComputerCapabilityFailure[] {
  const failures: MigrationComputerCapabilityFailure[] = [];
  for (const [side, runtimes, availability] of [
    ["source", args.sourceRuntimes, args.sourceAvailability],
    ["target", args.targetRuntimes, args.targetAvailability],
  ] as const) {
    if (runtimes === undefined) continue;
    if (machineSupportsRuntime(runtimes, args.runtime, availability)) continue;
    if (!Array.isArray(runtimes)) {
      failures.push({ side, reason: "runtime_unconfirmed", runtime: args.runtime });
    } else {
      failures.push({ side, reason: "runtime_missing", runtime: args.runtime });
    }
  }
  return failures;
}

function agentRuntimeColumns(agent: RuntimeConfigHydrationInput & { runtime: string; model: string | null }): ValidatedComputerMigration["agentRuntime"] {
  return {
    runtime: agent.runtime,
    model: agent.model,
    runtimeConfig: agent.runtimeConfig,
    reasoningEffort: agent.reasoningEffort,
    envVars: agent.envVars,
  };
}

/**
 * #proj-raft-computer:#135: what a migration start says about the target
 * preflight. `aware`: the client reads TARGET_RUNTIME_NOT_READY and can offer
 * "Move anyway" (`preflight: "v1"`); a client without it (an older web, the
 * mobile app) is never refused for it and moves as before. `override`: the
 * person chose to move anyway (`preflightOverride: true`), only meaningful
 * with `aware`.
 */
export function parseMigrationPreflightStart(body: unknown): { aware: boolean; override: boolean } {
  const fields = body && typeof body === "object" ? body as { preflight?: unknown; preflightOverride?: unknown } : {};
  const aware = fields.preflight === "v1";
  return { aware, override: aware && fields.preflightOverride === true };
}

/**
 * A start's `leaveOut`: paths the person chose to leave out, offered after a
 * migration over the size limit. Checked before anything is written: each
 * path (agentMigrationLeaveOutProblem: never MEMORY.md or notes/; the
 * Computer always keeps MEMORY.md but not yet notes/, so until a Computer
 * version that always keeps notes/ is what users run, this refusal is the
 * protection, not a hint: agentMigrationLeaveOut.api.test.ts guards it), then the
 * source (it must advertise AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY;
 * an older one would pack them anyway). `leaveOut` (null without
 * paths) is what the migration row stores; its source leases carry it.
 */
export function readMigrationLeaveOutStart(input: {
  body: unknown;
  sourceCapabilities: readonly string[] | null;
  now: Date;
}):
  | { leaveOut: AgentMigrationLeaveOutRecord | null }
  | { failure: ComputerMigrationStartFailure } {
  const fields = input.body && typeof input.body === "object" ? input.body as { leaveOut?: unknown } : {};
  const read = readAgentMigrationLeaveOut(fields.leaveOut);
  if (read.kind === "absent") return { leaveOut: null };
  if (read.kind === "invalid") {
    return {
      failure: {
        status: 400,
        code: "MIGRATION_LEAVE_OUT_INVALID",
        error: read.problem === "always_moved"
          ? "MEMORY.md, notes/, the ignore files and .raft/ always move; they cannot be left out."
          : "Each path to leave out is a workspace-relative path or a `**/<name>` line.",
        details: { path: read.path, problem: read.problem },
      },
    };
  }
  if (!input.sourceCapabilities?.includes(AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY)) {
    return {
      failure: {
        status: 409,
        code: "MIGRATION_LEAVE_OUT_UNSUPPORTED",
        error: "The source computer's Raft version cannot leave paths out of a migration; update it first.",
      },
    };
  }
  return { leaveOut: { paths: read.paths, addedAt: input.now.toISOString() } };
}

/** The error text of TARGET_RUNTIME_NOT_READY (clients show their own copy from `details.preflight`). */
export function targetRuntimeNotReadyMessage(result: AgentMigrationPreflightShown): string {
  switch (result.kind) {
    case "needs_login": return "The agent's runtime is not signed in on the target computer";
    case "credential_invalid": return "The agent's runtime sign-in on the target computer was rejected";
    case "usage_limit": return "The agent's runtime has reached its usage limit on the target computer";
    default: return "The agent's runtime cannot answer on the target computer";
  }
}

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

/**
 * Migration needs a migration transport reported by both computers. Every
 * Computer at or above the built-in version floor advertises AGENT_MIGRATION_CAPABILITY
 * with it, so a missing transport means the computer has not reported one
 * (not ready yet, or too old). Both computers are checked online first
 * (TARGET_COMPUTER_OFFLINE, SOURCE_COMPUTER_OFFLINE), so this is never the
 * answer for an offline one. `side` names the computer(s) missing it.
 * The `capability_missing` reason and MIGRATION_RESUMABLE_CAPABILITY_REQUIRED
 * code are kept: web and the shared refusal registry read them.
 */
export interface MigrationResumableCapabilityDetail {
  side: "source" | "target" | "both";
  reason: "capability_missing";
}

export function migrationCapabilityDetail(
  source: MachineMigrationTransportState | null,
  target: MachineMigrationTransportState | null,
): MigrationResumableCapabilityDetail | null {
  const sourceMissing = !source;
  const targetMissing = !target;
  if (!sourceMissing && !targetMissing) return null;
  return { side: sourceMissing && targetMissing ? "both" : sourceMissing ? "source" : "target", reason: "capability_missing" };
}

export function getMigrationTransferProvisioner(req: { app: { get(name: string): unknown } }): MigrationTransferProvisioner {
  return (req.app.get("agentMigrationObjectStoreTransferProvisioner") as MigrationTransferProvisioner | undefined)
    ?? agentMigrationService.provisionAgentMigrationObjectStoreTransfer;
}

export function leaseStateFromDelivery(
  delivery: MigrationLeaseDelivery,
): agentMigrationService.AgentMigrationTransferLeaseState {
  const msg = delivery.message;
  return {
    provider: msg.provider,
    role: msg.role,
    transferKind: msg.transferKind,
    leaseSource: msg.leaseSource,
    migrationId: msg.migrationId,
    migrationGeneration: msg.migrationGeneration,
    sessionId: msg.sessionId,
    expiresAt: msg.expiresAt,
    maxBytes: msg.maxBytes,
  };
}

export function assertMigrationTransferLeaseReady(input: {
  migration: agentMigrationService.AgentMigrationRow;
  source: MigrationLeaseDelivery;
  target: MigrationLeaseDelivery;
  now: Date;
}): void {
  const sourceVerdict = agentMigrationService.evaluateAgentMigrationTransferLeaseReady({
    migration: input.migration,
    lease: leaseStateFromDelivery(input.source),
    role: "source",
    now: input.now,
  });
  if (!sourceVerdict.ready) {
    throw new MigrationRoutePreflightError(
      422,
      sourceVerdict.code,
      `Source migration transfer lease is not ready: ${sourceVerdict.reason}`,
    );
  }

  const targetVerdict = agentMigrationService.evaluateAgentMigrationTransferLeaseReady({
    migration: input.migration,
    lease: leaseStateFromDelivery(input.target),
    role: "target",
    now: input.now,
  });
  if (!targetVerdict.ready) {
    throw new MigrationRoutePreflightError(
      422,
      targetVerdict.code,
      `Target migration transfer lease is not ready: ${targetVerdict.reason}`,
    );
  }
}

/**
 * Whether the agent has a non-terminal migration. A pre-check only: /migrate inserts against the
 * one-active-migration-per-agent unique index, which is what makes it race-free.
 */
export async function hasActiveAgentMigration(tx: DatabaseTransaction, agentId: string): Promise<boolean> {
  const [activeMigration] = await tx
    .select({ id: agentMigrations.id })
    .from(agentMigrations)
    .where(and(
      eq(agentMigrations.agentId, agentId),
      inArray(agentMigrations.state, [...agentMigrationService.ACTIVE_AGENT_MIGRATION_STATES]),
    ))
    .limit(1);
  return Boolean(activeMigration);
}

/** A start refused before anything was written; the route answers it (sendMigrationError, or its own code). */
export interface ComputerMigrationStartFailure {
  status: number;
  code: AgentMigrationUserErrorCode;
  error: string;
  details?: MigrationErrorDetails;
}

/** What the checks found, for provisioning (computeValidatedMigration's result). */
export interface ValidatedComputerMigration {
  agentId: string;
  targetMachineId: string;
  /** The target's name now (the migration row snapshots it again under lock). */
  targetMachineName: string;
  runtimeConfig: RuntimeConfig;
  /** The agent's runtime columns, opened (the migration preflight reads which login it signs in with). */
  agentRuntime: RuntimeConfigHydrationInput & { runtime: string; model: string | null };
  /** No source to bring anything from (no Computer, or one whose access was revoked): placed, not migrated. */
  placeWithoutSource: boolean;
  revokedSourceMachineId: string | null;
  /** The Computer the agent is on, when it can bring the agent over. */
  sourceMachineId: string | null;
  /** The source's migration capabilities, as it advertised them (empty when unknown). */
  sourceCapabilities: readonly string[];
  sourceDrainsBeforeStop: boolean;
}

/**
 * The checks of a start to another Computer, in the order the owner route has
 * always answered them: the agent and its source, the target (in the server,
 * not the source, runtime detection finished, runtime supported, migration
 * capability on both Computers, online), then no active migration. Reads
 * only; the start's write transaction re-checks what it must under its locks.
 * `targetComputer` is the target's id or name.
 */
export async function validateComputerMigrationStart(input: {
  serverId: string;
  agentId: string;
  targetComputer: string;
  orchestrator: AgentOrchestrator | undefined;
  now: Date;
}): Promise<{ failure: ComputerMigrationStartFailure } | { validated: ValidatedComputerMigration }> {
  const { serverId, targetComputer, now } = input;
  const agentOrchestrator = input.orchestrator;
  const result = await getDb().transaction(async (tx): Promise<ComputerMigrationStartFailure | { validated: ValidatedComputerMigration }> => {
    const [agent] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.id, input.agentId), eq(agents.serverId, serverId), isNull(agents.deletedAt)))
      .limit(1);
    if (!agent) {
      return { status: 404, code: "AGENT_NOT_FOUND", error: "Agent not found" };
    }
    // An agent on no Computer is placed on the target instead (placeAgentWithoutSource): the
    // same target checks below, nothing on a source to check. External and cloud agents never
    // run on a Computer.
    if (!agent.machineId && (isExternalAgentRuntime(agent.runtime) || agent.executionMode !== "byoc")) {
      return { status: 409, code: "AGENT_HAS_NO_SOURCE_MACHINE", error: "Agent has no source computer" };
    }
    const [boundMachine] = agent.machineId
      ? await tx
        .select()
        .from(machines)
        .where(and(eq(machines.id, agent.machineId), eq(machines.serverId, serverId)))
        .limit(1)
      : [];
    // Reconciler step 15 (B15): a Computer whose access was revoked never connects again, so it
    // can bring nothing over: the agent is placed on the target as one on no Computer is.
    const sourceAccessRevoked = Boolean(boundMachine)
      && (await findAccessRevokedMachineIds(tx, [boundMachine!.id])).has(boundMachine!.id);
    const placeWithoutSource = !agent.machineId || sourceAccessRevoked;
    const sourceMachine = sourceAccessRevoked ? undefined : boundMachine;
    const [targetMachine] = await tx
      .select()
      .from(machines)
      .where(and(
        eq(machines.serverId, serverId),
        isUuid(targetComputer)
          ? or(eq(machines.id, targetComputer), eq(machines.name, targetComputer))
          : eq(machines.name, targetComputer),
      ))
      .limit(1);
    if (!targetMachine) {
      return { status: 422, code: "TARGET_COMPUTER_NOT_IN_SERVER", error: "Target computer is not in this server" };
    }
    if (targetMachine.id === agent.machineId) {
      return { status: 409, code: "TARGET_COMPUTER_MATCHES_SOURCE", error: "Target computer matches the source computer" };
    }
    if (!boundMachine && !placeWithoutSource) {
      return { status: 409, code: "AGENT_HAS_NO_SOURCE_MACHINE", error: "Agent source computer is not available" };
    }

    // task #1268 (archer ruling): while the TARGET is still detecting this
    // runtime, or its last round never probed it, refuse with a retryable
    // 409 instead of committing a migration the target may not be able to
    // start. The source side keeps the existing check (the agent ran there).
    const targetDetection = await agentOrchestrator?.getMachineRuntimeDetection?.(targetMachine.id) ?? null;
    const targetRuntimeUnconfirmed = targetDetection?.status === "pending"
      || (targetDetection?.status === "incomplete" && (targetDetection.unfinishedRuntimes ?? []).includes(agent.runtime));
    if (targetDetection && targetRuntimeUnconfirmed) {
      const detectionStatus: "pending" | "incomplete" = targetDetection.status === "pending" ? "pending" : "incomplete";
      const details: MigrationTargetRuntimeDetectionDetails = {
        side: "target",
        runtime: agent.runtime,
        detectionStatus,
        ...(detectionStatus === "incomplete" ? { reason: targetDetection.reason ?? "child_failed" } : {}),
        retryable: true,
      };
      return {
        status: 409,
        code: "TARGET_RUNTIME_DETECTION_PENDING",
        error: detectionStatus === "pending"
          ? "The target computer is still detecting its runtimes; try again in a moment"
          : `The target computer's last runtime detection did not finish for ${agent.runtime}; rescan its runtimes and try again`,
        details,
      };
    }
    const [sourceAvailability, targetAvailability] = await Promise.all([
      sourceMachine && agentOrchestrator?.resolveMachineRuntimeAvailability
        ? agentOrchestrator.resolveMachineRuntimeAvailability(serverId, sourceMachine.id)
        : Promise.resolve(undefined),
      agentOrchestrator?.resolveMachineRuntimeAvailability
        ? agentOrchestrator.resolveMachineRuntimeAvailability(serverId, targetMachine.id)
        : Promise.resolve(undefined),
    ]);
    const capabilityFailures = computerRuntimeFailures({
      sourceRuntimes: sourceMachine ? sourceMachine.runtimes : undefined,
      targetRuntimes: targetMachine.runtimes,
      runtime: agent.runtime,
      sourceAvailability,
      targetAvailability,
    });
    if (capabilityFailures.length > 0) {
      return {
        status: 422,
        code: "COMPUTER_CAPABILITY_INSUFFICIENT",
        error: placeWithoutSource
          ? "The target computer must support the agent's runtime"
          : "Both source and target computers must support the agent's runtime",
        details: { failures: capabilityFailures },
      };
    }

    // Online first: an offline target reports no migration transport, and
    // "not online" is the true answer there.
    const targetStatus = agentOrchestrator ? await agentOrchestrator.getMachineStatus(targetMachine.id) : "offline";
    const heartbeatFresh = Boolean(
      targetMachine.lastHeartbeat &&
      now.getTime() - targetMachine.lastHeartbeat.getTime() <= MIGRATION_MACHINE_ONLINE_MAX_AGE_MS,
    );
    if (targetStatus !== "online" || !heartbeatFresh) {
      return { status: 409, code: "TARGET_COMPUTER_OFFLINE", error: "Target computer is not online" };
    }
    // The source too: an offline source reports no migration transport, and
    // "needs a Raft Computer update" would be the wrong answer there.
    if (sourceMachine) {
      const sourceStatus = agentOrchestrator ? await agentOrchestrator.getMachineStatus(sourceMachine.id) : "offline";
      const sourceHeartbeatFresh = Boolean(
        sourceMachine.lastHeartbeat &&
        now.getTime() - sourceMachine.lastHeartbeat.getTime() <= MIGRATION_MACHINE_ONLINE_MAX_AGE_MS,
      );
      if (sourceStatus !== "online" || !sourceHeartbeatFresh) {
        return { status: 409, code: "SOURCE_COMPUTER_OFFLINE", error: "Source computer is not online" };
      }
    }

    // Placing an agent on no Computer transfers nothing: no migration transport to require.
    const [sourceTransport, targetTransport] = sourceMachine
      ? await Promise.all([
        agentOrchestrator?.getMachineMigrationTransport(sourceMachine.id) ?? null,
        agentOrchestrator?.getMachineMigrationTransport(targetMachine.id) ?? null,
      ])
      : [null, null];
    const capabilityDetail = sourceMachine ? migrationCapabilityDetail(sourceTransport, targetTransport) : null;
    if (capabilityDetail) {
      return {
        status: 422,
        code: "MIGRATION_RESUMABLE_CAPABILITY_REQUIRED",
        error: capabilityDetail.side === "both"
          ? "Neither Computer can take part in a move right now. Make sure Raft Computer is up to date on each, then try again."
          : capabilityDetail.side === "source"
            ? "The agent's current Computer can't take part in a move right now. Make sure Raft Computer is up to date, then try again."
            : "The Computer you chose can't take part in a move right now. Make sure Raft Computer is up to date, then try again.",
        details: capabilityDetail,
      };
    }

    // Task #113: an agent with a Codex access choice moves only to a Computer
    // that runs it; an older one would start it with full access. Checked after
    // the online check: an offline target's capability is unknown, and
    // "not online" is the true answer there.
    const codexAccessRefusal = await codexAccessMoveRefusal(agentOrchestrator, targetMachine.id, hydrateRuntimeConfig(openAgentRowSecrets(agent)));
    if (codexAccessRefusal) {
      return { status: 422, code: "COMPUTER_CAPABILITY_INSUFFICIENT", error: codexAccessRefusal.error };
    }

    if (await hasActiveAgentMigration(tx, agent.id)) {
      return { status: 409, code: "MIGRATION_ALREADY_IN_PROGRESS", error: "Agent already has an active migration" };
    }

    return {
      validated: {
        agentId: agent.id,
        targetMachineId: targetMachine.id,
        targetMachineName: targetMachine.name,
        runtimeConfig: hydrateRuntimeConfig(openAgentRowSecrets(agent)),
        agentRuntime: agentRuntimeColumns(openAgentRowSecrets(agent)),
        placeWithoutSource,
        revokedSourceMachineId: sourceAccessRevoked ? boundMachine!.id : null,
        sourceMachineId: sourceMachine?.id ?? null,
        sourceCapabilities: sourceTransport?.capabilities ?? [],
        // Reconciler step 14 (Q-H): the source waits for its agent to be quiet before it stops it.
        sourceDrainsBeforeStop: sourceTransport?.capabilities?.includes(AGENT_MIGRATION_SOURCE_DRAIN_CAPABILITY) === true,
      },
    };
  });
  return "validated" in result ? result : { failure: result };
}

/**
 * The target Computer's Built-in model catalog check, for an agent on a
 * Built-in preset (builtInCatalogSelection): answered by the replica holding the target's connection
 * (the request is replayed there when it is another one). "handled": the
 * response was sent (a refusal, or the owner replica's answer). Otherwise
 * the catalog authority to release once the start is done.
 */
export async function acquireMigrationTargetCatalogAuthority(
  req: Request,
  res: Response,
  agentOrchestrator: AgentOrchestrator | undefined,
  validated: Pick<ValidatedComputerMigration, "targetMachineId" | "runtimeConfig">,
): Promise<"handled" | (() => void)> {
  const config = validated.runtimeConfig;
  // A Built-in agent with no provider moves without a catalog check: there is
  // no provider to check its model against on the target. The move itself
  // needs none; the agent then answers "has no model provider" when started.
  if (isBuiltInRuntimeConfigMissingProvider(config)) return () => undefined;
  if (!isBuiltInCatalogCheckedSelection(config)) return () => undefined;
  if (!agentOrchestrator) {
    sendBuiltInCatalogUnavailable(res);
    return "handled";
  }
  const routing = await handleMachineLocalRouting(
    req,
    res,
    validated.targetMachineId,
    () => agentOrchestrator.hasMachineLocally(validated.targetMachineId),
  );
  if (routing === "handled") return "handled";
  if (routing !== "confirmed_local") {
    sendBuiltInCatalogUnavailable(res);
    return "handled";
  }
  const catalogValidation = await validateBuiltInPresetForWrite(
    agentOrchestrator,
    validated.targetMachineId,
    config,
  );
  if (!catalogValidation) return () => undefined;
  return agentOrchestrator.acquireBuiltInCatalogAuthority(validated.targetMachineId, catalogValidation.authority);
}

/** The Pro plan refusal, so the route can note the paywall hit. */
export interface ComputerMigrationPlanRequired extends ComputerMigrationStartFailure {
  planRequired: true;
}

/**
 * After the checks: the Pro plan (the last start-only gate before any
 * transport is provisioned or grant is minted), the transfer provision, then
 * the migration row and both transport leases in one write transaction, which
 * re-authorizes the starter under row locks (actorFence) and, for an agent's
 * retry, re-checks the failed migration (agentRetry). Throws what the write
 * throws (FencedAuthorizationDeniedError, ServerMembershipRevokedError,
 * MigrationRoutePreflightError, AgentMigrationRetryRefusedError).
 */
export async function provisionComputerMigrationStart(input: {
  serverId: string;
  validated: Pick<ValidatedComputerMigration, "agentId" | "targetMachineId" | "sourceDrainsBeforeStop">;
  initiatedByUserId: string;
  actorFence: agentMigrationService.AgentMigrationActorFence;
  agentRetry?: { retryOfMigrationId: string; triggeredByAgentId: string };
  /** The person's leave-out paths (readMigrationLeaveOutStart), for the source lease. */
  leaveOut?: AgentMigrationLeaveOutRecord | null;
  provisioner: MigrationTransferProvisioner;
  now: Date;
  /** Runs in the start's write transaction once the row and leases exist (the retry's audit event). */
  inStartTransaction?: (tx: DatabaseTransaction, provisioning: agentMigrationService.AgentMigrationProvisioningResult) => Promise<void>;
}): Promise<
  | { failure: ComputerMigrationStartFailure | ComputerMigrationPlanRequired }
  | { provisioning: agentMigrationService.AgentMigrationProvisioningResult }
> {
  const db = getDb();
  const { now, validated } = input;
  try {
    await requireTeamBillingFeature(db, input.serverId, "Agent migration", now);
  } catch (err) {
    if (err instanceof Error && err.message === "Agent migration requires the Pro plan.") {
      return { failure: { status: 403, code: "MIGRATION_PRO_PLAN_REQUIRED", error: err.message, planRequired: true } };
    }
    throw err;
  }
  let transferProvision: agentMigrationService.AgentMigrationObjectStoreTransferProvision;
  try {
    transferProvision = await input.provisioner();
  } catch (err) {
    return {
      failure: {
        status: 422,
        code: "MIGRATION_TRANSPORT_PROVISION_FAILED",
        error: err instanceof Error ? err.message : "Failed to provision migration transfer lease",
      },
    };
  }

  return await db.transaction(async (tx) => {
    try {
      const provisioning = await agentMigrationService.beginAgentMigrationProvisioning({
        agentId: validated.agentId,
        targetMachineId: validated.targetMachineId,
        sourceDrainsBeforeStop: validated.sourceDrainsBeforeStop,
        initiatedByUserId: input.initiatedByUserId,
        // Task #93 line C: re-authorize the initiator under row locks inside this write transaction.
        actorFence: input.actorFence,
        ...(input.agentRetry ? { agentRetry: input.agentRetry } : {}),
        ...(input.leaveOut ? { leaveOut: input.leaveOut } : {}),
        now,
        transportProvider: transferProvision.provider,
        transportSessionId: transferProvision.sessionId,
        transportLeaseMs: transferProvision.leaseMs,
        transportMaxBytes: transferProvision.maxBytes,
      }, tx);
      assertMigrationTransferLeaseReady({
        migration: provisioning.migration,
        source: provisioning.source,
        target: provisioning.target,
        now,
      });
      await input.inStartTransaction?.(tx, provisioning);
      return { provisioning } as const;
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      if (/idx_agent_migrations_active_agent|duplicate key|constraint/i.test(message)) {
        return { failure: { status: 409, code: "MIGRATION_ALREADY_IN_PROGRESS", error: "Agent already has an active migration" } } as const;
      }
      throw err;
    }
  });
}

/**
 * Hand both Computers their transport lease. On a send failure the migration
 * is marked failed (transport provision failed) and the failure returned; null
 * once both were sent.
 */
export async function sendComputerMigrationLeases(input: {
  io: SocketServer | undefined;
  orchestrator: AgentOrchestrator | undefined;
  provisioning: agentMigrationService.AgentMigrationProvisioningResult;
}): Promise<ComputerMigrationStartFailure | null> {
  const { provisioning, orchestrator } = input;
  try {
    await Promise.all([
      orchestrator?.sendAgentMigrationTransportLease(provisioning.source.machineId, provisioning.source.message),
      orchestrator?.sendAgentMigrationTransportLease(provisioning.target.machineId, provisioning.target.message),
    ]);
    return null;
  } catch (err) {
    const failed = await agentMigrationService.markAgentMigrationTransportProvisionFailed({
      migrationId: provisioning.migration.id,
      message: err instanceof Error ? err.message : "Failed to send migration transfer lease",
    });
    if (failed) await emitAgentMigrationUpdated(input.io, failed);
    return {
      status: 422,
      code: "MIGRATION_TRANSPORT_PROVISION_FAILED",
      error: err instanceof Error ? err.message : "Failed to send migration transfer lease",
    };
  }
}
