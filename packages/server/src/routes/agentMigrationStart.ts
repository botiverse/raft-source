// Starting a migration to another Computer: the checks and the provisioning
// that `POST /api/agents/:id/migrate` (a person, routes/agents.ts) and
// `POST /internal/agent-api/migrations/retry` (an agent retrying its
// size-failed migration once, routes/internalAgentApi.ts) share, so both
// starts check the same things in the same order and provision the same way.
// Each route answers the failures in its own words and codes.
//
// The start itself does not need a request (#wg-agent-migration:#31): a
// background caller (the batch executor) runs validateComputerMigrationStart,
// then startValidatedComputerMigration, which takes the actor as arguments
// (serverId, initiatedByUserId, actorFence, triggeredByAgentId, batchItem).
// Only the routes' answers, the catalog check's replay to the replica holding
// the target, and the person's own options (leaveOut, preflight) are request
// bound.
import { oneLineValue } from "../lib/refusal";
import { codexAccessMoveRefusal } from "../services/codexAccessGate";
import type { Request, Response } from "express";
import type { Server as SocketServer } from "socket.io";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY,
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_FEATURE_FLAG_KEY,
  AGENT_MIGRATION_PRECOPY_FEATURE_FLAG_KEY,
  AGENT_MIGRATION_SOURCE_DRAIN_CAPABILITY,
  AGENT_MIGRATION_SOURCE_PRECOPY_CAPABILITY,
  AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY,
  AGENT_MIGRATION_TARGET_DISK_FULL,
  agentMigrationTargetDiskShortfall,
  formatAgentMigrationDiskBytes,
  type AgentMigrationTargetDiskShortfall,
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
import { getDb, type DatabaseExecutor, type DatabaseTransaction } from "../db/index";
import { agentMigrationBatchItems, agentMigrationBatches, agentMigrations, agents, machines } from "../db/schema";
import { recordAgentOperatorEvent, type AgentOperatorEventDetailsInput } from "../services/agentOperatorEvents";
import * as agentMigrationService from "../services/agentMigrationService";
import type { AgentOrchestrator, MachineMigrationTransportState } from "../services/agentOrchestrator";
import {
  computerSupportsRuntimeForServer,
  type ServerRuntimeAvailabilityContext,
} from "../services/machineRuntimeAvailability";
import { emitAgentMigrationUpdated } from "../services/agentMigrationRealtime";
import { findAccessRevokedMachineIds } from "../services/computerAgents";
import { loadAgentMigrationReadiness } from "../services/agentMigrationReadiness";
import { BuiltInModelCatalogError, isBuiltInCatalogCheckedSelection } from "../services/builtinModelCatalogCompatibility";
import { MachineCatalogStaleError } from "../services/machineCatalogAuthority";
import { requireTeamBillingFeature } from "../services/planService";
import { evaluateFeatureFlag } from "../services/featureFlagService";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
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
  | AgentMigrationTargetDiskShortfall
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

export function agentRuntimeColumns(agent: RuntimeConfigHydrationInput & { runtime: string; model: string | null }): ValidatedComputerMigration["agentRuntime"] {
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
 * answer for an offline one, nor for a target still detecting its runtimes
 * (TARGET_RUNTIME_DETECTION_PENDING, #wg-agent-migration:#38). `side` names
 * the computer(s) missing it.
 * The `capability_missing` reason and MIGRATION_RESUMABLE_CAPABILITY_REQUIRED
 * code are kept: web and the shared refusal registry read them.
 */
export interface MigrationResumableCapabilityDetail {
  side: "source" | "target" | "both";
  reason: "capability_missing";
}

/** The app's transfer provisioner (tests replace it), for a caller that holds the app rather than a request. */
export function migrationTransferProvisionerOf(app: { get(name: string): unknown }): MigrationTransferProvisioner {
  return (app.get("agentMigrationObjectStoreTransferProvisioner") as MigrationTransferProvisioner | undefined)
    ?? agentMigrationService.provisionAgentMigrationObjectStoreTransfer;
}

export function getMigrationTransferProvisioner(req: { app: { get(name: string): unknown } }): MigrationTransferProvisioner {
  return migrationTransferProvisionerOf(req.app);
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
export async function hasActiveAgentMigration(tx: DatabaseExecutor, agentId: string): Promise<boolean> {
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
  /**
   * Two-pass move (#wg-agent-migration:#32 §C8): the source advertises
   * AGENT_MIGRATION_SOURCE_PRECOPY_CAPABILITY (and drains before stop) and the
   * target AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY. The start offers it only
   * where agent_migration_precopy_v0 is on as well (precopyOffered).
   */
  precopyCapable?: boolean;
  /**
   * Bundle encryption (#wg-agent-migration:#35 §4.2 step 1): which Computers
   * advertise AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY now. The start
   * encrypts only where both do and agent_migration_bundle_encryption is on
   * (bundleEncryptionOffered); otherwise the row records why not.
   */
  bundleEncryptionCapable?: { source: boolean; target: boolean };
}

/** Both Computers can run the two-pass move (ValidatedComputerMigration.precopyCapable). */
export function agentMigrationPrecopyCapable(
  sourceCapabilities: readonly string[] | null | undefined,
  targetCapabilities: readonly string[] | null | undefined,
): boolean {
  return (sourceCapabilities ?? []).includes(AGENT_MIGRATION_SOURCE_PRECOPY_CAPABILITY)
    && (sourceCapabilities ?? []).includes(AGENT_MIGRATION_SOURCE_DRAIN_CAPABILITY)
    && (targetCapabilities ?? []).includes(AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY);
}

/**
 * agent_migration_bundle_encryption for the server, read at start only.
 * Missing = off (plaintext, `flag_off`); a failed read is plaintext too, but
 * recorded as `flag_unavailable` so it is not counted as the flag being off.
 */
export async function bundleEncryptionOffered(
  serverId: string,
  evaluate: typeof evaluateFeatureFlag = evaluateFeatureFlag,
): Promise<{ flagOn: boolean; flagUnavailable: boolean }> {
  try {
    return { flagOn: (await evaluate({ key: AGENT_MIGRATION_BUNDLE_ENCRYPTION_FEATURE_FLAG_KEY, serverId })).enabled, flagUnavailable: false };
  } catch (err) {
    console.warn("[AgentMigration] bundle encryption flag evaluation failed; moving in plaintext (flag_unavailable)", serializeErrorForLog(err));
    return { flagOn: false, flagUnavailable: true };
  }
}

/** agent_migration_precopy_v0 for the server, read at start only; missing or failing = off (single pass). */
async function precopyOffered(serverId: string): Promise<boolean> {
  try {
    return (await evaluateFeatureFlag({ key: AGENT_MIGRATION_PRECOPY_FEATURE_FLAG_KEY, serverId })).enabled;
  } catch (err) {
    console.warn("[AgentMigration] precopy flag evaluation failed; moving in one pass", err instanceof Error ? err.message : err);
    return false;
  }
}

/** MIGRATION_TARGET_DISK_FULL's sentence; the Computer's name on one line (a name stored before the one-line rule, and an answer written without refuse()). */
export function targetDiskFullSentence(computerName: string, shortfall: { availableBytes: number; requiredBytes: number }): string {
  return `${oneLineValue(computerName)} has ${formatAgentMigrationDiskBytes(shortfall.availableBytes)} free; this move needs at least ${formatAgentMigrationDiskBytes(shortfall.requiredBytes)} `
    + "(the workspace plus room for the agent to work). Free disk space there, or choose another computer.";
}

/** MIGRATION_TARGET_DISK_FULL at start, or null (fits, or the target reported no disk). */
export async function targetDiskStartRefusal(
  orchestrator: Partial<Pick<AgentOrchestrator, "getMachineDiskStatus">> | undefined,
  targetMachine: { id: string; name: string },
  agentId: string,
  executor: DatabaseExecutor,
): Promise<ComputerMigrationStartFailure | null> {
  const disk = await orchestrator?.getMachineDiskStatus?.(targetMachine.id) ?? null;
  if (!disk) return null;
  const lastMeasured = (await loadAgentMigrationReadiness(agentId, executor)).lastMeasured;
  const shortfall = agentMigrationTargetDiskShortfall({
    disk,
    workspaceBytes: lastMeasured?.source === "packed" ? lastMeasured.bytes : 0,
  });
  if (!shortfall) return null;
  return {
    status: 409,
    code: AGENT_MIGRATION_TARGET_DISK_FULL,
    error: targetDiskFullSentence(targetMachine.name, shortfall),
    details: shortfall,
  };
}

type MigrationMachineRow = typeof machines.$inferSelect;

/** Who a check is about: the target (the picker shows these), or the source / the agent (the same for every target). */
export type MigrationCheckSubject = "target" | "source" | "agent";

/** One refusal of the check chain, with who it is about. */
export interface MigrationCheckFailure extends ComputerMigrationStartFailure {
  subject: MigrationCheckSubject;
  /** COMPUTER_CAPABILITY_INSUFFICIENT only: which of its two cases. */
  capability?: "runtime_missing" | "computer_too_old";
}

function startFailureOf(failure: MigrationCheckFailure): ComputerMigrationStartFailure {
  return {
    status: failure.status,
    code: failure.code,
    error: failure.error,
    ...(failure.details ? { details: failure.details } : {}),
  };
}

function machineOnlineFresh(status: string, machine: { lastHeartbeat: Date | null }, now: Date): boolean {
  return status === "online" && Boolean(
    machine.lastHeartbeat && now.getTime() - machine.lastHeartbeat.getTime() <= MIGRATION_MACHINE_ONLINE_MAX_AGE_MS,
  );
}

/**
 * #wg-agent-migration:#36: the target checks of a move to another Computer,
 * one chain for the start (validateComputerMigrationStart) and the migrate
 * dialog's target picker (GET /agents/:id/migration-targets), so the picker's
 * first reason is the refusal the start answers. The order (Kirby, approved on
 * the thread): online (status and a fresh heartbeat) → Computer too old (a
 * migration transport on both; the Codex access version) → runtime detection
 * finished → runtime available → no move already running → the target's disk.
 * The source's own online check sits right after the target's, before the
 * transport (an offline source reports none), as before.
 *
 * `start`: the whole chain, stopping at the first refusal (no later check is
 * asked, as before). `picker`: the target's checks only, all of them, except
 * that an offline target is not asked what only an online one can answer
 * (its transport, its Codex capability). Reads only.
 * The target preflight (TARGET_RUNTIME_NOT_READY) and the Built-in catalog
 * check stay with their callers: they come after this chain.
 */
export async function evaluateAgentMigrationTarget(input: {
  serverId: string;
  agent: { id: string; runtime: string; runtimeConfig: RuntimeConfig };
  /** The Computer the agent is on, when it can bring the agent over; undefined when it is placed without one. */
  sourceMachine: MigrationMachineRow | undefined;
  targetMachine: MigrationMachineRow;
  orchestrator: AgentOrchestrator | undefined;
  executor: DatabaseExecutor;
  now: Date;
}, mode: "start" | "picker"): Promise<{
  failures: MigrationCheckFailure[];
  sourceTransport: MachineMigrationTransportState | null;
  targetTransport: MachineMigrationTransportState | null;
}> {
  const { serverId, agent, sourceMachine, targetMachine, orchestrator, now } = input;
  const failures: MigrationCheckFailure[] = [];
  let sourceTransport: MachineMigrationTransportState | null = null;
  let targetTransport: MachineMigrationTransportState | null = null;
  const done = () => mode === "start" && failures.length > 0;
  const result = () => ({ failures, sourceTransport, targetTransport });

  // Online first: an offline target reports no migration transport, and
  // "not online" is the true answer there.
  const targetStatus = orchestrator ? await orchestrator.getMachineStatus(targetMachine.id) : "offline";
  const targetOnline = machineOnlineFresh(targetStatus, targetMachine, now);
  if (!targetOnline) {
    failures.push({ subject: "target", status: 409, code: "TARGET_COMPUTER_OFFLINE", error: "Target computer is not online" });
    if (done()) return result();
  }
  // The source too: an offline source reports no migration transport, and
  // "needs a Raft Computer update" would be the wrong answer there.
  if (mode === "start" && sourceMachine) {
    const sourceStatus = orchestrator ? await orchestrator.getMachineStatus(sourceMachine.id) : "offline";
    if (!machineOnlineFresh(sourceStatus, sourceMachine, now)) {
      failures.push({ subject: "source", status: 409, code: "SOURCE_COMPUTER_OFFLINE", error: "Source computer is not online" });
      return result();
    }
  }

  // task #1268 (archer ruling): while the TARGET is still detecting this
  // runtime, or its last round never probed it, refuse with a retryable
  // 409 instead of committing a migration the target may not be able to
  // start. The source side keeps the existing check (the agent ran there).
  // Read first (#wg-agent-migration:#38): a target that is still detecting
  // may not have its ready reconciled yet, so it can report no migration
  // transport and no Codex capability for a few seconds. "Still checking" is
  // the true answer then, not "Computer update required": the target's own
  // too-old checks are skipped while its detection is unconfirmed.
  const targetDetection = await orchestrator?.getMachineRuntimeDetection?.(targetMachine.id) ?? null;
  const targetRuntimeUnconfirmed = targetDetection?.status === "pending"
    || (targetDetection?.status === "incomplete" && (targetDetection.unfinishedRuntimes ?? []).includes(agent.runtime));

  if (targetOnline) {
    // Placing an agent on no Computer transfers nothing: no migration transport to require.
    if (sourceMachine) {
      const [source, target] = await Promise.all([
        mode === "start" ? orchestrator?.getMachineMigrationTransport(sourceMachine.id) ?? null : null,
        orchestrator?.getMachineMigrationTransport(targetMachine.id) ?? null,
      ]);
      sourceTransport = source;
      targetTransport = target;
      // The picker asks about the target only: a source without a transport is the start's answer.
      // A target still detecting is not asked (see above); a source without one is still the answer.
      const targetMissing = !target && !targetRuntimeUnconfirmed;
      const sourceMissing = mode === "start" && !source;
      const capabilityDetail: MigrationResumableCapabilityDetail | null = sourceMissing || targetMissing
        ? { side: sourceMissing && targetMissing ? "both" : sourceMissing ? "source" : "target", reason: "capability_missing" }
        : null;
      if (capabilityDetail) {
        failures.push({
          subject: capabilityDetail.side === "source" ? "source" : "target",
          status: 422,
          code: "MIGRATION_RESUMABLE_CAPABILITY_REQUIRED",
          error: capabilityDetail.side === "both"
            ? "Neither Computer can take part in a move right now. Make sure Raft Computer is up to date on each, then try again."
            : capabilityDetail.side === "source"
              ? "The agent's current Computer can't take part in a move right now. Make sure Raft Computer is up to date, then try again."
              : "The Computer you chose can't take part in a move right now. Make sure Raft Computer is up to date, then try again.",
          details: capabilityDetail,
        });
        if (done()) return result();
      }
    }

    // Task #113: an agent with a Codex access choice moves only to a Computer
    // that runs it; an older one would start it with full access. Asked of an
    // online target only: an offline target's capability is unknown.
    const codexAccessRefusal = targetRuntimeUnconfirmed
      ? null
      : await codexAccessMoveRefusal(orchestrator, targetMachine.id, agent.runtimeConfig);
    if (codexAccessRefusal) {
      failures.push({ subject: "target", capability: "computer_too_old", status: 422, code: "COMPUTER_CAPABILITY_INSUFFICIENT", error: codexAccessRefusal.error });
      if (done()) return result();
    }
  }

  if (targetDetection && targetRuntimeUnconfirmed) {
    const detectionStatus: "pending" | "incomplete" = targetDetection.status === "pending" ? "pending" : "incomplete";
    const details: MigrationTargetRuntimeDetectionDetails = {
      side: "target",
      runtime: agent.runtime,
      detectionStatus,
      ...(detectionStatus === "incomplete" ? { reason: targetDetection.reason ?? "child_failed" } : {}),
      retryable: true,
    };
    failures.push({
      subject: "target",
      status: 409,
      code: "TARGET_RUNTIME_DETECTION_PENDING",
      error: detectionStatus === "pending"
        ? "The target computer is still detecting its runtimes; try again in a moment"
        : `The target computer's last runtime detection did not finish for ${agent.runtime}; rescan its runtimes and try again`,
      details,
    });
    if (done()) return result();
  } else {
    const askSource = mode === "start" && sourceMachine;
    const [sourceAvailability, targetAvailability] = await Promise.all([
      askSource && orchestrator?.resolveMachineRuntimeAvailability
        ? orchestrator.resolveMachineRuntimeAvailability(serverId, sourceMachine.id)
        : Promise.resolve(undefined),
      orchestrator?.resolveMachineRuntimeAvailability
        ? orchestrator.resolveMachineRuntimeAvailability(serverId, targetMachine.id)
        : Promise.resolve(undefined),
    ]);
    const capabilityFailures = computerRuntimeFailures({
      sourceRuntimes: askSource ? sourceMachine.runtimes : undefined,
      targetRuntimes: targetMachine.runtimes,
      runtime: agent.runtime,
      sourceAvailability,
      targetAvailability,
    });
    if (capabilityFailures.length > 0) {
      failures.push({
        subject: capabilityFailures.some((failure) => failure.side === "target") ? "target" : "source",
        capability: "runtime_missing",
        status: 422,
        code: "COMPUTER_CAPABILITY_INSUFFICIENT",
        error: sourceMachine
          ? "Both source and target computers must support the agent's runtime"
          : "The target computer must support the agent's runtime",
        details: { failures: capabilityFailures },
      });
      if (done()) return result();
    }
  }

  if (mode === "start" && await hasActiveAgentMigration(input.executor, agent.id)) {
    failures.push({ subject: "agent", status: 409, code: "MIGRATION_ALREADY_IN_PROGRESS", error: "Agent already has an active migration" });
    return result();
  }

  // #wg-agent-migration:#30: a target that cannot fit the workspace plus the
  // headroom is refused before anything is written. The workspace is what the
  // last successful move carried (a size failure's figure is left out: the
  // person has likely trimmed since). The source checks again with its fresh
  // estimate before it stops the agent (the lease's targetDisk).
  const targetDiskRefusal = await targetDiskStartRefusal(orchestrator, targetMachine, agent.id, input.executor);
  if (targetDiskRefusal) failures.push({ subject: "target", ...targetDiskRefusal });
  return result();
}

/** The agent of a move to another Computer and its source, before any target is named. */
export type MigrationSubject = {
  agent: typeof agents.$inferSelect;
  /** The machine the agent is bound to (also when its access was revoked). */
  boundMachine: MigrationMachineRow | undefined;
  sourceAccessRevoked: boolean;
  placeWithoutSource: boolean;
  /** The Computer the agent is on, when it can bring the agent over. */
  sourceMachine: MigrationMachineRow | undefined;
};

/** The agent and its source, as a start reads them (AGENT_NOT_FOUND, AGENT_HAS_NO_SOURCE_MACHINE). */
export async function loadMigrationSubject(
  tx: DatabaseExecutor,
  serverId: string,
  agentId: string,
): Promise<{ failure: ComputerMigrationStartFailure } | { subject: MigrationSubject }> {
  const [agent] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.serverId, serverId), isNull(agents.deletedAt)))
    .limit(1);
  if (!agent) {
    return { failure: { status: 404, code: "AGENT_NOT_FOUND", error: "Agent not found" } };
  }
  // An agent on no Computer is placed on the target instead (placeAgentWithoutSource): the
  // same target checks below, nothing on a source to check. External and cloud agents never
  // run on a Computer.
  if (!agent.machineId && (isExternalAgentRuntime(agent.runtime) || agent.executionMode !== "byoc")) {
    return { failure: { status: 409, code: "AGENT_HAS_NO_SOURCE_MACHINE", error: "Agent has no source computer" } };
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
  return { subject: { agent, boundMachine, sourceAccessRevoked, placeWithoutSource, sourceMachine } };
}

/**
 * The checks of a start to another Computer: the agent and its source, the
 * target (in the server, not the source), then the target check chain
 * (evaluateAgentMigrationTarget: online, Computer version, runtime, no active
 * migration, disk). Reads only; the start's write transaction re-checks what
 * it must under its locks. `targetComputer` is the target's id or name.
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
    const loaded = await loadMigrationSubject(tx, serverId, input.agentId);
    if ("failure" in loaded) return loaded.failure;
    const { agent, boundMachine, sourceAccessRevoked, placeWithoutSource, sourceMachine } = loaded.subject;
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

    const runtimeConfig = hydrateRuntimeConfig(openAgentRowSecrets(agent));
    const { failures, sourceTransport, targetTransport } = await evaluateAgentMigrationTarget({
      serverId,
      agent: { id: agent.id, runtime: agent.runtime, runtimeConfig },
      sourceMachine,
      targetMachine,
      orchestrator: agentOrchestrator,
      executor: tx,
      now,
    }, "start");
    if (failures.length > 0) return startFailureOf(failures[0]!);

    return {
      validated: {
        agentId: agent.id,
        targetMachineId: targetMachine.id,
        targetMachineName: targetMachine.name,
        runtimeConfig,
        agentRuntime: agentRuntimeColumns(openAgentRowSecrets(agent)),
        placeWithoutSource,
        revokedSourceMachineId: sourceAccessRevoked ? boundMachine!.id : null,
        sourceMachineId: sourceMachine?.id ?? null,
        sourceCapabilities: sourceTransport?.capabilities ?? [],
        // Reconciler step 14 (Q-H): the source waits for its agent to be quiet before it stops it.
        sourceDrainsBeforeStop: sourceTransport?.capabilities?.includes(AGENT_MIGRATION_SOURCE_DRAIN_CAPABILITY) === true,
        precopyCapable: agentMigrationPrecopyCapable(sourceTransport?.capabilities, targetTransport?.capabilities),
        bundleEncryptionCapable: {
          source: (sourceTransport?.capabilities ?? []).includes(AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY),
          target: (targetTransport?.capabilities ?? []).includes(AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY),
        },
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
  if (!migrationNeedsTargetCatalogCheck(validated.runtimeConfig)) return () => undefined;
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
  return await leaseLocalTargetCatalogAuthority(agentOrchestrator, validated);
}

/**
 * Whether the start must check the agent's model against the target's
 * Built-in catalog. A Built-in agent with no provider moves without a catalog
 * check: there is no provider to check its model against on the target. The
 * move itself needs none; the agent then answers "has no model provider" when
 * started.
 */
export function migrationNeedsTargetCatalogCheck(config: RuntimeConfig): boolean {
  if (isBuiltInRuntimeConfigMissingProvider(config)) return false;
  return isBuiltInCatalogCheckedSelection(config);
}

/** The catalog check on this replica, which holds the target's connection. Throws BuiltInModelCatalogError / MachineCatalogStaleError. */
async function leaseLocalTargetCatalogAuthority(
  agentOrchestrator: AgentOrchestrator,
  validated: Pick<ValidatedComputerMigration, "targetMachineId" | "runtimeConfig">,
): Promise<() => void> {
  const catalogValidation = await validateBuiltInPresetForWrite(
    agentOrchestrator,
    validated.targetMachineId,
    validated.runtimeConfig,
  );
  if (!catalogValidation) return () => undefined;
  return agentOrchestrator.acquireBuiltInCatalogAuthority(validated.targetMachineId, catalogValidation.authority);
}

/**
 * acquireMigrationTargetCatalogAuthority without a request, for a background
 * start: it cannot replay a request to the replica holding the target, so
 * when that is another replica the answer is `not_local` (the caller runs the
 * start there, or later). `unavailable`: no orchestrator (the route's
 * builtin_catalog_unavailable). Throws what the check throws.
 */
export async function acquireLocalMigrationTargetCatalogAuthority(
  agentOrchestrator: AgentOrchestrator | undefined,
  validated: Pick<ValidatedComputerMigration, "targetMachineId" | "runtimeConfig">,
): Promise<{ release: () => void } | { refused: "not_local" | "unavailable" }> {
  if (!migrationNeedsTargetCatalogCheck(validated.runtimeConfig)) return { release: () => undefined };
  if (!agentOrchestrator) return { refused: "unavailable" };
  if (!agentOrchestrator.hasMachineLocally(validated.targetMachineId)) return { refused: "not_local" };
  return { release: await leaseLocalTargetCatalogAuthority(agentOrchestrator, validated) };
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
  validated: Pick<ValidatedComputerMigration, "agentId" | "targetMachineId" | "sourceDrainsBeforeStop" | "precopyCapable" | "bundleEncryptionCapable">;
  initiatedByUserId: string;
  actorFence: agentMigrationService.AgentMigrationActorFence;
  agentRetry?: { retryOfMigrationId: string; triggeredByAgentId: string };
  /**
   * A batch item's start: the row records the batch and its preparer, and the
   * item (running, in a running batch of this server, for this agent, with no
   * migration yet) records the row, in the same transaction
   * (claimAgentMigrationBatchItem; AgentMigrationBatchItemNotClaimableError).
   */
  batchItem?: MigrationStartBatchItem;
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

  const precopy = validated.precopyCapable === true && await precopyOffered(input.serverId);
  const bundleEncryption = {
    sourceCapable: validated.bundleEncryptionCapable?.source === true,
    targetCapable: validated.bundleEncryptionCapable?.target === true,
    ...await bundleEncryptionOffered(input.serverId),
  };

  return await db.transaction(async (tx) => {
    try {
      const provisioning = await agentMigrationService.beginAgentMigrationProvisioning({
        agentId: validated.agentId,
        targetMachineId: validated.targetMachineId,
        sourceDrainsBeforeStop: validated.sourceDrainsBeforeStop,
        precopy,
        bundleEncryption,
        initiatedByUserId: input.initiatedByUserId,
        // Task #93 line C: re-authorize the initiator under row locks inside this write transaction.
        actorFence: input.actorFence,
        ...(input.agentRetry ? { agentRetry: input.agentRetry } : {}),
        ...(input.batchItem ? { batch: { batchId: input.batchItem.batchId, triggeredByAgentId: input.batchItem.triggeredByAgentId } } : {}),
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
      if (input.batchItem) {
        await claimAgentMigrationBatchItem(tx, {
          serverId: input.serverId,
          batchItem: input.batchItem,
          migration: provisioning.migration,
        });
      }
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

/** The batch item a start runs (#wg-agent-migration:#31): agent_migration_batch_items (batch_id, idx). */
export interface MigrationStartBatchItem {
  batchId: string;
  idx: number;
  /** The batch's preparer, recorded as the migration's triggered_by_agent_id. */
  triggeredByAgentId: string | null;
}

/** The batch item is not the one to start now (claimAgentMigrationBatchItem); the start rolled back. */
export class AgentMigrationBatchItemNotClaimableError extends Error {
  constructor(readonly batchId: string, readonly idx: number) {
    super(`Batch item ${batchId}#${idx} is not running in a running batch, or already has its migration`);
    this.name = "AgentMigrationBatchItemNotClaimableError";
  }
}

/**
 * In the start's write transaction, after the migration row: the batch item
 * records it. Only an item that is running, has no migration yet, and belongs
 * to a running batch of this server, and only for the move the confirmed
 * manifest names (Tenny 8061ad99): the migration row's agent, source and
 * target are the item's, its initiator is the batch's confirmer and its
 * triggering agent the batch's preparer. So the confirmation binds the
 * manifest at the write, not through the caller's arguments; a start for an
 * item the executor no longer runs (stopped, recovered elsewhere) or for any
 * other move writes nothing. Locks the item row after the agent and migration rows.
 */
export async function claimAgentMigrationBatchItem(
  tx: DatabaseTransaction,
  input: {
    serverId: string;
    batchItem: MigrationStartBatchItem;
    migration: Pick<agentMigrationService.AgentMigrationRow, "id" | "agentId" | "sourceMachineId" | "targetMachineId" | "initiatedByUserId" | "triggeredByAgentId">;
  },
): Promise<void> {
  const { batchItem, migration } = input;
  const claimed = migration.targetMachineId && migration.initiatedByUserId
    ? await tx.update(agentMigrationBatchItems)
      .set({ migrationId: migration.id })
      .where(and(
        eq(agentMigrationBatchItems.batchId, batchItem.batchId),
        eq(agentMigrationBatchItems.idx, batchItem.idx),
        eq(agentMigrationBatchItems.agentId, migration.agentId),
        eq(agentMigrationBatchItems.sourceMachineId, migration.sourceMachineId),
        eq(agentMigrationBatchItems.targetMachineId, migration.targetMachineId),
        eq(agentMigrationBatchItems.state, "running"),
        isNull(agentMigrationBatchItems.migrationId),
        inArray(
          agentMigrationBatchItems.batchId,
          tx.select({ id: agentMigrationBatches.id })
            .from(agentMigrationBatches)
            .where(and(
              eq(agentMigrationBatches.id, batchItem.batchId),
              eq(agentMigrationBatches.serverId, input.serverId),
              eq(agentMigrationBatches.state, "running"),
              // A stopped batch starts nothing more (its unstarted running move is skipped).
              isNull(agentMigrationBatches.stoppedByUserId),
              eq(agentMigrationBatches.confirmedByUserId, migration.initiatedByUserId),
              sql`${agentMigrationBatches.preparedByAgentId} IS NOT DISTINCT FROM ${migration.triggeredByAgentId}`,
            )),
        ),
      ))
      .returning({ idx: agentMigrationBatchItems.idx })
    : [];
  if (claimed.length === 0) throw new AgentMigrationBatchItemNotClaimableError(batchItem.batchId, batchItem.idx);
}

/** Who starts a migration to another Computer, without a request. */
export interface ComputerMigrationStartActor {
  serverId: string;
  /** The person the migration is started for (initiated_by_user_id). */
  initiatedByUserId: string;
  /** Re-checked under row locks in the start's write transaction. */
  actorFence: agentMigrationService.AgentMigrationActorFence;
  /** A batch item's start: the item and its preparer (triggered_by_agent_id). */
  batchItem?: MigrationStartBatchItem | null;
}

/**
 * The start after the checks, without a request: provisionComputerMigrationStart,
 * then the realtime update, the person's migration_started operator event
 * (actor initiatedByUserId), and both transport leases. POST
 * /api/agents/:id/migrate and startComputerMigrationForActor both end here.
 * `leaseFailure`: the row exists and was marked failed (the Computers could not
 * be reached). Throws what provisionComputerMigrationStart throws.
 */
export async function launchComputerMigration(input: ComputerMigrationStartActor & {
  validated: Pick<ValidatedComputerMigration, "agentId" | "targetMachineId" | "sourceDrainsBeforeStop" | "precopyCapable" | "bundleEncryptionCapable">;
  leaveOut?: AgentMigrationLeaveOutRecord | null;
  provisioner: MigrationTransferProvisioner;
  orchestrator: AgentOrchestrator | undefined;
  io: SocketServer | undefined;
  now: Date;
  /** After the realtime update, before the operator event (the owner route's preflight trace). */
  onProvisioned?: (provisioning: agentMigrationService.AgentMigrationProvisioningResult) => void;
  /** More operator-event details (the owner route's preflight answer). */
  operatorEventDetails?: Omit<AgentOperatorEventDetailsInput, "fromMachineId" | "toMachineId" | "migrationRef" | "batchId" | "preparedByAgentId">;
}): Promise<
  | { failure: ComputerMigrationStartFailure | ComputerMigrationPlanRequired }
  | { provisioning: agentMigrationService.AgentMigrationProvisioningResult; leaseFailure: ComputerMigrationStartFailure | null }
> {
  const started = await provisionComputerMigrationStart({
    serverId: input.serverId,
    validated: input.validated,
    initiatedByUserId: input.initiatedByUserId,
    actorFence: input.actorFence,
    ...(input.batchItem ? { batchItem: input.batchItem } : {}),
    leaveOut: input.leaveOut ?? null,
    provisioner: input.provisioner,
    now: input.now,
  });
  if ("failure" in started) return started;
  const { provisioning } = started;
  await emitAgentMigrationUpdated(input.io, provisioning.migration);
  input.onProvisioned?.(provisioning);
  // #proj-runtime:#51: the person's action on this agent, for its Activity overview; never fails the start.
  await recordAgentOperatorEvent({
    serverId: input.serverId,
    agentId: provisioning.migration.agentId,
    kind: "migration_started",
    actorUserId: input.initiatedByUserId,
    details: {
      fromMachineId: provisioning.source.machineId,
      toMachineId: provisioning.target.machineId,
      migrationRef: provisioning.migration.supportRef,
      // Contract §7 (Tenny 8061ad99): a batch item's start names its batch and the agent that prepared it.
      ...(input.batchItem ? { batchId: input.batchItem.batchId, preparedByAgentId: input.batchItem.triggeredByAgentId } : {}),
      ...input.operatorEventDetails,
    },
  });
  const leaseFailure = await sendComputerMigrationLeases({ io: input.io, orchestrator: input.orchestrator, provisioning });
  return { provisioning, leaseFailure };
}

/**
 * A whole start to another Computer without a request (#wg-agent-migration:#31,
 * the batch executor's): validateComputerMigrationStart, then the catalog check
 * on this replica, then launchComputerMigration. The person's own options of
 * the owner route are not offered: no leaveOut, no preflight answer (a caller
 * that needs one checks it in `beforeStart`), and an agent with no source to
 * bring it from is refused (AGENT_HAS_NO_SOURCE_MACHINE), never placed.
 * `beforeStart` runs after the checks, before anything is written; a failure
 * it returns is the answer.
 *
 * Answers: `failure` (nothing written, or with `migrationId` when the row
 * exists and failed on the lease send), `notLocal` (the target's catalog is
 * checked on the replica holding its connection: run it there), or the
 * started migration. Throws what provisionComputerMigrationStart throws
 * (FencedAuthorizationDeniedError, ServerMembershipRevokedError,
 * MigrationRoutePreflightError, AgentMigrationBatchItemNotClaimableError) and
 * the catalog's BuiltInModelCatalogError / MachineCatalogStaleError.
 */
export async function startComputerMigrationForActor(input: ComputerMigrationStartActor & {
  agentId: string;
  /** The target's id or name. */
  targetComputer: string;
  orchestrator: AgentOrchestrator | undefined;
  io: SocketServer | undefined;
  provisioner: MigrationTransferProvisioner;
  now: Date;
  beforeStart?: (validated: ValidatedComputerMigration) => Promise<ComputerMigrationStartFailure | null>;
}): Promise<
  | { failure: ComputerMigrationStartFailure | ComputerMigrationPlanRequired; migrationId?: string }
  | { notLocal: true }
  | { migration: agentMigrationService.AgentMigrationRow }
> {
  const validation = await validateComputerMigrationStart({
    serverId: input.serverId,
    agentId: input.agentId,
    targetComputer: input.targetComputer,
    orchestrator: input.orchestrator,
    now: input.now,
  });
  if ("failure" in validation) return validation;
  const { validated } = validation;
  if (validated.placeWithoutSource) {
    return { failure: { status: 409, code: "AGENT_HAS_NO_SOURCE_MACHINE", error: "Agent source computer is not available" } };
  }
  const refusal = await input.beforeStart?.(validated);
  if (refusal) return { failure: refusal };
  const catalog = await acquireLocalMigrationTargetCatalogAuthority(input.orchestrator, validated);
  if ("refused" in catalog) {
    if (catalog.refused === "not_local") return { notLocal: true };
    return {
      failure: {
        status: 409,
        code: "MIGRATION_START_FAILED",
        error: "The target Computer's Built-in model catalog is unavailable. Retry after the Computer reconnects.",
      },
    };
  }
  try {
    const launched = await launchComputerMigration({ ...input, validated, leaveOut: null });
    if ("failure" in launched) return launched;
    if (launched.leaseFailure) return { failure: launched.leaseFailure, migrationId: launched.provisioning.migration.id };
    return { migration: launched.provisioning.migration };
  } finally {
    catalog.release();
  }
}
