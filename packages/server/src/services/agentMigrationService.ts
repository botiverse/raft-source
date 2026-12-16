import { createHash, generateKeyPairSync, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { clearFailedTurnsByClassesForAgent } from "./agentFailedTurnService";
import { deleteAgentScreen } from "./agentScreenService";
import { watchMigrationLanding } from "./agentMigrationLanding";
import { recordTraceEvent } from "../tracing/semanticTrace";
import { AssistantCannotUseComputerError, findAccessRevokedMachineIds, lockMachineIfTakesAgents, lockMachineTakingAgents } from "./computerAgents";
import { recordIntegrationAuditEvent, serverAuditContextMetadata } from "./integrationAuditService";
import { revokeRunnerCredentialsOffMachine } from "./agentCredentialService";
import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  AGENT_MIGRATION_BUNDLE_CONTENT_TYPE,
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY,
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME,
  AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE,
  AGENT_MIGRATION_COMMIT_MARKER_PATH,
  AGENT_MIGRATION_CONTROL_SCHEMA_VERSION,
  AGENT_MIGRATION_DEFAULT_CHUNK_BYTES,
  AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES,
  AGENT_MIGRATION_MAX_CHUNKS,
  AGENT_MIGRATION_MAX_CONTROL_MANIFEST_BYTES,
  AGENT_MIGRATION_MIN_CHUNK_BYTES,
  AGENT_MIGRATION_CAPABILITY,
  AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY,
  AGENT_RECOVERY_CLEARED_FAILED_TURN_CLASSES,
  AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS,
  AGENT_MIGRATION_PRECOPY_BUDGET_MS,
  AGENT_MIGRATION_RESUMABLE_PROTOCOL,
  AGENT_MIGRATION_SOURCE_BUILD_PHASES,
  MAX_AGENT_MIGRATION_TRANSPORT_BYTES,
  agentMigrationSourceBuildProgressReportSchema,
  agentMigrationSourceDrainProgressReportSchema,
  agentMigrationPrecopyBeginSchema,
  agentMigrationPrecopyEndSchema,
  agentMigrationPrecopyTargetStagedSchema,
  agentMigrationPrecopyTargetFailedSchema,
  agentMigrationPrecopyRetransmitRequestSchema,
  AGENT_MIGRATION_PRECOPY_RETRANSMIT_MAX_ROUNDS,
  type AgentMigrationPrecopyRetransmitRound,
  agentMigrationTransferSummarySchema,
  normalizeAgentMigrationSourceDrainWaitingFor,
  agentMigrationWorkspaceSizeErrorCode,
  currentDate,
  type AgentMigrationControlManifest,
  type AgentMigrationHostedImportLimits,
  type AgentMigrationSourceBuildProgress,
  type AgentMigrationSourceDrain,
  type AgentMigrationSourceDrainRecord,
  type AgentMigrationSourceQuiesceReceipt,
  type AgentMigrationTerminalFailureCode,
  type AgentMigrationTransferProgress,
  type AgentMigrationTransferSummary,
  type AgentMigrationTransportBundleEncryption,
  type AgentMigrationUpdatedPayload,
  type AgentMigrationLeaveOutRecord,
  type AgentMigrationUserIgnoreAdditions,
  type ServerRole,
  type ServerToMachineMessage,
} from "@botiverse/raft-shared";
import {
  agentMigrationX25519SharedSecret,
  importAgentMigrationX25519PublicKey,
  parseAgentMigrationBundleEncryption,
} from "@botiverse/raft-shared/src/agentMigrationBundleReader";
import { enqueueAgentMigrationChunkCleanup } from "./agentMigrationChunkCleanupTask";
import { getDb, isDatabaseInitialized, withDbTraceAttributes, type DatabaseExecutor } from "../db/index";
import { FencedAuthorizationDeniedError, lockActorMembershipRow } from "../lib/actorMembershipFence";
import { userCanActOnAgentResource } from "../lib/actorPermissions";
import {
  agentMigrationChunkReceipts,
  agentMigrationHostedTargets,
  agentMigrationPrecopyChunkReceipts,
  agentMigrationReceiptChannels,
  agentMigrations,
  agentRuntimeProfiles,
  agents,
  channelAgents,
  channels,
  machines,
  raftbenchServiceAgents,
  users,
} from "../db/schema";
import { createAgentLifecycleEvent, type AgentLifecycleEvent } from "./agentLifecycleEvents";
import { bumpAgentConfigRevision } from "./agentConfigRevision";
import {
  enqueueAgentMigrationCanceledReceipt,
  enqueueAgentMigrationCompletedReceipt,
  enqueueAgentMigrationAbortedReceipt,
  enqueueAgentMigrationFailedReceipt,
  type AgentMigrationReceiptEnqueueHooks,
} from "./agentMigrationReceiptService";
import { getStorage, type StorageBackend } from "./storageService";
import {
  AgentMigrationRetryRefusedError,
  isAgentMigrationRetryUniqueViolation,
  lockAndCheckAgentMigrationRetry,
} from "./agentMigrationRetry";

export type AgentMigrationRow = typeof agentMigrations.$inferSelect;

/**
 * A migration whose target is a Computer. Every path that talks to the target
 * daemon (leases, chunk grants, flip, arrival, target cancel) takes this type:
 * a hosted target has no machine, and reaching one of those paths with it is a
 * bug that must fail closed rather than address a machine that doesn't exist.
 */
export type ComputerTargetMigration<T extends Pick<AgentMigrationRow, "targetKind" | "targetMachineId" | "targetMachineNameSnapshot"> = AgentMigrationRow> =
  T & { targetKind: "computer"; targetMachineId: string; targetMachineNameSnapshot: string };

export function isComputerTargetMigration<T extends Pick<AgentMigrationRow, "targetKind" | "targetMachineId" | "targetMachineNameSnapshot">>(
  row: T,
): row is ComputerTargetMigration<T> {
  return row.targetKind === "computer" && row.targetMachineId !== null && row.targetMachineNameSnapshot !== null;
}

/** The target a lease and control manifest name: the target machine, or the hosted identity. */
export function migrationTargetControlIdentity(
  row: Pick<AgentMigrationRow, "targetKind" | "targetMachineId" | "targetMachineNameSnapshot">,
): string {
  return isComputerTargetMigration(row) ? row.targetMachineId : HOSTED_MIGRATION_TARGET_CONTROL_IDENTITY;
}

export function requireComputerTarget<T extends Pick<AgentMigrationRow, "targetKind" | "targetMachineId" | "targetMachineNameSnapshot">>(
  row: T,
): ComputerTargetMigration<T> {
  if (!isComputerTargetMigration(row)) throw new Error("MIGRATION_TARGET_NOT_COMPUTER");
  return row;
}
export type AgentMigrationState = AgentMigrationRow["state"];
export type AgentMigrationTransportFailureCode = AgentMigrationTerminalFailureCode;

export const ACTIVE_AGENT_MIGRATION_STATES = [
  "provisioning",
  "prep",
  "ready",
  "in_transit",
  "arriving",
  "starting",
] as const;
export type ActiveAgentMigrationState = typeof ACTIVE_AGENT_MIGRATION_STATES[number];
const TRANSFER_ACTIVE_AGENT_MIGRATION_STATES = [
  "provisioning",
  "prep",
  "ready",
  "in_transit",
  "arriving",
  "starting",
] as const satisfies readonly ActiveAgentMigrationState[];
export const FINISHED_AGENT_MIGRATION_STATES = [
  "canceled_pre_flip",
  "canceled_post_flip",
  "completed",
  "aborted",
  "failed",
] as const satisfies readonly AgentMigrationState[];
export type AgentMigrationCancelDisposition = NonNullable<AgentMigrationRow["cancelDisposition"]>;
export type AgentMigrationCancelRole = "source" | "target";
export type AgentMigrationCancelMessage = Extract<ServerToMachineMessage, { type: "machine:migration:cancel" }>;
export interface AgentMigrationCancellationRequestResult {
  migration: AgentMigrationRow;
  disposition: AgentMigrationCancelDisposition;
  dispatch: "required" | "none";
}
export type AgentMigrationAutoStartFailureStage = "orchestrator" | "start_agent";
export type AgentMigrationAutoStartFailureCode =
  | "orchestrator_unavailable"
  | "start_not_dispatched"
  | "start_threw";
export interface AgentMigrationCancellationCleanupClaim {
  migration: AgentMigrationRow;
  dispatch: "required" | "none";
  leaseId: string | null;
  deliveries: Array<{ machineId: string; message: AgentMigrationCancelMessage }>;
}
export type AgentMigrationAutoStartRemediationCandidateVariant = "typed_failed" | "orphaned_dispatch" | "orphaned_arrival";
export interface AgentMigrationAutoStartRemediationClaim {
  migration: AgentMigrationRow;
  action: "dispatch" | "terminal";
  leaseId: string | null;
  candidateVariant: AgentMigrationAutoStartRemediationCandidateVariant;
}
export const AGENT_MIGRATION_CANCEL_MAX_DISPATCH_ATTEMPTS = 3;
export const AGENT_MIGRATION_CANCEL_ATTENTION_WINDOW_MS = 2 * 60 * 1000;
export const AGENT_MIGRATION_CANCEL_CLEANUP_LEASE_MS = 30_000;
export const AGENT_MIGRATION_AUTO_START_MAX_RETRY_ATTEMPTS = 3;
export const AGENT_MIGRATION_AUTO_START_REMEDIATION_WINDOW_MS = 2 * 60 * 1000;
// `starting` has no deadline of its own. If the `/arrived` request dies after
// writing `starting` but before it records an auto-start outcome, nothing else
// would ever pick the row up and the agent stays wake-gated. After this grace
// (well past the daemon's 30s `/arrived` reclaim) remediation adopts the row.
export const AGENT_MIGRATION_ORPHANED_ARRIVAL_GRACE_MS = 5 * 60 * 1000;
export const AGENT_MIGRATION_AUTO_START_REMEDIATION_LEASE_MS = 30_000;
export const DEFAULT_AGENT_MIGRATION_TRANSPORT_MAX_BYTES = MAX_AGENT_MIGRATION_TRANSPORT_BYTES;
/**
 * Compressed bundle cap for a hosted target. The import itself holds at most
 * the provider's limits (10 MiB today); this only stops a workspace that is
 * mostly code repositories early, before it is uploaded at all.
 */
export const DEFAULT_HOSTED_AGENT_MIGRATION_TRANSPORT_MAX_BYTES = 256 * 1024 * 1024;
/**
 * What a hosted migration's source lease and control manifest name as the
 * target. The source daemon only needs a non-empty value that differs from its
 * own machine id; it never addresses it.
 */
export const HOSTED_MIGRATION_TARGET_CONTROL_IDENTITY = "raft-hosted";
export const AGENT_MIGRATION_AUTO_START_LEASE_MS = 30_000;
// The lease (tokens and presigned URLs) must outlive the longest migration;
// the deadlines, not the lease, stop a stalled one.
const DEFAULT_AGENT_MIGRATION_TRANSPORT_LEASE_MS = 6 * 60 * 60 * 1000;
const AGENT_MIGRATION_CHUNK_URL_BATCH_LIMIT = 64;

export interface AgentMigrationDeadlines {
  prepDeadlineAt: Date;
  transferDeadlineAt: Date;
  arrivalDeadlineAt: Date;
}

/**
 * Task #93 line C: the acting human a migration write re-authorizes under row locks inside its own transaction. Only the
 * human routes pass it; the Computer route and the remediation worker have no human actor and stay unfenced.
 */
export interface AgentMigrationActorFence {
  serverId: string;
  userId: string;
  capability: "migrateAgents" | "controlAgentRuntime";
}

export interface AgentMigrationHostedTargetInput {
  provider: "antiproton";
  hostedModel: string | null;
  importLimits: AgentMigrationHostedImportLimits;
}

interface BeginAgentMigrationBaseInput {
  agentId: string;
  initiatedByUserId?: string | null;
  actorFence?: AgentMigrationActorFence;
  now?: Date;
  prepDeadlineMs?: number;
  transferDeadlineMs?: number;
  arrivalDeadlineMs?: number;
  /**
   * Reconciler step 14 (Q-H): the source Computer advertises
   * AGENT_MIGRATION_SOURCE_DRAIN_CAPABILITY. The prep window gets
   * AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS more, which the source lease offers
   * the source as `sourceDrainUntil` (sourceDrainUntil()).
   */
  sourceDrainsBeforeStop?: boolean;
  /**
   * Two-pass move (#wg-agent-migration:#32 §C): agent_migration_precopy_v0 is
   * on for the server, the target is a Computer, the source advertises
   * AGENT_MIGRATION_SOURCE_PRECOPY_CAPABILITY (and drains before stop) and the
   * target AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY. The row gets
   * `precopyDeadlineAt` = start + AGENT_MIGRATION_PRECOPY_BUDGET_MS, and the
   * prep and transfer deadlines move out by the same budget. Ignored without
   * `sourceDrainsBeforeStop` or for a hosted target.
   */
  precopy?: boolean;
  /**
   * Bundle encryption (#wg-agent-migration:#35 §4.2 step 1), as the start
   * found it: which Computers advertise AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY
   * and whether agent_migration_bundle_encryption is on for the server. The
   * row records the decision (decideAgentMigrationBundleEncryption); absent
   * counts as neither Computer advertising it. A hosted target is never
   * encrypted (§6.4).
   */
  bundleEncryption?: { sourceCapable: boolean; targetCapable: boolean; flagOn: boolean; flagUnavailable?: boolean };
  /**
   * An agent's own retry of its size-failed migration
   * (POST /internal/agent-api/migrations/retry). Under the row locks of this
   * start (after the starter's actorFence), the failed migration is checked
   * again (lockAndCheckAgentMigrationRetry: still the agent's newest, still
   * retryable, not retried), and the new row records both ids; the partial
   * unique index idx_agent_migrations_retry_of keeps it to one retry.
   */
  agentRetry?: { retryOfMigrationId: string; triggeredByAgentId: string };
  /**
   * A batch item's start (#wg-agent-migration:#31): the row records the batch
   * (`batch_id`) and the agent that prepared it (`triggered_by_agent_id`,
   * acting for `initiatedByUserId`, the person who confirmed). Never together
   * with agentRetry.
   */
  batch?: { batchId: string; triggeredByAgentId: string | null };
  /**
   * Paths the starter chose to leave out (the start route checked them with
   * readAgentMigrationLeaveOut and the source's AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY).
   * Stored on the row; every source lease carries them (sourceLeaseUserIgnoreAdditions).
   */
  leaveOut?: AgentMigrationLeaveOutRecord;
}

export type BeginAgentMigrationInput = BeginAgentMigrationBaseInput & (
  | { targetMachineId: string; hostedTarget?: undefined }
  | { targetMachineId?: undefined; hostedTarget: AgentMigrationHostedTargetInput }
);

export type BeginAgentMigrationProvisioningInput = BeginAgentMigrationInput & {
  transportProvider?: "object_store";
  transportSessionId?: string;
  transportLeaseMs?: number;
  transportMaxBytes?: number;
};

export type AgentMigrationTransportLeaseMessage = Extract<ServerToMachineMessage, { type: "machine:migration_transport:lease" }>;

export interface AgentMigrationTransportLeaseDelivery {
  machineId: string;
  role: "source" | "target";
  message: AgentMigrationTransportLeaseMessage;
}

export interface AgentMigrationProvisioningResult {
  migration: AgentMigrationRow;
  source: AgentMigrationTransportLeaseDelivery;
  target: AgentMigrationTransportLeaseDelivery;
}

/** A hosted target has no daemon, so only the source gets a lease. */
export interface HostedAgentMigrationProvisioningResult {
  migration: AgentMigrationRow;
  source: AgentMigrationTransportLeaseDelivery;
}

/** A rotated generation: the target lease is null for a hosted target. */
export interface AgentMigrationReprovisionResult {
  migration: AgentMigrationRow;
  source: AgentMigrationTransportLeaseDelivery;
  target: AgentMigrationTransportLeaseDelivery | null;
}

export interface AgentMigrationObjectStoreTransferProvision {
  provider: "object_store";
  sessionId: string;
  leaseMs: number;
  maxBytes: number;
}

export interface AgentMigrationTransferLeaseState {
  provider?: AgentMigrationTransportLeaseMessage["provider"] | null;
  role?: "source" | "target" | null;
  transferKind?: AgentMigrationTransportLeaseMessage["transferKind"] | null;
  leaseSource?: AgentMigrationTransportLeaseMessage["leaseSource"] | null;
  migrationId?: string | null;
  migrationGeneration?: string | null;
  sessionId?: string | null;
  expiresAt?: string | Date | null;
  maxBytes?: number | null;
}

export type AgentMigrationTransferLeaseReadyVerdict =
  | { ready: true }
  | {
      ready: false;
      code: "MIGRATION_TRANSPORT_NOT_PROVISIONED" | "MIGRATION_TRANSPORT_LOST";
      reason:
        | "missing"
        | "provider_mismatch"
        | "role_mismatch"
        | "transfer_kind_mismatch"
        | "lease_source_mismatch"
        | "migration_mismatch"
        | "generation_mismatch"
        | "session_mismatch"
        | "expires_at_invalid"
        | "expired"
        | "max_bytes_invalid"
        | "max_bytes_exceeds_grant";
    };

export type ZenMigratingDeliveryDecision =
  | { action: "deliver"; reason: "no-active-migration" | "target-starting" | "hosted-provider-holds" | "precopy" }
  | { action: "queue"; reason: "zen-migrating" }
  | { action: "deadline-expired"; reason: "prep-deadline" | "transfer-deadline" | "arrival-deadline" };

export interface AgentMigrationGateStatus {
  migration: AgentMigrationRow | null;
}

export interface AgentMigrationTargetImportView {
  migrationId: string;
  migrationRef: string;
  migrationGeneration: string;
  state: AgentMigrationState;
  sourceMachineId: string;
  targetMachineId: string;
  agentId: string;
  manifestPath: string | null;
  manifestSha256: string | null;
  canDriveTargetImport: true;
}

export interface AgentMigrationTargetArrivalResult {
  migration: AgentMigrationTargetImportView;
  autoStart: "dispatch" | "observe" | "none";
}

export interface AgentMigrationChunkTransferPlanEntry {
  index: number;
  sizeBytes: number;
  sha256: string;
  method: "PUT" | "GET";
  url: string;
}

export interface AgentMigrationChunkTransferPlan {
  migrationId: string;
  migrationGeneration: string;
  leaseId: string;
  controlSha256: string;
  chunks: AgentMigrationChunkTransferPlanEntry[];
  nextCursor: number | null;
  complete: boolean;
}

const DEFAULT_PREP_DEADLINE_MS = 10 * 60 * 1000;
// Between the source quiesce and the control registration the source daemon
// builds the whole bundle locally and reports nothing. Large workspaces or slow
// disks need more than one idle window for that (prod: 4/4 attempts from one
// machine aborted at prep-deadline before registering control).
const SOURCE_BUNDLE_BUILD_WINDOW_MS = 30 * 60 * 1000;
const DEFAULT_TRANSFER_DEADLINE_MS = 60 * 60 * 1000;
// Progress slides the transfer deadline to at least this far ahead.
const TRANSFER_IDLE_WINDOW_MS = 30 * 60 * 1000;
/** However steadily it progresses, no migration runs past this from creation. */
export const AGENT_MIGRATION_MAX_DURATION_MS = 6 * 60 * 60 * 1000;
// States whose deadlines progress can slide; arrival and later keep theirs.
const PROGRESS_DEADLINE_STATES = ["provisioning", "prep", "ready", "in_transit"] as const;
const DEFAULT_ARRIVAL_DEADLINE_MS = 10 * 60 * 1000;

function addMs(now: Date, ms: number): Date {
  return new Date(now.getTime() + ms);
}

function positiveDeadlineMs(ms: number): number {
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_ARRIVAL_DEADLINE_MS;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function createTransportToken(): string {
  return `slock_migration_${randomBytes(32).toString("base64url")}`;
}

function createMigrationSupportRef(): string {
  return `mig_${randomBytes(16).toString("base64url")}`;
}

function createMigrationCancelGeneration(): string {
  return `migration_cancel_${randomBytes(24).toString("base64url")}`;
}

function parseLeaseExpiry(value: string | Date | null | undefined): number | null {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function transferKindForRole(role: "source" | "target"): AgentMigrationTransportLeaseMessage["transferKind"] {
  return role === "source" ? "upload" : "download";
}

function storagePresignExpiresInSeconds(leaseMs: number): number {
  return Math.max(60, Math.ceil(leaseMs / 1000));
}

function arrivalWindowMs(row: Pick<AgentMigrationRow, "transferDeadlineAt" | "arrivalDeadlineAt">): number {
  return positiveDeadlineMs(row.arrivalDeadlineAt.getTime() - row.transferDeadlineAt.getTime());
}

function isActiveState(state: AgentMigrationState): state is ActiveAgentMigrationState {
  return (ACTIVE_AGENT_MIGRATION_STATES as readonly string[]).includes(state);
}

function isTransferActiveState(
  state: AgentMigrationState,
): state is typeof TRANSFER_ACTIVE_AGENT_MIGRATION_STATES[number] {
  return (TRANSFER_ACTIVE_AGENT_MIGRATION_STATES as readonly string[]).includes(state);
}

function isFinishedState(state: AgentMigrationState): boolean {
  return (FINISHED_AGENT_MIGRATION_STATES as readonly string[]).includes(state);
}

export function agentMigrationGeneration(row: Pick<AgentMigrationRow, "id" | "revision">): string {
  return `agent_migration:${row.id}:${row.revision}`;
}

export async function provisionAgentMigrationObjectStoreTransfer(input: {
  sessionId?: string;
  leaseMs?: number;
  maxBytes?: number;
  storage?: StorageBackend | null;
} = {}): Promise<AgentMigrationObjectStoreTransferProvision> {
  const storage = input.storage ?? getStorage();
  if (!storage?.getPresignedPutUrl || !storage.getPresignedUrl) {
    throw new Error("MIGRATION_TRANSPORT_PROVISION_FAILED");
  }
  const sessionId = input.sessionId ?? randomUUID();
  const leaseMs = input.leaseMs ?? DEFAULT_AGENT_MIGRATION_TRANSPORT_LEASE_MS;
  const maxBytes = input.maxBytes ?? DEFAULT_AGENT_MIGRATION_TRANSPORT_MAX_BYTES;
  // Chunks are presigned per transfer; this only checks the backend can presign.
  return { provider: "object_store", sessionId, leaseMs, maxBytes };
}

export function evaluateAgentMigrationTransferLeaseReady(input: {
  migration: Pick<
    AgentMigrationRow,
    "id" | "revision" | "transportSessionId" | "transportLeaseSource" | "transportMaxBytes"
  >;
  lease: AgentMigrationTransferLeaseState | null | undefined;
  role: "source" | "target";
  now?: Date;
}): AgentMigrationTransferLeaseReadyVerdict {
  const { migration, lease, role } = input;
  if (!lease) return { ready: false, code: "MIGRATION_TRANSPORT_NOT_PROVISIONED", reason: "missing" };
  if (lease.provider !== "object_store") {
    return { ready: false, code: "MIGRATION_TRANSPORT_NOT_PROVISIONED", reason: "provider_mismatch" };
  }
  if (lease.role !== role) {
    return { ready: false, code: "MIGRATION_TRANSPORT_NOT_PROVISIONED", reason: "role_mismatch" };
  }
  if (lease.transferKind !== transferKindForRole(role)) {
    return { ready: false, code: "MIGRATION_TRANSPORT_NOT_PROVISIONED", reason: "transfer_kind_mismatch" };
  }
  if (lease.leaseSource !== "server" || migration.transportLeaseSource !== "server") {
    return { ready: false, code: "MIGRATION_TRANSPORT_NOT_PROVISIONED", reason: "lease_source_mismatch" };
  }
  if (lease.migrationId !== migration.id) {
    return { ready: false, code: "MIGRATION_TRANSPORT_NOT_PROVISIONED", reason: "migration_mismatch" };
  }
  if (lease.migrationGeneration !== agentMigrationGeneration(migration)) {
    return { ready: false, code: "MIGRATION_TRANSPORT_NOT_PROVISIONED", reason: "generation_mismatch" };
  }
  if (!migration.transportSessionId || lease.sessionId !== migration.transportSessionId) {
    return { ready: false, code: "MIGRATION_TRANSPORT_NOT_PROVISIONED", reason: "session_mismatch" };
  }
  const expiresAtMs = parseLeaseExpiry(lease.expiresAt);
  if (expiresAtMs === null) {
    return { ready: false, code: "MIGRATION_TRANSPORT_NOT_PROVISIONED", reason: "expires_at_invalid" };
  }
  if ((input.now ?? currentDate()).getTime() >= expiresAtMs) {
    return { ready: false, code: "MIGRATION_TRANSPORT_LOST", reason: "expired" };
  }
  if (!Number.isFinite(lease.maxBytes ?? NaN) || (lease.maxBytes ?? 0) <= 0) {
    return { ready: false, code: "MIGRATION_TRANSPORT_NOT_PROVISIONED", reason: "max_bytes_invalid" };
  }
  if (migration.transportMaxBytes && (lease.maxBytes ?? 0) > migration.transportMaxBytes) {
    return { ready: false, code: "MIGRATION_TRANSPORT_NOT_PROVISIONED", reason: "max_bytes_exceeds_grant" };
  }
  return { ready: true };
}

export async function recordAgentMigrationSourceQuiesced(input: {
  migrationId: string;
  serverId: string;
  sourceMachineId: string;
  transportToken: string;
  receipt: AgentMigrationSourceQuiesceReceipt;
  now?: Date;
}): Promise<AgentMigrationRow> {
  const db = getDb();
  const now = input.now ?? currentDate();
  return await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .limit(1)
      .for("update");
    assertResumableMigrationActor(row, {
      serverId: input.serverId,
      machineId: input.sourceMachineId,
      role: "source",
      transportToken: input.transportToken,
      now,
    });
    if (!row.transportGeneration || !row.transportLeaseId) {
      throw new Error("MIGRATION_RESUMABLE_PROTOCOL_REQUIRED");
    }
    const receipt = input.receipt;
    if (
      receipt.schemaVersion !== "agent-migration-quiesce/v1"
      || receipt.migrationId !== row.id
      || receipt.migrationGeneration !== row.transportGeneration
      || receipt.agentId !== row.agentId
      || receipt.sourceMachineId !== row.sourceMachineId
      || receipt.sourceRuntimeState !== "stopped"
      || receipt.actor !== "migration"
      || !receipt.launchSessionIdentity
      || receipt.expectedRuntimeRevision !== String(row.transportExpectedMigrationRevision)
      || !Number.isFinite(Date.parse(receipt.stoppedAt))
    ) {
      throw new Error("MIGRATION_SOURCE_QUIESCE_RECEIPT_INVALID");
    }
    if (row.sourceQuiesceReceipt) {
      if (canonicalJson(row.sourceQuiesceReceipt) !== canonicalJson(receipt)) {
        throw new Error("MIGRATION_SOURCE_QUIESCE_RECEIPT_CONFLICT");
      }
      return row;
    }
    const [updated] = await tx.update(agentMigrations)
      .set({
        sourceQuiesceReceipt: receipt,
        sourceQuiescedAt: now,
        // The agent is stopped, so pass 1 is over for good: record its end
        // here so a reprovision (which clears sourceQuiescedAt) cannot reopen
        // the delivery window (agentMigrationPrecopyDelivers).
        ...(row.precopyDeadlineAt && !row.precopyEndedAt ? { precopyEndedAt: now } : {}),
        // The wait is over: the drain report gives way to build progress.
        ...(isSourceDrainRecord(row.sourceBuildProgress) ? { sourceBuildProgress: null } : {}),
        revision: row.revision + 1,
        updatedAt: now,
      })
      .where(and(eq(agentMigrations.id, row.id), eq(agentMigrations.revision, row.revision)))
      .returning();
    if (!updated) throw new Error("MIGRATION_CONCURRENT_UPDATE");
    return await extendDeadlinesOnProgress(tx, updated, now, SOURCE_BUNDLE_BUILD_WINDOW_MS);
  });
}

/**
 * Two-pass move, POST /resumable/precopy/begin (#wg-agent-migration:#32 §C2):
 * the source starts pass 1. Records `precopyStartedAt` once (a repeat, or a
 * pass 1 redone after a re-provision, keeps the first). Refused with
 * MIGRATION_PRECOPY_NOT_OFFERED for a single-pass migration and
 * AgentMigrationPrecopyClosedError (MIGRATION_PRECOPY_CLOSED) once pass 1 is
 * over (ended, quiesced, past its deadline or its begin timeout, or no longer
 * in provisioning/prep): the source then moves the workspace in one pass and
 * drains until the error's `sourceDrainUntil`. A begin past the begin timeout
 * on a window still open ends it first (as /precopy/end abandoned, trace
 * reason `begin_timeout`), so that drain runs from now, not from the budget's
 * end. Does not bump `revision` or slide deadlines otherwise: the pass-1
 * budget was set at start.
 */
export async function recordAgentMigrationPrecopyBegin(input: {
  migrationId: string;
  serverId: string;
  sourceMachineId: string;
  transportToken: string;
  body: unknown;
  now?: Date;
}): Promise<AgentMigrationRow> {
  const parsed = agentMigrationPrecopyBeginSchema.safeParse(input.body);
  if (!parsed.success) throw new Error("MIGRATION_PRECOPY_REPORT_INVALID");
  const now = input.now ?? currentDate();
  const result = await getDb().transaction(async (tx) => {
    const row = await lockPrecopySourceRow(tx, input, parsed.data.migrationGeneration, now);
    if (!agentMigrationPrecopyDelivers(row, now)) {
      const closed = agentMigrationPrecopyBeginTimedOut(row, now)
        ? await endAgentMigrationPrecopyWindow(tx, row, now)
        : { migration: row, changed: false };
      return { closed: true as const, ...closed };
    }
    if (row.precopyStartedAt) return { closed: false as const, migration: row };
    const [updated] = await tx.update(agentMigrations)
      .set({ precopyStartedAt: now })
      .where(eq(agentMigrations.id, row.id))
      .returning();
    return { closed: false as const, migration: updated };
  });
  if (!result.closed) return result.migration;
  if (result.changed) recordAgentMigrationPrecopyEndedTrace(result.migration, now, "abandoned", "begin_timeout");
  throw new AgentMigrationPrecopyClosedError(result.migration, result.changed);
}

/**
 * MIGRATION_PRECOPY_CLOSED from /precopy/begin, with what the route answers
 * besides the code: the drain deadline the source has now (null: stop at
 * once), and whether the begin itself ended the window (emit the update).
 */
export class AgentMigrationPrecopyClosedError extends Error {
  readonly sourceDrainUntil: Date | null;
  constructor(readonly migration: AgentMigrationRow, readonly changed: boolean) {
    super("MIGRATION_PRECOPY_CLOSED");
    this.name = "AgentMigrationPrecopyClosedError";
    this.sourceDrainUntil = sourceDrainUntil(migration);
  }
}

function agentMigrationPrecopyBeginTimedOut(row: AgentMigrationRow, now: Date): boolean {
  const beginBy = agentMigrationPrecopyBeginTimedOutAt(row);
  return Boolean(beginBy) && now.getTime() >= beginBy!.getTime()
    && !row.precopyEndedAt && !row.sourceQuiescedAt && now.getTime() < row.precopyDeadlineAt!.getTime();
}

/**
 * The remediation worker's half of the begin timeout: ends pass 1 on one row
 * whose source never called /precopy/begin within the ordinary prep window
 * (agentMigrationPrecopyBeginTimedOutAt), through the same helper as
 * /precopy/end abandoned (trace reason `begin_timeout`): messages queue, the
 * drain and the ordinary prep window run from now. The gate already stopped
 * delivering at the timeout; this makes it durable and pulls the prep
 * deadline in. Null when no row is due. Rows past the pass-1 deadline are left
 * to the deadline path as before.
 */
export async function closeAgentMigrationPrecopyBeginTimeout(input: {
  now?: Date;
} = {}): Promise<AgentMigrationRow | null> {
  const now = input.now ?? currentDate();
  // beginBy = precopyDeadlineAt − budget + prep window <= now
  const dueDeadlineBefore = new Date(now.getTime() + AGENT_MIGRATION_PRECOPY_BUDGET_MS - DEFAULT_PREP_DEADLINE_MS);
  const result = await getDb().transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(and(
        inArray(agentMigrations.state, ["provisioning", "prep"]),
        isNull(agentMigrations.precopyStartedAt),
        isNull(agentMigrations.precopyEndedAt),
        isNull(agentMigrations.sourceQuiescedAt),
        lte(agentMigrations.precopyDeadlineAt, dueDeadlineBefore),
        gt(agentMigrations.precopyDeadlineAt, now),
      ))
      .orderBy(asc(agentMigrations.precopyDeadlineAt))
      .for("update", { skipLocked: true })
      .limit(1);
    if (!row || !agentMigrationPrecopyBeginTimedOut(row, now)) return null;
    return await endAgentMigrationPrecopyWindow(tx, row, now);
  });
  if (!result?.changed) return null;
  recordAgentMigrationPrecopyEndedTrace(result.migration, now, "abandoned", "begin_timeout");
  return result.migration;
}

/**
 * Two-pass move, POST /resumable/precopy/end: pass 1 is over (the target
 * staged it, or the source gave it up), and the source drains and stops the
 * agent next. From here messages queue (agentMigrationPrecopyDelivers), the
 * drain runs at most AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS from now
 * (sourceDrainUntil, decoupled from the prep deadline, §C6), and the prep
 * deadline is pulled in to now + drain + the ordinary prep window, so the
 * agent waits no longer than in a single-pass move. The first end stands
 * (`changed: false` on a repeat, whatever its outcome); an end after the
 * quiesce or the deadline is still recorded, since the source drains either
 * way. The new `sourceDrainUntil` reaches the source in the route's response,
 * not by a lease re-send (that would mint a new source token mid-transfer);
 * `changed` only tells the caller to emit the migration update. Bumps
 * `revision`: the gate changed.
 */
export async function recordAgentMigrationPrecopyEnd(input: {
  migrationId: string;
  serverId: string;
  sourceMachineId: string;
  transportToken: string;
  body: unknown;
  now?: Date;
}): Promise<{ migration: AgentMigrationRow; changed: boolean }> {
  const parsed = agentMigrationPrecopyEndSchema.safeParse(input.body);
  if (!parsed.success) throw new Error("MIGRATION_PRECOPY_REPORT_INVALID");
  const now = input.now ?? currentDate();
  const result = await getDb().transaction(async (tx) => {
    const row = await lockPrecopySourceRow(tx, input, parsed.data.migrationGeneration, now);
    return await endAgentMigrationPrecopyWindow(tx, row, now);
  });
  if (result.changed) {
    recordAgentMigrationPrecopyEndedTrace(result.migration, now, parsed.data.outcome, parsed.data.abandonedReason);
  }
  return result;
}

/**
 * The source lease is going out without `precopy` (AgentOrchestrator
 * withPrecopyAcceptance: the source no longer advertises
 * AGENT_MIGRATION_SOURCE_PRECOPY_CAPABILITY, e.g. a downgrade or a restart
 * onto an older build since the start), so that source runs the single-pass
 * path. Ends pass 1 on the Server with the effect of /precopy/end outcome
 * `abandoned` (reason `source_single_pass`): messages queue from now, the
 * drain runs from now, and the prep deadline is pulled in to now + drain +
 * the ordinary window, exactly what a single-pass source started now would
 * get. Idempotent (every lease send passes here): a migration that offered no
 * precopy, already ended pass 1, is past provisioning/prep, or no longer has
 * this machine as its source is returned unchanged. null: no such migration.
 * The caller rebuilds the lease's `sourceDrainUntil` from the returned row.
 */
export async function closeAgentMigrationPrecopyForSinglePassSource(input: {
  migrationId: string;
  sourceMachineId: string;
  now?: Date;
}): Promise<{ migration: AgentMigrationRow; changed: boolean } | null> {
  const now = input.now ?? currentDate();
  const result = await getDb().transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .limit(1)
      .for("update");
    if (!row) return null;
    if (!row.precopyDeadlineAt || row.sourceMachineId !== input.sourceMachineId) return { migration: row, changed: false };
    return await endAgentMigrationPrecopyWindow(tx, row, now);
  });
  if (result?.changed) recordAgentMigrationPrecopyEndedTrace(result.migration, now, "abandoned", "source_single_pass");
  return result;
}

/**
 * Ends pass 1 on a locked row that offered it (/precopy/end, or a source
 * lease without `precopy`): records `precopyEndedAt`, pulls the prep deadline
 * in to now + drain + the ordinary window, bumps `revision`. The first end
 * stands; nothing changes once pass 1 ended or the move left provisioning/prep.
 */
async function endAgentMigrationPrecopyWindow(
  tx: DatabaseExecutor,
  row: AgentMigrationRow,
  now: Date,
): Promise<{ migration: AgentMigrationRow; changed: boolean }> {
  if (row.precopyEndedAt || (row.state !== "provisioning" && row.state !== "prep")) {
    return { migration: row, changed: false };
  }
  const prepCapMs = now.getTime() + AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS + DEFAULT_PREP_DEADLINE_MS;
  const [updated] = await tx.update(agentMigrations)
    .set({
      precopyEndedAt: now,
      // Already quiesced: the prep window belongs to the bundle build; leave it.
      ...(row.sourceQuiescedAt || row.prepDeadlineAt.getTime() <= prepCapMs ? {} : { prepDeadlineAt: new Date(prepCapMs) }),
      revision: row.revision + 1,
      updatedAt: now,
    })
    .where(and(eq(agentMigrations.id, row.id), eq(agentMigrations.revision, row.revision)))
    .returning();
  if (!updated) throw new Error("MIGRATION_CONCURRENT_UPDATE");
  return { migration: updated, changed: true };
}

/** After the commit, and never failing the caller (as the completed trace). */
function recordAgentMigrationPrecopyEndedTrace(
  migration: AgentMigrationRow,
  now: Date,
  outcome: "staged" | "abandoned",
  abandonedReason: string | undefined,
  targetFailureReason?: string,
): void {
  try {
    const startedAt = migration.precopyStartedAt;
    recordTraceEvent("server.agent_migration.precopy_ended", {
      migration_id: migration.id,
      outcome,
      ...(abandonedReason ? { abandoned_reason: abandonedReason } : {}),
      ...(targetFailureReason ? { target_failure_reason: targetFailureReason } : {}),
      ...(startedAt ? { pass1_ms: Math.max(0, now.getTime() - startedAt.getTime()) } : {}),
    });
  } catch (error) {
    console.warn(`[AgentMigration] precopy end trace not recorded for ${migration.id}:`, error instanceof Error ? error.message : String(error));
  }
}

async function lockPrecopySourceRow(
  tx: DatabaseExecutor,
  input: { migrationId: string; serverId: string; sourceMachineId: string; transportToken: string },
  migrationGeneration: string,
  now: Date,
): Promise<AgentMigrationRow> {
  const [row] = await tx.select().from(agentMigrations)
    .where(eq(agentMigrations.id, input.migrationId))
    .limit(1)
    .for("update");
  assertResumableMigrationActor(row, {
    serverId: input.serverId,
    machineId: input.sourceMachineId,
    role: "source",
    transportToken: input.transportToken,
    now,
  });
  if (migrationGeneration !== row.transportGeneration) throw new Error("MIGRATION_GENERATION_STALE");
  if (!row.precopyDeadlineAt) throw new Error("MIGRATION_PRECOPY_NOT_OFFERED");
  return row;
}

/**
 * Bundle-build progress from the source between quiesce and control
 * registration. Only a report that moved forward (a later phase, or more files
 * or bytes in the same phase) is stored and slides the prep deadline by one
 * idle window; a repeated or stale report is accepted but changes nothing, so a
 * daemon stuck in a loop that keeps reporting still times out. Outside that
 * window (not yet quiesced, already registered, or terminal) reports are
 * ignored. Inside it, the report's user-ignore receipt is stored once, whether
 * or not the counts moved. Does not bump `revision`.
 */
export async function recordAgentMigrationSourceBuildProgress(input: {
  migrationId: string;
  serverId: string;
  sourceMachineId: string;
  transportToken: string;
  report: unknown;
  now?: Date;
}): Promise<{ migration: AgentMigrationRow; advanced: boolean }> {
  if (isDrainingReport(input.report)) return await recordAgentMigrationSourceDrainProgress(input);
  const parsed = agentMigrationSourceBuildProgressReportSchema.safeParse(input.report);
  if (!parsed.success) throw new Error("MIGRATION_SOURCE_PROGRESS_INVALID");
  const report = parsed.data;
  const db = getDb();
  const now = input.now ?? currentDate();
  return await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .limit(1)
      .for("update");
    assertResumableMigrationActor(row, {
      serverId: input.serverId,
      machineId: input.sourceMachineId,
      role: "source",
      transportToken: input.transportToken,
      now,
    });
    if (report.migrationGeneration !== row.transportGeneration) {
      throw new Error("MIGRATION_GENERATION_STALE");
    }
    if (
      (row.state !== "provisioning" && row.state !== "prep")
      || !row.sourceQuiescedAt
      || row.transportControlRegisteredAt
    ) {
      return { migration: row, advanced: false };
    }
    let current = row;
    // The receipt rides the source's first report (`scanning`, 0 files), which
    // need not count as progress, so it is stored before that check. The first
    // one stands: a re-sent lease reports its lines as already present.
    if (report.userIgnoreAdditions && !row.userIgnoreReceipt) {
      const [stored] = await tx.update(agentMigrations)
        .set({ userIgnoreReceipt: report.userIgnoreAdditions })
        .where(eq(agentMigrations.id, row.id))
        .returning();
      current = stored;
    }
    if (!sourceBuildProgressAdvanced(current.sourceBuildProgress, report)) {
      return { migration: current, advanced: false };
    }
    const [updated] = await tx.update(agentMigrations)
      .set({
        sourceBuildProgress: {
          phase: report.phase,
          files: report.files,
          bytes: report.bytes,
          reportedAt: now.toISOString(),
        },
      })
      .where(eq(agentMigrations.id, row.id))
      .returning();
    return { migration: await extendDeadlinesOnProgress(tx, updated, now), advanced: true };
  });
}

function isDrainingReport(report: unknown): boolean {
  return typeof report === "object" && report !== null && (report as { phase?: unknown }).phase === "draining";
}

/**
 * SERVER_CAPABILITY_MIGRATION_SOURCE_DRAIN_PROGRESS_V1: the source waits for
 * its agent before quiesce. Stored in `sourceBuildProgress` as a `draining`
 * record so the owner sees what it waits for and until when. Only before
 * quiesce, and only for a migration whose lease offers a drain
 * (sourceDrainUntil()); otherwise ignored like an out-of-window build report.
 * `drainUntil` is clamped to [now, sourceDrainUntil()] (an unparseable one
 * reads as the cap); `waitingFor` is folded into the fixed set (unknown ->
 * `other`, missing -> null). Not progress: it neither slides deadlines (the
 * drain is already in the prep window) nor bumps `revision`, so `advanced`
 * is false.
 */
async function recordAgentMigrationSourceDrainProgress(input: {
  migrationId: string;
  serverId: string;
  sourceMachineId: string;
  transportToken: string;
  report: unknown;
  now?: Date;
}): Promise<{ migration: AgentMigrationRow; advanced: boolean }> {
  const parsed = agentMigrationSourceDrainProgressReportSchema.safeParse(input.report);
  if (!parsed.success) throw new Error("MIGRATION_SOURCE_PROGRESS_INVALID");
  const report = parsed.data;
  const db = getDb();
  const now = input.now ?? currentDate();
  return await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .limit(1)
      .for("update");
    assertResumableMigrationActor(row, {
      serverId: input.serverId,
      machineId: input.sourceMachineId,
      role: "source",
      transportToken: input.transportToken,
      now,
    });
    if (report.migrationGeneration !== row.transportGeneration) {
      throw new Error("MIGRATION_GENERATION_STALE");
    }
    const cap = sourceDrainUntil(row);
    if (
      (row.state !== "provisioning" && row.state !== "prep")
      || row.sourceQuiescedAt
      || row.transportControlRegisteredAt
      || !cap
      || (row.sourceBuildProgress && !isSourceDrainRecord(row.sourceBuildProgress))
    ) {
      return { migration: row, advanced: false };
    }
    const reportedMs = Date.parse(report.drainUntil);
    const untilMs = Math.min(
      Math.max(Number.isFinite(reportedMs) ? reportedMs : cap.getTime(), now.getTime()),
      cap.getTime(),
    );
    const record: AgentMigrationSourceDrainRecord = {
      phase: "draining",
      drainUntil: new Date(untilMs).toISOString(),
      waitingFor: normalizeAgentMigrationSourceDrainWaitingFor(report.waitingFor),
      reportedAt: now.toISOString(),
    };
    const [updated] = await tx.update(agentMigrations)
      .set({ sourceBuildProgress: record })
      .where(eq(agentMigrations.id, row.id))
      .returning();
    return { migration: updated, advanced: false };
  });
}

function isSourceDrainRecord(
  progress: AgentMigrationRow["sourceBuildProgress"],
): progress is AgentMigrationSourceDrainRecord {
  return progress?.phase === "draining";
}

/** The stored bundle-build progress, or null while the column holds a drain report. */
export function sourceBuildProgressOf(migration: Pick<AgentMigrationRow, "sourceBuildProgress">): AgentMigrationSourceBuildProgress | null {
  const progress = migration.sourceBuildProgress;
  return progress && !isSourceDrainRecord(progress) ? progress : null;
}

/** What the source waits for before it stops the agent, until when; null once quiesced or with no drain report. */
export function sourceDrainOf(migration: Pick<AgentMigrationRow, "sourceBuildProgress" | "sourceQuiescedAt">): AgentMigrationSourceDrain | null {
  const progress = migration.sourceBuildProgress;
  if (migration.sourceQuiescedAt || !isSourceDrainRecord(progress)) return null;
  return { until: progress.drainUntil, waitingFor: progress.waitingFor, reportedAt: progress.reportedAt };
}

function sourceBuildProgressAdvanced(
  previous: AgentMigrationRow["sourceBuildProgress"],
  report: { phase: (typeof AGENT_MIGRATION_SOURCE_BUILD_PHASES)[number]; files: number; bytes: number },
): boolean {
  // A drain report is not build progress: the first build report replaces it.
  if (!previous || isSourceDrainRecord(previous)) return true;
  const previousPhase = AGENT_MIGRATION_SOURCE_BUILD_PHASES.indexOf(previous.phase);
  const reportPhase = AGENT_MIGRATION_SOURCE_BUILD_PHASES.indexOf(report.phase);
  if (reportPhase !== previousPhase) return reportPhase > previousPhase;
  return report.files > previous.files || report.bytes > previous.bytes;
}

export async function registerAgentMigrationControlManifest(input: {
  migrationId: string;
  serverId: string;
  sourceMachineId: string;
  transportToken: string;
  control: AgentMigrationControlManifest;
  now?: Date;
}): Promise<{ migration: AgentMigrationRow; controlSha256: string; missingChunkIndexes: number[] }> {
  const db = getDb();
  const now = input.now ?? currentDate();
  const { registeredNow, ...result } = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .limit(1)
      .for("update");
    assertResumableMigrationActor(row, {
      serverId: input.serverId,
      machineId: input.sourceMachineId,
      role: "source",
      transportToken: input.transportToken,
      now,
    });
    if (!row.sourceQuiesceReceipt || !row.sourceQuiescedAt) {
      throw new Error("MIGRATION_SOURCE_NOT_QUIESCED");
    }
    const validation = validateControlManifestForMigration(input.control, row);
    if (row.transportControlSha256 && row.transportControlSha256 !== validation.sha256) {
      throw new Error("MIGRATION_CONTROL_MANIFEST_CONFLICT");
    }
    let migration = row;
    if (!row.transportControlSha256) {
      const [updated] = await tx.update(agentMigrations)
        .set({
          transportControlManifest: input.control,
          transportControlSha256: validation.sha256,
          transportControlRegisteredAt: now,
          revision: row.revision + 1,
          updatedAt: now,
        })
        .where(and(eq(agentMigrations.id, row.id), eq(agentMigrations.revision, row.revision)))
        .returning();
      if (!updated) throw new Error("MIGRATION_CONCURRENT_UPDATE");
      migration = updated;
      await tx.insert(agentMigrationChunkReceipts)
        .values(input.control.bundle.chunks.map((chunk) => ({
          migrationId: row.id,
          transportGeneration: input.control.identity.migrationGeneration,
          leaseId: input.control.identity.leaseId,
          chunkIndex: chunk.index,
          sizeBytes: chunk.sizeBytes,
          sha256: chunk.sha256,
          createdAt: now,
          updatedAt: now,
        })))
        .onConflictDoNothing();
      // Bundling the whole workspace is the slowest source step; count it as progress.
      await extendDeadlinesOnProgress(tx, updated, now);
    }
    const receipts = await tx.select().from(agentMigrationChunkReceipts)
      .where(and(
        eq(agentMigrationChunkReceipts.migrationId, row.id),
        eq(agentMigrationChunkReceipts.transportGeneration, input.control.identity.migrationGeneration),
      ))
      .orderBy(asc(agentMigrationChunkReceipts.chunkIndex));
    assertChunkRowsMatchControl(receipts, input.control);
    return {
      migration,
      controlSha256: validation.sha256,
      missingChunkIndexes: receipts.filter((receipt) => !receipt.sourceReceiptAt).map((receipt) => receipt.chunkIndex),
      registeredNow: !row.transportControlSha256,
    };
  });
  if (registeredNow) recordAgentMigrationBundleEncryptionTrace(result.migration, "final");
  return result;
}

export async function getAgentMigrationResumableControl(input: {
  migrationId: string;
  serverId: string;
  machineId: string;
  role: "source" | "target";
  transportToken: string;
  now?: Date;
}): Promise<{ control: AgentMigrationControlManifest; controlSha256: string; uploadComplete: boolean }> {
  const db = getDb();
  const now = input.now ?? currentDate();
  const [row] = await db.select().from(agentMigrations)
    .where(eq(agentMigrations.id, input.migrationId))
    .limit(1);
  assertResumableMigrationActor(row, { ...input, now });
  if (!row.transportControlManifest || !row.transportControlSha256) {
    throw new Error("MIGRATION_CONTROL_MANIFEST_MISSING");
  }
  validateControlManifestForMigration(row.transportControlManifest, row);
  return {
    control: row.transportControlManifest,
    controlSha256: row.transportControlSha256,
    uploadComplete: Boolean(row.transportUploadCompletedAt),
  };
}

export async function planAgentMigrationChunkTransfers(input: {
  migrationId: string;
  serverId: string;
  machineId: string;
  role: "source" | "target";
  transportToken: string;
  cursor?: number;
  storage?: StorageBackend | null;
  now?: Date;
}): Promise<AgentMigrationChunkTransferPlan> {
  const db = getDb();
  const now = input.now ?? currentDate();
  const [row] = await db.select().from(agentMigrations)
    .where(eq(agentMigrations.id, input.migrationId))
    .limit(1);
  assertResumableMigrationActor(row, { ...input, now });
  if (
    !row.transportControlManifest
    || !row.transportControlSha256
    || !row.transportGeneration
    || !row.transportLeaseId
    || !row.transportSessionId
    || !row.transportExpiresAt
  ) {
    throw new Error("MIGRATION_CONTROL_MANIFEST_MISSING");
  }
  if (input.role === "target" && !row.transportUploadCompletedAt) {
    throw new Error("MIGRATION_NOT_READY");
  }
  if (now.getTime() >= row.transportExpiresAt.getTime()) {
    throw new Error("MIGRATION_LEASE_EXPIRED");
  }
  const storage = input.storage ?? getStorage();
  if (!storage?.getPresignedPutUrl || !storage.getPresignedUrl) {
    throw new Error("MIGRATION_TRANSPORT_PROVISION_FAILED");
  }
  const receipts = await db.select().from(agentMigrationChunkReceipts)
    .where(and(
      eq(agentMigrationChunkReceipts.migrationId, row.id),
      eq(agentMigrationChunkReceipts.transportGeneration, row.transportGeneration),
    ))
    .orderBy(asc(agentMigrationChunkReceipts.chunkIndex));
  assertChunkRowsMatchControl(receipts, row.transportControlManifest);
  const cursor = Number.isSafeInteger(input.cursor) && (input.cursor ?? 0) >= 0 ? input.cursor ?? 0 : 0;
  const candidates = receipts.filter((receipt) =>
    receipt.chunkIndex >= cursor
    && (input.role === "source"
      ? receipt.sourceReceiptAt === null
      : receipt.sourceReceiptAt !== null && receipt.targetReceiptAt === null));
  const batch = candidates.slice(0, AGENT_MIGRATION_CHUNK_URL_BATCH_LIMIT);
  const expiresIn = storagePresignExpiresInSeconds(
    Math.max(1_000, row.transportExpiresAt.getTime() - now.getTime()),
  );
  const chunks = await Promise.all(batch.map(async (receipt) => ({
    index: receipt.chunkIndex,
    sizeBytes: receipt.sizeBytes,
    sha256: receipt.sha256,
    method: input.role === "source" ? "PUT" as const : "GET" as const,
    url: input.role === "source"
      ? await storage.getPresignedPutUrl!(
          resumableChunkStorageKey(row.transportSessionId!, row.transportGeneration!, receipt.chunkIndex),
          { expiresIn, contentType: "application/octet-stream" },
        )
      : await storage.getPresignedUrl!(
          resumableChunkStorageKey(row.transportSessionId!, row.transportGeneration!, receipt.chunkIndex),
          { expiresIn, responseContentType: "application/octet-stream" },
        ),
  })));
  const nextCandidate = candidates[batch.length];
  return {
    migrationId: row.id,
    migrationGeneration: row.transportGeneration,
    leaseId: row.transportLeaseId,
    controlSha256: row.transportControlSha256,
    chunks,
    nextCursor: nextCandidate?.chunkIndex ?? null,
    complete: candidates.length === 0,
  };
}

/**
 * Streamed bundles: the source uploads each chunk as soon as it is packed,
 * before the control manifest (which needs the whole bundle) exists. This
 * records the chunk's size and digest as its receipt row and returns an upload
 * URL; the source then reports the receipt and registers the control as usual,
 * which must match these rows exactly. A chunk already recorded with the same
 * digest is reused; a different digest for the same index is refused.
 */
export async function prepareAgentMigrationStreamedChunk(input: {
  migrationId: string;
  serverId: string;
  sourceMachineId: string;
  transportToken: string;
  migrationGeneration: string;
  leaseId: string;
  chunkIndex: number;
  sizeBytes: number;
  sha256: string;
  now?: Date;
  storage?: StorageBackend | null;
}): Promise<{ uploaded: boolean; url: string | null }> {
  if (
    !Number.isSafeInteger(input.chunkIndex)
    || input.chunkIndex < 0
    || input.chunkIndex >= AGENT_MIGRATION_MAX_CHUNKS
    || !Number.isSafeInteger(input.sizeBytes)
    || input.sizeBytes <= 0
    // Streaming sources cut fixed default-size chunks; the chunk-count cap bounds the total.
    || input.sizeBytes > AGENT_MIGRATION_DEFAULT_CHUNK_BYTES
    || !/^[0-9a-f]{64}$/.test(input.sha256)
  ) {
    throw new Error("MIGRATION_STREAMED_CHUNK_INVALID");
  }
  const storage = input.storage ?? getStorage();
  if (!storage?.getPresignedPutUrl) {
    throw new Error("MIGRATION_TRANSPORT_PROVISION_FAILED");
  }
  const db = getDb();
  const now = input.now ?? currentDate();
  const { row, receipt } = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .limit(1)
      .for("update");
    assertResumableMigrationActor(row, {
      serverId: input.serverId,
      machineId: input.sourceMachineId,
      role: "source",
      transportToken: input.transportToken,
      now,
    });
    if (
      input.migrationGeneration !== row.transportGeneration
      || input.leaseId !== row.transportLeaseId
    ) {
      throw new Error("MIGRATION_GENERATION_STALE");
    }
    if (!row.transportSessionId) throw new Error("MIGRATION_RESUMABLE_PROTOCOL_REQUIRED");
    if (!row.sourceQuiesceReceipt || !row.sourceQuiescedAt) {
      throw new Error("MIGRATION_SOURCE_NOT_QUIESCED");
    }
    // Once the control is registered its chunk set is fixed.
    if (!row.transportControlSha256) {
      await tx.insert(agentMigrationChunkReceipts)
        .values({
          migrationId: row.id,
          transportGeneration: input.migrationGeneration,
          leaseId: input.leaseId,
          chunkIndex: input.chunkIndex,
          sizeBytes: input.sizeBytes,
          sha256: input.sha256,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing();
    }
    const [receipt] = await tx.select().from(agentMigrationChunkReceipts)
      .where(and(
        eq(agentMigrationChunkReceipts.migrationId, row.id),
        eq(agentMigrationChunkReceipts.transportGeneration, input.migrationGeneration),
        eq(agentMigrationChunkReceipts.chunkIndex, input.chunkIndex),
      ))
      .limit(1);
    if (
      !receipt
      || receipt.leaseId !== input.leaseId
      || receipt.sizeBytes !== input.sizeBytes
      || receipt.sha256 !== input.sha256
    ) {
      throw new Error("MIGRATION_CHUNK_RECEIPT_MISMATCH");
    }
    return { row, receipt };
  });
  if (receipt.sourceReceiptAt) return { uploaded: true, url: null };
  const expiresIn = storagePresignExpiresInSeconds(
    Math.max(1_000, row.transportExpiresAt!.getTime() - now.getTime()),
  );
  return {
    uploaded: false,
    url: await storage.getPresignedPutUrl(
      resumableChunkStorageKey(row.transportSessionId!, row.transportGeneration!, input.chunkIndex),
      { expiresIn, contentType: "application/octet-stream" },
    ),
  };
}

/**
 * The prep window used to be a fixed 10 minutes from creation, covering stop,
 * bundle, and the whole chunked upload; large workspaces or slow links hit it
 * while still making progress (prod: most September failures). Each unit of
 * source progress (control registered, a new chunk receipt) now slides the
 * window forward by the default prep idle time, never past the transfer
 * deadline. The source quiesce slides it by the longer bundle-build window.
 *
 * The transfer deadline (a fixed hour from creation) slides the same way on
 * source or target progress, by one transfer idle window, with the arrival
 * deadline keeping its distance; neither goes past
 * AGENT_MIGRATION_MAX_DURATION_MS after creation, so a migration that keeps
 * creeping forward still cannot keep the agent stopped for a day. A stalled
 * migration still aborts after one idle window. Does not bump `revision`: it
 * changes no state and must not race the step writers.
 */
async function extendDeadlinesOnProgress(
  tx: DatabaseExecutor,
  row: AgentMigrationRow,
  now: Date,
  prepWindowMs: number = DEFAULT_PREP_DEADLINE_MS,
): Promise<AgentMigrationRow> {
  if (!(PROGRESS_DEADLINE_STATES as readonly string[]).includes(row.state)) return row;
  // Provisioning starts in the same write that creates the migration.
  const startedAt = row.transportProvisioningStartedAt ?? row.createdAt;
  const hardCapMs = startedAt.getTime() + AGENT_MIGRATION_MAX_DURATION_MS;
  const transferMs = Math.max(
    row.transferDeadlineAt.getTime(),
    Math.min(now.getTime() + TRANSFER_IDLE_WINDOW_MS, hardCapMs),
  );
  const prepMs = row.state === "provisioning" || row.state === "prep"
    ? Math.max(row.prepDeadlineAt.getTime(), Math.min(now.getTime() + prepWindowMs, transferMs))
    : row.prepDeadlineAt.getTime();
  if (transferMs === row.transferDeadlineAt.getTime() && prepMs === row.prepDeadlineAt.getTime()) return row;
  // GREATEST: a concurrent writer holding older values can only move a deadline later.
  const later = (column: AnyPgColumn, ms: number) =>
    sql`GREATEST(${column}, ${new Date(ms).toISOString()}::timestamptz)`;
  const [extended] = await tx.update(agentMigrations)
    .set({
      prepDeadlineAt: later(agentMigrations.prepDeadlineAt, prepMs),
      transferDeadlineAt: later(agentMigrations.transferDeadlineAt, transferMs),
      arrivalDeadlineAt: later(agentMigrations.arrivalDeadlineAt, transferMs + arrivalWindowMs(row)),
    })
    .where(and(eq(agentMigrations.id, row.id), eq(agentMigrations.state, row.state)))
    .returning();
  return extended ?? row;
}

export async function recordAgentMigrationChunkReceipt(input: {
  migrationId: string;
  serverId: string;
  machineId: string;
  role: "source" | "target";
  transportToken: string;
  migrationGeneration: string;
  leaseId: string;
  chunkIndex: number;
  sizeBytes: number;
  sha256: string;
  etag?: string | null;
  now?: Date;
}): Promise<{ outcome: "recorded" | "reused" }> {
  const db = getDb();
  const now = input.now ?? currentDate();
  return await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .limit(1)
      .for("update");
    assertResumableMigrationActor(row, { ...input, now });
    if (
      input.migrationGeneration !== row.transportGeneration
      || input.leaseId !== row.transportLeaseId
    ) {
      throw new Error("MIGRATION_GENERATION_STALE");
    }
    const [receipt] = await tx.select().from(agentMigrationChunkReceipts)
      .where(and(
        eq(agentMigrationChunkReceipts.migrationId, row.id),
        eq(agentMigrationChunkReceipts.transportGeneration, input.migrationGeneration),
        eq(agentMigrationChunkReceipts.chunkIndex, input.chunkIndex),
      ))
      .limit(1)
      .for("update");
    if (
      !receipt
      || receipt.leaseId !== input.leaseId
      || receipt.sizeBytes !== input.sizeBytes
      || receipt.sha256 !== input.sha256
    ) {
      throw new Error("MIGRATION_CHUNK_RECEIPT_MISMATCH");
    }
    const alreadyRecorded = input.role === "source"
      ? receipt.sourceReceiptAt !== null
      : receipt.targetReceiptAt !== null;
    if (alreadyRecorded) return { outcome: "reused" };
    await tx.update(agentMigrationChunkReceipts)
      .set(input.role === "source"
        ? { sourceEtag: input.etag ?? null, sourceReceiptAt: now, updatedAt: now }
        : { targetReceiptAt: now, updatedAt: now })
      .where(and(
        eq(agentMigrationChunkReceipts.migrationId, row.id),
        eq(agentMigrationChunkReceipts.transportGeneration, input.migrationGeneration),
        eq(agentMigrationChunkReceipts.chunkIndex, input.chunkIndex),
      ));
    await extendDeadlinesOnProgress(tx, row, now);
    return { outcome: "recorded" };
  });
}

export async function completeAgentMigrationResumableUpload(input: {
  migrationId: string;
  serverId: string;
  sourceMachineId: string;
  transportToken: string;
  migrationGeneration: string;
  leaseId: string;
  controlSha256: string;
  now?: Date;
}): Promise<AgentMigrationRow> {
  const db = getDb();
  const now = input.now ?? currentDate();
  return await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .limit(1)
      .for("update");
    assertResumableMigrationActor(row, {
      serverId: input.serverId,
      machineId: input.sourceMachineId,
      role: "source",
      transportToken: input.transportToken,
      now,
    });
    if (
      row.transportGeneration !== input.migrationGeneration
      || row.transportLeaseId !== input.leaseId
      || row.transportControlSha256 !== input.controlSha256
      || !row.transportControlManifest
    ) {
      throw new Error("MIGRATION_GENERATION_STALE");
    }
    const validation = validateControlManifestForMigration(row.transportControlManifest, row);
    if (validation.sha256 !== row.transportControlSha256) {
      throw new Error("MIGRATION_CONTROL_MANIFEST_INVALID");
    }
    if (row.transferSummary && !isDeepStrictEqual(row.transferSummary, validation.transferSummary)) {
      throw new Error("MIGRATION_TRANSFER_SUMMARY_CONFLICT");
    }
    const receipts = await tx.select().from(agentMigrationChunkReceipts)
      .where(and(
        eq(agentMigrationChunkReceipts.migrationId, row.id),
        eq(agentMigrationChunkReceipts.transportGeneration, input.migrationGeneration),
      ))
      .orderBy(asc(agentMigrationChunkReceipts.chunkIndex));
    assertChunkRowsMatchControl(receipts, row.transportControlManifest);
    if (receipts.some((receipt) => !receipt.sourceReceiptAt)) {
      throw new Error("MIGRATION_CHUNKS_MISSING");
    }
    if (row.transportUploadCompletedAt && row.state === "ready") return row;
    if (row.state !== "provisioning" && row.state !== "prep") {
      throw new Error("MIGRATION_NOT_IN_PREP");
    }
    const [updated] = await tx.update(agentMigrations)
      .set({
        state: "ready",
        manifestPath: `object-store:${row.transportSessionId}/control.json`,
        manifestSha256: input.controlSha256,
        transferSummary: validation.transferSummary,
        transportProvisionedAt: row.transportProvisionedAt ?? now,
        transportUploadCompletedAt: now,
        transportErrorCode: null,
        transportErrorMessage: null,
        readyAt: now,
        revision: row.revision + 1,
        updatedAt: now,
      })
      .where(and(eq(agentMigrations.id, row.id), eq(agentMigrations.revision, row.revision)))
      .returning();
    if (!updated) throw new Error("MIGRATION_CONCURRENT_UPDATE");
    return updated;
  });
}

function assertResumableMigrationActor(
  row: AgentMigrationRow | undefined,
  input: {
    serverId: string;
    machineId: string;
    role: "source" | "target";
    transportToken: string;
    now: Date;
  },
): asserts row is AgentMigrationRow {
  if (
    !row
    || row.serverId !== input.serverId
    || (input.role === "source" ? row.sourceMachineId : row.targetMachineId) !== input.machineId
  ) {
    throw new Error("MIGRATION_NOT_FOUND");
  }
  if (!isTransferActiveState(row.state)) {
    // A finished migration answers 410 so a Computer stops polling or
    // retrying; older Computers retry 409 until their lease expires (hours).
    throw new Error(isFinishedState(row.state) ? "MIGRATION_TRANSFER_ENDED" : "MIGRATION_NOT_ACTIVE");
  }
  if (
    row.transportProtocol !== AGENT_MIGRATION_RESUMABLE_PROTOCOL
    || !row.transportGeneration
    || !row.transportLeaseId
    || row.transportExpectedMigrationRevision === null
  ) {
    throw new Error("MIGRATION_RESUMABLE_PROTOCOL_REQUIRED");
  }
  const expectedHash = input.role === "source"
    ? row.sourceTransportTokenHash
    : row.targetTransportTokenHash;
  if (!expectedHash || !safeHashEquals(expectedHash, sha256(input.transportToken))) {
    throw new Error("MIGRATION_TRANSPORT_TOKEN_INVALID");
  }
  if (!row.transportExpiresAt || input.now.getTime() >= row.transportExpiresAt.getTime()) {
    throw new Error("MIGRATION_LEASE_EXPIRED");
  }
}

/**
 * `capability.required` is exactly `expected`, in order: migration/v3; then
 * AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY for an encrypted generation
 * (§3.6: an older target refuses the control instead of gunzipping
 * ciphertext); then, for a pass-2 delta (`precopy`),
 * AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY, so a target downgraded after it
 * staged pass 1 refuses the control in its own validator before extracting
 * (Tenny, #17756). Any other control lists neither. The same order as the
 * daemon's agentMigrationControlRequiredCapabilities.
 */
function controlRequiresExactly(control: AgentMigrationControlManifest, expected: readonly string[]): boolean {
  const required = control.capability.required as readonly unknown[];
  return required.length === expected.length && expected.every((capability, index) => required[index] === capability);
}

/**
 * An encrypted generation's control (§3.6, §4.2 step 4): a well-formed
 * `encryption` block (lengths exactly 32 bytes for `runSalt` and both public
 * keys, as the daemon checks it), sealed chunks of exactly 8 MiB, and wrapped
 * to the public key this generation's target posted. The last one the Server
 * can check without any secret: a source that wrapped the data key to another
 * key (a bug, or a key from another generation) is refused here instead of
 * failing at the target after the download.
 */
function assertControlSealedToTargetKey(control: AgentMigrationControlManifest, row: AgentMigrationRow): void {
  let block: ReturnType<typeof parseAgentMigrationBundleEncryption>;
  try {
    block = parseAgentMigrationBundleEncryption(control.encryption);
  } catch {
    throw new Error("MIGRATION_CONTROL_MANIFEST_INVALID");
  }
  if (control.bundle.chunkSizeBytes !== AGENT_MIGRATION_DEFAULT_CHUNK_BYTES) {
    throw new Error("MIGRATION_CONTROL_MANIFEST_INVALID");
  }
  const targetKey = agentMigrationTargetPublicKey(row);
  if (!targetKey || block.recipientPublicKey !== targetKey) {
    throw new Error("MIGRATION_BUNDLE_RECIPIENT_MISMATCH");
  }
}

/**
 * `pass`: "final" for the control the target imports (today's single pass, or
 * pass 2 of a two-pass move), "precopy" for pass 1's, "retransmit" for one of
 * pass 2's retransmit rounds. Only a final control
 * may carry `precopy` (the pass-1 control it builds on), and only on a
 * migration that offered precopy and whose target staged exactly that
 * pass-1 control.
 */
function validateControlManifestForMigration(
  control: AgentMigrationControlManifest,
  row: AgentMigrationRow,
  pass: "final" | "precopy" | "retransmit" = "final",
): { sha256: string; bytes: number; transferSummary: AgentMigrationTransferSummary } {
  // Bundle encryption (#wg-agent-migration:#35 §8.3), on every pass (pass 1,
  // pass 2 and each retransmit round put workspace bytes in object storage):
  // an encrypted generation takes only a sealed control to this generation's
  // target key; a plaintext one takes none.
  const encrypted = agentMigrationBundleEncrypted(row);
  if (encrypted && control && typeof control === "object" && control.encryption === undefined) {
    throw new Error("MIGRATION_BUNDLE_ENCRYPTION_REQUIRED");
  }
  if (!encrypted && control && typeof control === "object" && control.encryption !== undefined) {
    throw new Error("MIGRATION_CONTROL_MANIFEST_INVALID");
  }
  if (
    !control
    || typeof control !== "object"
    || control.schemaVersion !== AGENT_MIGRATION_CONTROL_SCHEMA_VERSION
    || control.protocol !== AGENT_MIGRATION_RESUMABLE_PROTOCOL
    || !control.identity
    || !control.capability
    || !Array.isArray(control.capability.required)
    || !control.bundle
    || !Array.isArray(control.bundle.chunks)
    || !control.archive
    || !Array.isArray(control.archive.allowedEntryTypes)
    || !control.commit
    || control.identity.migrationId !== row.id
    || control.identity.migrationGeneration !== row.transportGeneration
    || control.identity.leaseId !== row.transportLeaseId
    || control.identity.agentId !== row.agentId
    || control.identity.sourceMachineId !== row.sourceMachineId
    || control.identity.targetMachineId !== migrationTargetControlIdentity(row)
    || control.bundle.contentType !== (encrypted ? AGENT_MIGRATION_ENCRYPTED_BUNDLE_CONTENT_TYPE : AGENT_MIGRATION_BUNDLE_CONTENT_TYPE)
    || !Number.isSafeInteger(control.bundle.totalBytes)
    || control.bundle.totalBytes <= 0
    || control.bundle.totalBytes > (row.transportMaxBytes ?? 0)
    || !/^[0-9a-f]{64}$/.test(control.bundle.sha256)
    || !Number.isSafeInteger(control.bundle.chunkSizeBytes)
    || control.bundle.chunkSizeBytes < AGENT_MIGRATION_MIN_CHUNK_BYTES
    || control.bundle.chunks.length === 0
    || control.bundle.chunks.length > AGENT_MIGRATION_MAX_CHUNKS
    || !Array.isArray(control.capability?.required)
    || !controlRequiresExactly(control, [
      AGENT_MIGRATION_CAPABILITY,
      ...(encrypted ? [AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY] : []),
      ...(control.precopy !== undefined ? [AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY] : []),
    ])
    || control.archive.format !== "tar+gzip"
    || control.archive.allowedEntryTypes.length !== 2
    || control.archive.allowedEntryTypes[0] !== "file"
    || control.archive.allowedEntryTypes[1] !== "symlink"
    || !Number.isSafeInteger(control.archive.entryCount)
    || control.archive.entryCount < 0
    || control.archive.entryCount > AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES
    || !Number.isSafeInteger(control.archive.expandedBytes)
    || control.archive.expandedBytes < 0
    || !Number.isSafeInteger(control.archive.maxEntryBytes)
    || control.archive.maxEntryBytes < 0
    || control.archive.maxEntryBytes > control.archive.expandedBytes
    || control.commit.mode !== "atomic-rename"
    || control.commit.markerPath !== AGENT_MIGRATION_COMMIT_MARKER_PATH
    || control.commit.requireWholeBundleDigest !== true
    || control.commit.requireAllChunkDigests !== true
    || control.commit.existingWorkspace !== "idle-or-same-commit"
  ) {
    throw new Error("MIGRATION_CONTROL_MANIFEST_INVALID");
  }
  let offsetBytes = 0;
  for (let index = 0; index < control.bundle.chunks.length; index += 1) {
    const chunk = control.bundle.chunks[index];
    if (
      chunk.index !== index
      || chunk.offsetBytes !== offsetBytes
      || !Number.isSafeInteger(chunk.sizeBytes)
      || chunk.sizeBytes <= 0
      || chunk.sizeBytes > control.bundle.chunkSizeBytes
      || !/^[0-9a-f]{64}$/.test(chunk.sha256)
    ) {
      throw new Error("MIGRATION_CONTROL_MANIFEST_INVALID");
    }
    offsetBytes += chunk.sizeBytes;
  }
  if (offsetBytes !== control.bundle.totalBytes) {
    throw new Error("MIGRATION_CONTROL_MANIFEST_INVALID");
  }
  if (encrypted) assertControlSealedToTargetKey(control, row);
  if (control.precopy !== undefined) {
    if (pass !== "final" || !isPrecopyControlRef(control.precopy)) throw new Error("MIGRATION_CONTROL_MANIFEST_INVALID");
    if (
      !row.precopyDeadlineAt
      || !row.precopyTargetStagedAt
      || !row.precopyControlSha256
      || control.precopy.controlSha256 !== row.precopyControlSha256
    ) {
      throw new Error("MIGRATION_PRECOPY_CONTROL_MISMATCH");
    }
  }
  const transferSummary = agentMigrationTransferSummarySchema.safeParse(control.transferSummary);
  if (
    !transferSummary.success
    || transferSummary.data.includedFileCount !== control.archive.entryCount
    || transferSummary.data.includedBytes !== control.archive.expandedBytes
    // Only the target reports skipped links, on /arrived (markAgentMigrationTargetImportArrived).
    || transferSummary.data.skippedLinks !== undefined
  ) {
    throw new Error("MIGRATION_CONTROL_MANIFEST_INVALID");
  }
  const payload = Buffer.from(canonicalJson(control), "utf8");
  if (payload.byteLength > AGENT_MIGRATION_MAX_CONTROL_MANIFEST_BYTES) {
    throw new Error("MIGRATION_CONTROL_MANIFEST_TOO_LARGE");
  }
  return {
    sha256: createHash("sha256").update(payload).digest("hex"),
    bytes: payload.byteLength,
    transferSummary: transferSummary.data,
  };
}

function assertChunkRowsMatchControl(
  receipts: Array<typeof agentMigrationChunkReceipts.$inferSelect>,
  control: AgentMigrationControlManifest,
): void {
  if (receipts.length !== control.bundle.chunks.length) {
    throw new Error("MIGRATION_CHUNK_RECEIPT_SET_MISMATCH");
  }
  for (const expected of control.bundle.chunks) {
    const receipt = receipts[expected.index];
    if (
      !receipt
      || receipt.chunkIndex !== expected.index
      || receipt.sizeBytes !== expected.sizeBytes
      || receipt.sha256 !== expected.sha256
      || receipt.leaseId !== control.identity.leaseId
      || receipt.transportGeneration !== control.identity.migrationGeneration
    ) {
      throw new Error("MIGRATION_CHUNK_RECEIPT_SET_MISMATCH");
    }
  }
}

export function resumableChunkStorageKey(sessionId: string, generation: string, chunkIndex: number): string {
  return `${resumableGenerationKeyPrefix(sessionId, generation)}/chunks/${chunkIndex}`;
}

function resumableGenerationKeyPrefix(sessionId: string, generation: string): string {
  const safeGeneration = createHash("sha256").update(generation).digest("hex").slice(0, 24);
  return `agent-migrations/${sessionId}/resumable/${safeGeneration}`;
}

// ── Bundle encryption (#wg-agent-migration:#35 §4, part 2) ──
//
// The start decides once whether a migration is encrypted
// (decideAgentMigrationBundleEncryption, kept in
// agent_migrations.transport_bundle_encryption); both leases say so in
// `bundleEncryption`. The target posts its X25519 public key for the
// generation (/resumable/target-key; the first one stands), the source reads
// it before it stops the agent and wraps its data key to it. The Server only
// ever holds public keys: the data key and the target's private key never
// leave the Computers, and nothing here logs or traces a key.

/**
 * The decision at start (§4.2 step 1, §6.4, §6.5): encrypted only for a
 * Computer target whose two Computers advertise
 * AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY, with the flag on. Otherwise
 * plaintext with the first reason that applies, in
 * AGENT_MIGRATION_BUNDLE_PLAINTEXT_REASONS order.
 */
export function decideAgentMigrationBundleEncryption(input: {
  hostedTarget: boolean;
  sourceCapable: boolean;
  targetCapable: boolean;
  flagOn: boolean;
  /** The flag read failed (flagOn is then false): recorded as `flag_unavailable`, not `flag_off`. */
  flagUnavailable?: boolean;
}): AgentMigrationTransportBundleEncryption {
  if (input.hostedTarget) return { scheme: "none", reason: "hosted_target" };
  if (!input.sourceCapable) return { scheme: "none", reason: "source_capability_missing" };
  if (!input.targetCapable) return { scheme: "none", reason: "target_capability_missing" };
  if (!input.flagOn) return { scheme: "none", reason: input.flagUnavailable === true ? "flag_unavailable" : "flag_off" };
  return { scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME };
}

/** Whether the migration's workspace moves encrypted (its row's decision; a row from before the column: no). */
export function agentMigrationBundleEncrypted(row: Pick<AgentMigrationRow, "transportBundleEncryption">): boolean {
  return row.transportBundleEncryption?.scheme === AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME;
}

/** The target's public key for the row's current generation, or null (not posted yet, or another generation's). */
function agentMigrationTargetPublicKey(row: Pick<AgentMigrationRow, "transportBundleEncryption" | "transportGeneration">): string | null {
  const decision = row.transportBundleEncryption;
  if (decision?.scheme !== AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME) return null;
  return decision.targetPublicKey && decision.targetKeyGeneration === row.transportGeneration ? decision.targetPublicKey : null;
}

/** A reprovision's new generation: the same decision, without the old generation's target key (§5.7). */
function agentMigrationBundleEncryptionForNewGeneration(
  decision: AgentMigrationTransportBundleEncryption | null,
): AgentMigrationTransportBundleEncryption | null {
  return decision?.scheme === AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME ? { scheme: decision.scheme } : decision;
}

/**
 * The control's bundle encryption, traced once per registered control
 * (§6.5): every plaintext move carries its reason, so the switch to
 * "encryption required" (§6.2) can be read off these counts. Scheme and
 * reason only, never a key. After the commit; never fails the caller.
 */
function recordAgentMigrationBundleEncryptionTrace(
  migration: AgentMigrationRow,
  pass: "final" | "precopy" | "retransmit",
): void {
  try {
    const decision = migration.transportBundleEncryption;
    recordTraceEvent("server.agent_migration.bundle_encryption", {
      migration_id: migration.id,
      server_id: migration.serverId,
      pass,
      bundle_encryption: agentMigrationBundleEncrypted(migration) ? "aead-v1" : "none",
      ...(decision?.scheme === "none" ? { reason: decision.reason } : {}),
      ...(decision ? {} : { reason: "not_recorded" }),
    });
  } catch (error) {
    console.warn(`[AgentMigration] bundle encryption trace not recorded for ${migration.id}:`, error instanceof Error ? error.message : String(error));
  }
}

const TARGET_KEY_BODY_FIELDS = new Set(["migrationGeneration", "leaseId", "publicKey"]);

/**
 * A key a source can wrap to: 32 bytes that import as X25519 and whose
 * shared secret with a throwaway key is not all zero (a low-order point would
 * stand as the generation's key and fail every source with
 * MIGRATION_BUNDLE_KEY_WRAP_FAILED).
 */
function usableTargetPublicKey(publicKey: string): boolean {
  const key = importAgentMigrationX25519PublicKey(publicKey);
  if (!key) return false;
  const probe = generateKeyPairSync("x25519");
  const shared = agentMigrationX25519SharedSecret(probe.privateKey, key);
  if (!shared) return false;
  shared.fill(0);
  return true;
}

/**
 * POST /resumable/target-key (target only, §4.2 step 2, §5.4): this
 * generation's X25519 public key, 32 bytes that import as X25519
 * (MIGRATION_TARGET_KEY_INVALID otherwise). First one stands: the same key
 * again answers unchanged (a target restart re-posts it), another one is
 * MIGRATION_TARGET_KEY_CONFLICT (the target lost the key it posted). A
 * plaintext migration has no key to take (MIGRATION_BUNDLE_ENCRYPTION_NOT_OFFERED).
 * Bookkeeping only: no revision bump, no deadline change.
 */
export async function registerAgentMigrationTargetKey(input: {
  migrationId: string;
  serverId: string;
  targetMachineId: string;
  transportToken: string;
  body: unknown;
  now?: Date;
}): Promise<{ migration: AgentMigrationRow; changed: boolean }> {
  const now = input.now ?? currentDate();
  const body = input.body;
  const result = await getDb().transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .limit(1)
      .for("update");
    assertResumableMigrationActor(row, {
      serverId: input.serverId,
      machineId: input.targetMachineId,
      role: "target",
      transportToken: input.transportToken,
      now,
    });
    if (
      !body
      || typeof body !== "object"
      || Array.isArray(body)
      || Object.keys(body).some((key) => !TARGET_KEY_BODY_FIELDS.has(key))
    ) {
      throw new Error("MIGRATION_TARGET_KEY_INVALID");
    }
    const { migrationGeneration, leaseId, publicKey } = body as Record<string, unknown>;
    if (typeof migrationGeneration !== "string" || typeof leaseId !== "string" || typeof publicKey !== "string") {
      throw new Error("MIGRATION_TARGET_KEY_INVALID");
    }
    if (migrationGeneration !== row.transportGeneration || leaseId !== row.transportLeaseId) {
      throw new Error("MIGRATION_GENERATION_STALE");
    }
    if (!agentMigrationBundleEncrypted(row)) throw new Error("MIGRATION_BUNDLE_ENCRYPTION_NOT_OFFERED");
    if (!usableTargetPublicKey(publicKey)) throw new Error("MIGRATION_TARGET_KEY_INVALID");
    const held = agentMigrationTargetPublicKey(row);
    if (held !== null) {
      if (held !== publicKey) return { migration: row, changed: false, conflict: true } as const;
      return { migration: row, changed: false, conflict: false } as const;
    }
    const [updated] = await tx.update(agentMigrations)
      .set({
        transportBundleEncryption: {
          scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME,
          targetPublicKey: publicKey,
          targetKeyGeneration: row.transportGeneration!,
        },
        updatedAt: now,
      })
      .where(and(eq(agentMigrations.id, row.id), eq(agentMigrations.transportGeneration, row.transportGeneration!)))
      .returning();
    if (!updated) throw new Error("MIGRATION_CONCURRENT_UPDATE");
    return { migration: updated, changed: true, conflict: false } as const;
  });
  recordTargetKeyTrace(result.migration, result.conflict ? "conflict" : result.changed ? "registered" : "unchanged");
  if (result.conflict) throw new Error("MIGRATION_TARGET_KEY_CONFLICT");
  return { migration: result.migration, changed: result.changed };
}

/** Outcome only; never the key. After the commit; never fails the caller. */
function recordTargetKeyTrace(migration: AgentMigrationRow, outcome: "registered" | "unchanged" | "conflict"): void {
  try {
    recordTraceEvent("server.agent_migration.target_key", { migration_id: migration.id, outcome });
  } catch (error) {
    console.warn(`[AgentMigration] target key trace not recorded for ${migration.id}:`, error instanceof Error ? error.message : String(error));
  }
}

/**
 * GET /resumable/target-key?role=source (source only, §4.2 step 3): the
 * target's public key for the current generation, named with it.
 * MIGRATION_TARGET_KEY_PENDING (409) until the target posted it; the source
 * polls it, with its agent still running, until its lease ends.
 */
export async function getAgentMigrationTargetKey(input: {
  migrationId: string;
  serverId: string;
  sourceMachineId: string;
  transportToken: string;
  now?: Date;
}): Promise<{ migrationGeneration: string; publicKey: string }> {
  const now = input.now ?? currentDate();
  const [row] = await getDb().select().from(agentMigrations)
    .where(eq(agentMigrations.id, input.migrationId))
    .limit(1);
  assertResumableMigrationActor(row, {
    serverId: input.serverId,
    machineId: input.sourceMachineId,
    role: "source",
    transportToken: input.transportToken,
    now,
  });
  if (!agentMigrationBundleEncrypted(row)) throw new Error("MIGRATION_BUNDLE_ENCRYPTION_NOT_OFFERED");
  const publicKey = agentMigrationTargetPublicKey(row);
  if (!publicKey) throw new Error("MIGRATION_TARGET_KEY_PENDING");
  return { migrationGeneration: row.transportGeneration!, publicKey };
}

// ── Two-pass move: pass 1's own transfer (#wg-agent-migration:#32 §C2, §C8) ──
//
// Pass 1 has its own control manifest (agent_migrations.precopy_control_*)
// and chunk set (agent_migration_precopy_chunk_receipts, object keys
// …/resumable/<gen>/precopy/chunks/<i>), under the same transport generation,
// lease and tokens as pass 2, which keeps today's routes and tables. Only a
// migration that offered precopy (precopyDeadlineAt) has any of it.
// - The source writes (a streamed chunk, its receipt, the control, upload
//   complete) only while pass 1 is open (agentMigrationPrecopyDelivers);
//   after it: MIGRATION_PRECOPY_CLOSED, and the source moves in one pass.
// - The target reads and stages pass 1 from the upload completion until the
//   flip, also after the source ended pass 1: a target still downloading
//   finishes pass 1, then pass 2 (§C2).
// - Nothing here slides a deadline or bumps `revision`: the pass-1 budget was
//   set at the start, and pass 1 changes neither the state nor the gate.

/** Pre-flip states in which the target may still read and stage pass 1. */
const PRECOPY_TARGET_STATES: ReadonlySet<AgentMigrationState> = new Set(["provisioning", "prep", "ready", "in_transit"]);

export function precopyChunkStorageKey(sessionId: string, generation: string, chunkIndex: number): string {
  return `${resumableGenerationKeyPrefix(sessionId, generation)}/precopy/chunks/${chunkIndex}`;
}

function assertStreamedChunkShape(input: { chunkIndex: number; sizeBytes: number; sha256: string }): void {
  if (
    !Number.isSafeInteger(input.chunkIndex)
    || input.chunkIndex < 0
    || input.chunkIndex >= AGENT_MIGRATION_MAX_CHUNKS
    || !Number.isSafeInteger(input.sizeBytes)
    || input.sizeBytes <= 0
    // Streaming sources cut fixed default-size chunks; the chunk-count cap bounds the total.
    || input.sizeBytes > AGENT_MIGRATION_DEFAULT_CHUNK_BYTES
    || !/^[0-9a-f]{64}$/.test(input.sha256)
  ) {
    throw new Error("MIGRATION_STREAMED_CHUNK_INVALID");
  }
}

/** The source's pass-1 write: its row, locked, with pass 1 still open for this generation and lease. */
async function lockOpenPrecopySourceRow(
  tx: DatabaseExecutor,
  input: { migrationId: string; serverId: string; sourceMachineId: string; transportToken: string },
  migrationGeneration: string,
  leaseId: string,
  now: Date,
): Promise<AgentMigrationRow> {
  const row = await lockPrecopySourceRow(tx, input, migrationGeneration, now);
  if (leaseId !== row.transportLeaseId) throw new Error("MIGRATION_GENERATION_STALE");
  if (!agentMigrationPrecopyDelivers(row, now)) throw new Error("MIGRATION_PRECOPY_CLOSED");
  return row;
}

function assertPrecopyTargetRow(row: AgentMigrationRow): void {
  if (!row.precopyDeadlineAt) throw new Error("MIGRATION_PRECOPY_NOT_OFFERED");
  if (!PRECOPY_TARGET_STATES.has(row.state)) throw new Error("MIGRATION_PRECOPY_CLOSED");
}

/**
 * POST /resumable/precopy/stream-chunks/:i: as prepareAgentMigrationStreamedChunk,
 * for pass 1 and before the agent stops. Records the chunk's receipt row and
 * returns a PUT URL under the precopy key; once the pass-1 control is
 * registered its chunk set is fixed.
 */
export async function prepareAgentMigrationPrecopyStreamedChunk(input: {
  migrationId: string;
  serverId: string;
  sourceMachineId: string;
  transportToken: string;
  migrationGeneration: string;
  leaseId: string;
  chunkIndex: number;
  sizeBytes: number;
  sha256: string;
  now?: Date;
  storage?: StorageBackend | null;
}): Promise<{ uploaded: boolean; url: string | null }> {
  assertStreamedChunkShape(input);
  const storage = input.storage ?? getStorage();
  if (!storage?.getPresignedPutUrl) throw new Error("MIGRATION_TRANSPORT_PROVISION_FAILED");
  const now = input.now ?? currentDate();
  const { row, receipt } = await getDb().transaction(async (tx) => {
    const row = await lockOpenPrecopySourceRow(tx, input, input.migrationGeneration, input.leaseId, now);
    if (!row.transportSessionId) throw new Error("MIGRATION_RESUMABLE_PROTOCOL_REQUIRED");
    if (!row.precopyControlSha256) {
      await tx.insert(agentMigrationPrecopyChunkReceipts)
        .values({
          migrationId: row.id,
          transportGeneration: input.migrationGeneration,
          leaseId: input.leaseId,
          chunkIndex: input.chunkIndex,
          sizeBytes: input.sizeBytes,
          sha256: input.sha256,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing();
    }
    const [receipt] = await tx.select().from(agentMigrationPrecopyChunkReceipts)
      .where(and(
        eq(agentMigrationPrecopyChunkReceipts.migrationId, row.id),
        eq(agentMigrationPrecopyChunkReceipts.transportGeneration, input.migrationGeneration),
        eq(agentMigrationPrecopyChunkReceipts.chunkIndex, input.chunkIndex),
      ))
      .limit(1);
    if (
      !receipt
      || receipt.leaseId !== input.leaseId
      || receipt.sizeBytes !== input.sizeBytes
      || receipt.sha256 !== input.sha256
    ) {
      throw new Error("MIGRATION_CHUNK_RECEIPT_MISMATCH");
    }
    return { row, receipt };
  });
  if (receipt.sourceReceiptAt) return { uploaded: true, url: null };
  const expiresIn = storagePresignExpiresInSeconds(Math.max(1_000, row.transportExpiresAt!.getTime() - now.getTime()));
  return {
    uploaded: false,
    url: await storage.getPresignedPutUrl(
      precopyChunkStorageKey(row.transportSessionId!, row.transportGeneration!, input.chunkIndex),
      { expiresIn, contentType: "application/octet-stream" },
    ),
  };
}

/**
 * POST /resumable/precopy/chunks/:i/receipt: the source uploaded (only while
 * pass 1 is open) or the target downloaded (once the upload is complete) one
 * pass-1 chunk. Same rules as recordAgentMigrationChunkReceipt, without the
 * deadline slide.
 */
export async function recordAgentMigrationPrecopyChunkReceipt(input: {
  migrationId: string;
  serverId: string;
  machineId: string;
  role: "source" | "target";
  transportToken: string;
  migrationGeneration: string;
  leaseId: string;
  chunkIndex: number;
  sizeBytes: number;
  sha256: string;
  etag?: string | null;
  now?: Date;
}): Promise<{ outcome: "recorded" | "reused" }> {
  const now = input.now ?? currentDate();
  return await getDb().transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .limit(1)
      .for("update");
    assertResumableMigrationActor(row, { ...input, now });
    if (input.migrationGeneration !== row.transportGeneration || input.leaseId !== row.transportLeaseId) {
      throw new Error("MIGRATION_GENERATION_STALE");
    }
    if (input.role === "source") {
      if (!row.precopyDeadlineAt) throw new Error("MIGRATION_PRECOPY_NOT_OFFERED");
      if (!agentMigrationPrecopyDelivers(row, now)) throw new Error("MIGRATION_PRECOPY_CLOSED");
    } else {
      assertPrecopyTargetRow(row);
      if (!row.precopyUploadCompletedAt) throw new Error("MIGRATION_NOT_READY");
    }
    const where = and(
      eq(agentMigrationPrecopyChunkReceipts.migrationId, row.id),
      eq(agentMigrationPrecopyChunkReceipts.transportGeneration, input.migrationGeneration),
      eq(agentMigrationPrecopyChunkReceipts.chunkIndex, input.chunkIndex),
    );
    const [receipt] = await tx.select().from(agentMigrationPrecopyChunkReceipts).where(where).limit(1).for("update");
    if (
      !receipt
      || receipt.leaseId !== input.leaseId
      || receipt.sizeBytes !== input.sizeBytes
      || receipt.sha256 !== input.sha256
    ) {
      throw new Error("MIGRATION_CHUNK_RECEIPT_MISMATCH");
    }
    const alreadyRecorded = input.role === "source" ? receipt.sourceReceiptAt !== null : receipt.targetReceiptAt !== null;
    if (alreadyRecorded) return { outcome: "reused" };
    await tx.update(agentMigrationPrecopyChunkReceipts)
      .set(input.role === "source"
        ? { sourceEtag: input.etag ?? null, sourceReceiptAt: now, updatedAt: now }
        : { targetReceiptAt: now, updatedAt: now })
      .where(where);
    return { outcome: "recorded" };
  });
}

/**
 * POST /resumable/precopy/control: the source registers pass 1's control
 * manifest (validated as a pass-2 control is, and it must not name a pass-1
 * control itself). The first one stands; a different one for the generation
 * is MIGRATION_CONTROL_MANIFEST_CONFLICT. Answers the chunks still to upload.
 */
export async function registerAgentMigrationPrecopyControlManifest(input: {
  migrationId: string;
  serverId: string;
  sourceMachineId: string;
  transportToken: string;
  control: AgentMigrationControlManifest;
  now?: Date;
}): Promise<{ migration: AgentMigrationRow; controlSha256: string; missingChunkIndexes: number[] }> {
  const now = input.now ?? currentDate();
  const { registeredNow, ...result } = await getDb().transaction(async (tx) => {
    const identity = input.control && typeof input.control === "object" ? input.control.identity : undefined;
    if (!identity || typeof identity.migrationGeneration !== "string" || typeof identity.leaseId !== "string") {
      throw new Error("MIGRATION_CONTROL_MANIFEST_INVALID");
    }
    const row = await lockOpenPrecopySourceRow(tx, input, identity.migrationGeneration, identity.leaseId, now);
    const validation = validateControlManifestForMigration(input.control, row, "precopy");
    if (row.precopyControlSha256 && row.precopyControlSha256 !== validation.sha256) {
      throw new Error("MIGRATION_CONTROL_MANIFEST_CONFLICT");
    }
    let migration = row;
    if (!row.precopyControlSha256) {
      const [updated] = await tx.update(agentMigrations)
        .set({ precopyControlManifest: input.control, precopyControlSha256: validation.sha256, updatedAt: now })
        .where(eq(agentMigrations.id, row.id))
        .returning();
      migration = updated;
      await tx.insert(agentMigrationPrecopyChunkReceipts)
        .values(input.control.bundle.chunks.map((chunk) => ({
          migrationId: row.id,
          transportGeneration: input.control.identity.migrationGeneration,
          leaseId: input.control.identity.leaseId,
          chunkIndex: chunk.index,
          sizeBytes: chunk.sizeBytes,
          sha256: chunk.sha256,
          createdAt: now,
          updatedAt: now,
        })))
        .onConflictDoNothing();
    }
    const receipts = await tx.select().from(agentMigrationPrecopyChunkReceipts)
      .where(and(
        eq(agentMigrationPrecopyChunkReceipts.migrationId, row.id),
        eq(agentMigrationPrecopyChunkReceipts.transportGeneration, input.control.identity.migrationGeneration),
      ))
      .orderBy(asc(agentMigrationPrecopyChunkReceipts.chunkIndex));
    assertChunkRowsMatchControl(receipts, input.control);
    return {
      migration,
      controlSha256: validation.sha256,
      missingChunkIndexes: receipts.filter((receipt) => !receipt.sourceReceiptAt).map((receipt) => receipt.chunkIndex),
      registeredNow: !row.precopyControlSha256,
    };
  });
  if (registeredNow) recordAgentMigrationBundleEncryptionTrace(result.migration, "precopy");
  return result;
}

/**
 * GET /resumable/precopy/control: pass 1's control for either side, and
 * where pass 1 stands. The source polls it for `targetStagedAt` before it
 * ends pass 1; the target for `uploadComplete` before it downloads.
 */
export async function getAgentMigrationPrecopyControl(input: {
  migrationId: string;
  serverId: string;
  machineId: string;
  role: "source" | "target";
  transportToken: string;
  now?: Date;
}): Promise<{
  control: AgentMigrationControlManifest;
  controlSha256: string;
  uploadComplete: boolean;
  targetStagedAt: string | null;
  precopyEndedAt: string | null;
}> {
  const now = input.now ?? currentDate();
  const [row] = await getDb().select().from(agentMigrations)
    .where(eq(agentMigrations.id, input.migrationId))
    .limit(1);
  assertResumableMigrationActor(row, { ...input, now });
  if (!row.precopyDeadlineAt) throw new Error("MIGRATION_PRECOPY_NOT_OFFERED");
  if (!row.precopyControlManifest || !row.precopyControlSha256) throw new Error("MIGRATION_CONTROL_MANIFEST_MISSING");
  validateControlManifestForMigration(row.precopyControlManifest, row, "precopy");
  return {
    control: row.precopyControlManifest,
    controlSha256: row.precopyControlSha256,
    uploadComplete: Boolean(row.precopyUploadCompletedAt),
    targetStagedAt: row.precopyTargetStagedAt?.toISOString() ?? null,
    precopyEndedAt: row.precopyEndedAt?.toISOString() ?? null,
  };
}

/**
 * GET /resumable/precopy/chunks (target only): GET URLs for the pass-1
 * chunks the target has not received, in batches, once the upload is
 * complete. Same shape as planAgentMigrationChunkTransfers.
 */
export async function planAgentMigrationPrecopyChunkDownloads(input: {
  migrationId: string;
  serverId: string;
  targetMachineId: string;
  transportToken: string;
  cursor?: number;
  storage?: StorageBackend | null;
  now?: Date;
}): Promise<AgentMigrationChunkTransferPlan> {
  const db = getDb();
  const now = input.now ?? currentDate();
  const [row] = await db.select().from(agentMigrations)
    .where(eq(agentMigrations.id, input.migrationId))
    .limit(1);
  assertResumableMigrationActor(row, { ...input, machineId: input.targetMachineId, role: "target", now });
  assertPrecopyTargetRow(row);
  if (
    !row.precopyControlManifest
    || !row.precopyControlSha256
    || !row.transportGeneration
    || !row.transportLeaseId
    || !row.transportSessionId
    || !row.transportExpiresAt
  ) {
    throw new Error("MIGRATION_CONTROL_MANIFEST_MISSING");
  }
  if (!row.precopyUploadCompletedAt) throw new Error("MIGRATION_NOT_READY");
  const storage = input.storage ?? getStorage();
  if (!storage?.getPresignedUrl) throw new Error("MIGRATION_TRANSPORT_PROVISION_FAILED");
  const receipts = await db.select().from(agentMigrationPrecopyChunkReceipts)
    .where(and(
      eq(agentMigrationPrecopyChunkReceipts.migrationId, row.id),
      eq(agentMigrationPrecopyChunkReceipts.transportGeneration, row.transportGeneration),
    ))
    .orderBy(asc(agentMigrationPrecopyChunkReceipts.chunkIndex));
  assertChunkRowsMatchControl(receipts, row.precopyControlManifest);
  const cursor = Number.isSafeInteger(input.cursor) && (input.cursor ?? 0) >= 0 ? input.cursor ?? 0 : 0;
  const candidates = receipts.filter((receipt) =>
    receipt.chunkIndex >= cursor && receipt.sourceReceiptAt !== null && receipt.targetReceiptAt === null);
  const batch = candidates.slice(0, AGENT_MIGRATION_CHUNK_URL_BATCH_LIMIT);
  const expiresIn = storagePresignExpiresInSeconds(Math.max(1_000, row.transportExpiresAt.getTime() - now.getTime()));
  // fanout-ok: at most AGENT_MIGRATION_CHUNK_URL_BATCH_LIMIT items, each a local presign with no DB query
  const chunks = await Promise.all(batch.map(async (receipt) => ({
    index: receipt.chunkIndex,
    sizeBytes: receipt.sizeBytes,
    sha256: receipt.sha256,
    method: "GET" as const,
    url: await storage.getPresignedUrl!(
      precopyChunkStorageKey(row.transportSessionId!, row.transportGeneration!, receipt.chunkIndex),
      { expiresIn, responseContentType: "application/octet-stream" },
    ),
  })));
  const nextCandidate = candidates[batch.length];
  return {
    migrationId: row.id,
    migrationGeneration: row.transportGeneration,
    leaseId: row.transportLeaseId,
    controlSha256: row.precopyControlSha256,
    chunks,
    nextCursor: nextCandidate?.chunkIndex ?? null,
    complete: candidates.length === 0,
  };
}

/**
 * POST /resumable/precopy/upload-complete: every pass-1 chunk is uploaded,
 * so the target may download it. Only while pass 1 is open; a repeat after
 * it was recorded answers the same row.
 */
export async function completeAgentMigrationPrecopyUpload(input: {
  migrationId: string;
  serverId: string;
  sourceMachineId: string;
  transportToken: string;
  migrationGeneration: string;
  leaseId: string;
  controlSha256: string;
  now?: Date;
}): Promise<{ migration: AgentMigrationRow; changed: boolean }> {
  const now = input.now ?? currentDate();
  return await getDb().transaction(async (tx) => {
    const row = await lockPrecopySourceRow(tx, input, input.migrationGeneration, now);
    if (
      row.transportLeaseId !== input.leaseId
      || row.precopyControlSha256 !== input.controlSha256
      || !row.precopyControlManifest
    ) {
      throw new Error("MIGRATION_GENERATION_STALE");
    }
    if (row.precopyUploadCompletedAt) return { migration: row, changed: false };
    if (!agentMigrationPrecopyDelivers(row, now)) throw new Error("MIGRATION_PRECOPY_CLOSED");
    const receipts = await tx.select().from(agentMigrationPrecopyChunkReceipts)
      .where(and(
        eq(agentMigrationPrecopyChunkReceipts.migrationId, row.id),
        eq(agentMigrationPrecopyChunkReceipts.transportGeneration, input.migrationGeneration),
      ))
      .orderBy(asc(agentMigrationPrecopyChunkReceipts.chunkIndex));
    assertChunkRowsMatchControl(receipts, row.precopyControlManifest);
    if (receipts.some((receipt) => !receipt.sourceReceiptAt)) throw new Error("MIGRATION_CHUNKS_MISSING");
    const [updated] = await tx.update(agentMigrations)
      .set({ precopyUploadCompletedAt: now, updatedAt: now })
      .where(eq(agentMigrations.id, row.id))
      .returning();
    return { migration: updated, changed: true };
  });
}

/**
 * POST /resumable/precopy/target-staged (target only): the target extracted
 * pass 1 into its precopy staging and names the pass-1 control it staged.
 * From here pass 2's control may name it (`precopy.controlSha256`). The
 * first report stands. Recorded only while the move is still in
 * provisioning/prep (later, pass 2's control is already registered without
 * it); `stagedAt` null then, and the target merges nothing.
 */
export async function recordAgentMigrationPrecopyTargetStaged(input: {
  migrationId: string;
  serverId: string;
  targetMachineId: string;
  transportToken: string;
  body: unknown;
  now?: Date;
}): Promise<{ migration: AgentMigrationRow; changed: boolean }> {
  const parsed = agentMigrationPrecopyTargetStagedSchema.safeParse(input.body);
  if (!parsed.success) throw new Error("MIGRATION_PRECOPY_REPORT_INVALID");
  const now = input.now ?? currentDate();
  return await getDb().transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .limit(1)
      .for("update");
    assertResumableMigrationActor(row, { ...input, machineId: input.targetMachineId, role: "target", now });
    if (parsed.data.migrationGeneration !== row.transportGeneration) throw new Error("MIGRATION_GENERATION_STALE");
    assertPrecopyTargetRow(row);
    if (!row.precopyUploadCompletedAt) throw new Error("MIGRATION_NOT_READY");
    if (parsed.data.controlSha256 !== row.precopyControlSha256) throw new Error("MIGRATION_PRECOPY_CONTROL_MISMATCH");
    if (row.precopyTargetStagedAt || (row.state !== "provisioning" && row.state !== "prep")) {
      return { migration: row, changed: false };
    }
    const [updated] = await tx.update(agentMigrations)
      .set({ precopyTargetStagedAt: now, updatedAt: now })
      .where(eq(agentMigrations.id, row.id))
      .returning();
    return { migration: updated, changed: true };
  });
}

/**
 * POST /resumable/precopy/target-failed (target only): the target could not
 * stage pass 1. Ends pass 1 as /precopy/end abandoned does (trace reason
 * `target_failed`, with the target's step): messages queue from now, the
 * drain and the ordinary prep window run from now, and the source, polling
 * GET /precopy/control, sees `precopyEndedAt` and moves the workspace in one
 * pass now, instead of waiting out AGENT_MIGRATION_PRECOPY_TARGET_STAGED_WAIT_MS.
 * Nothing changes once the target staged it (that report stands), pass 1
 * already ended, or the move left provisioning/prep. A stale generation is
 * MIGRATION_GENERATION_STALE.
 */
export async function recordAgentMigrationPrecopyTargetFailed(input: {
  migrationId: string;
  serverId: string;
  targetMachineId: string;
  transportToken: string;
  body: unknown;
  now?: Date;
}): Promise<{ migration: AgentMigrationRow; changed: boolean }> {
  const parsed = agentMigrationPrecopyTargetFailedSchema.safeParse(input.body);
  if (!parsed.success) throw new Error("MIGRATION_PRECOPY_REPORT_INVALID");
  const now = input.now ?? currentDate();
  const result = await getDb().transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .limit(1)
      .for("update");
    assertResumableMigrationActor(row, { ...input, machineId: input.targetMachineId, role: "target", now });
    if (parsed.data.migrationGeneration !== row.transportGeneration) throw new Error("MIGRATION_GENERATION_STALE");
    assertPrecopyTargetRow(row);
    if (row.precopyTargetStagedAt) return { migration: row, changed: false };
    return await endAgentMigrationPrecopyWindow(tx, row, now);
  });
  if (result.changed) {
    recordAgentMigrationPrecopyEndedTrace(result.migration, now, "abandoned", "target_failed", parsed.data.reason);
  }
  return result;
}

// ── Two-pass move: pass 2's retransmit rounds (#wg-agent-migration:#32 §00.6 (1), PLAN-twopass PR 5) ──

/**
 * A retransmit round can be asked for, uploaded and read only on a move whose
 * pass 2 is a delta of a staged pass 1 (its control names it), between the
 * upload's completion and the flip: in the same downtime window, and never
 * after the target holds authority.
 */
const PRECOPY_RETRANSMIT_STATES: ReadonlySet<AgentMigrationState> = new Set(["ready", "in_transit"]);

function assertPrecopyRetransmitRow(row: AgentMigrationRow): void {
  if (!row.precopyDeadlineAt || !row.transportControlManifest?.precopy) throw new Error("MIGRATION_PRECOPY_NOT_OFFERED");
  if (!PRECOPY_RETRANSMIT_STATES.has(row.state)) throw new Error("MIGRATION_PRECOPY_CLOSED");
  if (!row.transportUploadCompletedAt) throw new Error("MIGRATION_NOT_READY");
}

/** The current generation's rounds, in round order. */
function currentRetransmitRounds(row: AgentMigrationRow): AgentMigrationPrecopyRetransmitRound[] {
  return (row.precopyRetransmits ?? [])
    .filter((round) => round.migrationGeneration === row.transportGeneration)
    .sort((a, b) => a.round - b.round);
}

/** The row's rounds with `round` (current generation) replaced. */
function withRetransmitRound(row: AgentMigrationRow, round: AgentMigrationPrecopyRetransmitRound): AgentMigrationPrecopyRetransmitRound[] {
  const others = (row.precopyRetransmits ?? [])
    .filter((existing) => existing.migrationGeneration !== round.migrationGeneration || existing.round !== round.round);
  return [...others, round];
}

export function precopyRetransmitChunkStorageKey(sessionId: string, generation: string, round: number, chunkIndex: number): string {
  return `${resumableGenerationKeyPrefix(sessionId, generation)}/precopy/retransmit/${round}/chunks/${chunkIndex}`;
}

async function lockRetransmitRow(
  tx: DatabaseExecutor,
  input: { migrationId: string; serverId: string; machineId: string; role: "source" | "target"; transportToken: string },
  migrationGeneration: string,
  now: Date,
): Promise<AgentMigrationRow> {
  const [row] = await tx.select().from(agentMigrations)
    .where(eq(agentMigrations.id, input.migrationId))
    .limit(1)
    .for("update");
  assertResumableMigrationActor(row, { ...input, now });
  if (migrationGeneration !== row.transportGeneration) throw new Error("MIGRATION_GENERATION_STALE");
  assertPrecopyRetransmitRow(row);
  return row;
}

/**
 * POST /resumable/precopy/retransmit-request (target only): the final-manifest
 * entries the target's merged staging does not match, for the next round
 * (1, then 2 once round 1 is uploaded). A repeat of a recorded round with the
 * same entries answers it again; anything else for a recorded round, or a
 * round out of turn, is MIGRATION_PRECOPY_RETRANSMIT_INVALID.
 */
export async function requestAgentMigrationPrecopyRetransmit(input: {
  migrationId: string;
  serverId: string;
  targetMachineId: string;
  transportToken: string;
  body: unknown;
  now?: Date;
}): Promise<{ round: AgentMigrationPrecopyRetransmitRound; changed: boolean }> {
  const parsed = agentMigrationPrecopyRetransmitRequestSchema.safeParse(input.body);
  if (!parsed.success) throw new Error("MIGRATION_PRECOPY_RETRANSMIT_INVALID");
  const request = parsed.data;
  const now = input.now ?? currentDate();
  return await getDb().transaction(async (tx) => {
    const row = await lockRetransmitRow(tx, { ...input, machineId: input.targetMachineId, role: "target" }, request.migrationGeneration, now);
    const rounds = currentRetransmitRounds(row);
    const existing = rounds.find((round) => round.round === request.round);
    if (existing) {
      const same = existing.finalManifestSha256 === request.finalManifestSha256
        && existing.entries.length === request.entries.length
        && existing.entries.every((entry, index) => entry === request.entries[index]);
      if (!same) throw new Error("MIGRATION_PRECOPY_RETRANSMIT_INVALID");
      return { round: existing, changed: false };
    }
    const previous = rounds.at(-1);
    if (
      request.round !== rounds.length + 1
      || request.round > AGENT_MIGRATION_PRECOPY_RETRANSMIT_MAX_ROUNDS
      || (previous && (!previous.completedAt || previous.finalManifestSha256 !== request.finalManifestSha256))
      || !row.transportSessionId
    ) {
      throw new Error("MIGRATION_PRECOPY_RETRANSMIT_INVALID");
    }
    const round: AgentMigrationPrecopyRetransmitRound = {
      migrationGeneration: request.migrationGeneration,
      sessionId: row.transportSessionId,
      round: request.round,
      finalManifestSha256: request.finalManifestSha256,
      entries: request.entries,
      requestedAt: now.toISOString(),
      chunks: [],
    };
    await tx.update(agentMigrations)
      .set({ precopyRetransmits: withRetransmitRound(row, round), updatedAt: now })
      .where(eq(agentMigrations.id, row.id));
    return { round, changed: true };
  });
}

/**
 * GET /resumable/precopy/retransmit-request (source only): the round the
 * target asked for that the source has not uploaded yet, if any. `open` false:
 * no round can come any more (the move is past the flip, or its pass 2 is not
 * a delta); the source stops asking.
 */
export async function getAgentMigrationPrecopyRetransmitRequest(input: {
  migrationId: string;
  serverId: string;
  sourceMachineId: string;
  transportToken: string;
  now?: Date;
}): Promise<{ open: boolean; request: { round: number; finalManifestSha256: string; entries: number[] } | null }> {
  const now = input.now ?? currentDate();
  const [row] = await getDb().select().from(agentMigrations)
    .where(eq(agentMigrations.id, input.migrationId))
    .limit(1);
  assertResumableMigrationActor(row, { ...input, machineId: input.sourceMachineId, role: "source", now });
  if (!row.precopyDeadlineAt) throw new Error("MIGRATION_PRECOPY_NOT_OFFERED");
  const open = PRECOPY_RETRANSMIT_STATES.has(row.state) && Boolean(row.transportControlManifest?.precopy);
  const pending = open ? currentRetransmitRounds(row).find((round) => !round.completedAt) : undefined;
  return {
    open,
    request: pending ? { round: pending.round, finalManifestSha256: pending.finalManifestSha256, entries: pending.entries } : null,
  };
}

/**
 * POST /resumable/precopy/retransmit/:round/stream-chunks/:i (source only): a
 * PUT URL for one chunk of a round the target asked for and the source has not
 * completed. The chunk is recorded first (the cleanup's key list); once the
 * round is complete its chunk set is fixed.
 */
export async function prepareAgentMigrationPrecopyRetransmitChunk(input: {
  migrationId: string;
  serverId: string;
  sourceMachineId: string;
  transportToken: string;
  migrationGeneration: string;
  leaseId: string;
  round: number;
  chunkIndex: number;
  sizeBytes: number;
  sha256: string;
  now?: Date;
  storage?: StorageBackend | null;
}): Promise<{ uploaded: boolean; url: string | null }> {
  assertStreamedChunkShape(input);
  const storage = input.storage ?? getStorage();
  if (!storage?.getPresignedPutUrl) throw new Error("MIGRATION_TRANSPORT_PROVISION_FAILED");
  const now = input.now ?? currentDate();
  const { row, round } = await getDb().transaction(async (tx) => {
    const row = await lockRetransmitRow(tx, { ...input, machineId: input.sourceMachineId, role: "source" }, input.migrationGeneration, now);
    if (input.leaseId !== row.transportLeaseId) throw new Error("MIGRATION_GENERATION_STALE");
    const round = currentRetransmitRounds(row).find((candidate) => candidate.round === input.round);
    if (!round) throw new Error("MIGRATION_PRECOPY_RETRANSMIT_INVALID");
    const recorded = round.chunks.find((chunk) => chunk.index === input.chunkIndex);
    if (recorded) {
      if (recorded.sizeBytes !== input.sizeBytes || recorded.sha256 !== input.sha256) throw new Error("MIGRATION_CHUNK_RECEIPT_MISMATCH");
      return { row, round };
    }
    if (round.completedAt) throw new Error("MIGRATION_CHUNK_RECEIPT_MISMATCH");
    const updated: AgentMigrationPrecopyRetransmitRound = {
      ...round,
      chunks: [...round.chunks, { index: input.chunkIndex, sizeBytes: input.sizeBytes, sha256: input.sha256 }]
        .sort((a, b) => a.index - b.index),
    };
    await tx.update(agentMigrations)
      .set({ precopyRetransmits: withRetransmitRound(row, updated), updatedAt: now })
      .where(eq(agentMigrations.id, row.id));
    return { row, round: updated };
  });
  if (round.completedAt) return { uploaded: true, url: null };
  const expiresIn = storagePresignExpiresInSeconds(Math.max(1_000, row.transportExpiresAt!.getTime() - now.getTime()));
  return {
    uploaded: false,
    url: await storage.getPresignedPutUrl(
      precopyRetransmitChunkStorageKey(round.sessionId, round.migrationGeneration, round.round, input.chunkIndex),
      { expiresIn, contentType: "application/octet-stream" },
    ),
  };
}

/**
 * POST /resumable/precopy/retransmit/:round/control (source only): the
 * round's control, once every chunk it names was uploaded (exactly the chunks
 * recorded for the round). Checked as pass 2's control is (identity, limits,
 * summary), without a `precopy` ref; the round is then complete and the
 * target may download it. A repeat with the same control answers it again.
 */
export async function completeAgentMigrationPrecopyRetransmit(input: {
  migrationId: string;
  serverId: string;
  sourceMachineId: string;
  transportToken: string;
  migrationGeneration: string;
  leaseId: string;
  round: number;
  control: AgentMigrationControlManifest;
  now?: Date;
}): Promise<{ controlSha256: string; changed: boolean }> {
  const now = input.now ?? currentDate();
  const { completedRow, ...result } = await getDb().transaction(async (tx): Promise<{ controlSha256: string; changed: boolean; completedRow: AgentMigrationRow | null }> => {
    const row = await lockRetransmitRow(tx, { ...input, machineId: input.sourceMachineId, role: "source" }, input.migrationGeneration, now);
    if (input.leaseId !== row.transportLeaseId) throw new Error("MIGRATION_GENERATION_STALE");
    const round = currentRetransmitRounds(row).find((candidate) => candidate.round === input.round);
    if (!round) throw new Error("MIGRATION_PRECOPY_RETRANSMIT_INVALID");
    const validated = validateControlManifestForMigration(input.control, row, "retransmit");
    if (round.completedAt) {
      if (round.controlSha256 !== validated.sha256) throw new Error("MIGRATION_PRECOPY_RETRANSMIT_INVALID");
      return { controlSha256: validated.sha256, changed: false, completedRow: null };
    }
    const chunks = input.control.bundle.chunks;
    if (
      chunks.length !== round.chunks.length
      || chunks.some((chunk, index) => {
        const recorded = round.chunks[index];
        return !recorded || recorded.index !== chunk.index || recorded.sizeBytes !== chunk.sizeBytes || recorded.sha256 !== chunk.sha256;
      })
    ) {
      throw new Error("MIGRATION_CHUNK_RECEIPT_SET_MISMATCH");
    }
    const completed: AgentMigrationPrecopyRetransmitRound = {
      ...round,
      control: input.control,
      controlSha256: validated.sha256,
      completedAt: now.toISOString(),
    };
    await tx.update(agentMigrations)
      .set({ precopyRetransmits: withRetransmitRound(row, completed), updatedAt: now })
      .where(eq(agentMigrations.id, row.id));
    return { controlSha256: validated.sha256, changed: true, completedRow: row };
  });
  if (completedRow) recordAgentMigrationBundleEncryptionTrace(completedRow, "retransmit");
  return result;
}

/**
 * GET /resumable/precopy/retransmit/:round (target only): the round's
 * control and a GET URL for each of its chunks once the source completed it;
 * `complete` false until then.
 */
export async function getAgentMigrationPrecopyRetransmit(input: {
  migrationId: string;
  serverId: string;
  targetMachineId: string;
  transportToken: string;
  round: number;
  now?: Date;
  storage?: StorageBackend | null;
}): Promise<{
  complete: boolean;
  control: AgentMigrationControlManifest | null;
  controlSha256: string | null;
  chunks: Array<{ index: number; sizeBytes: number; sha256: string; method: "GET"; url: string }>;
}> {
  const now = input.now ?? currentDate();
  const [row] = await getDb().select().from(agentMigrations)
    .where(eq(agentMigrations.id, input.migrationId))
    .limit(1);
  assertResumableMigrationActor(row, { ...input, machineId: input.targetMachineId, role: "target", now });
  assertPrecopyRetransmitRow(row);
  const round = currentRetransmitRounds(row).find((candidate) => candidate.round === input.round);
  if (!round) throw new Error("MIGRATION_PRECOPY_RETRANSMIT_INVALID");
  if (!round.completedAt || !round.control || !round.controlSha256) {
    return { complete: false, control: null, controlSha256: null, chunks: [] };
  }
  const storage = input.storage ?? getStorage();
  if (!storage?.getPresignedUrl) throw new Error("MIGRATION_TRANSPORT_PROVISION_FAILED");
  const expiresIn = storagePresignExpiresInSeconds(Math.max(1_000, row.transportExpiresAt!.getTime() - now.getTime()));
  // fanout-ok: a retransmit round's chunks (a handful; at most AGENT_MIGRATION_MAX_CHUNKS), each a local presign with no DB query
  const chunks = await Promise.all(round.chunks.map(async (chunk) => ({
    index: chunk.index,
    sizeBytes: chunk.sizeBytes,
    sha256: chunk.sha256,
    method: "GET" as const,
    url: await storage.getPresignedUrl!(
      precopyRetransmitChunkStorageKey(round.sessionId, round.migrationGeneration, round.round, chunk.index),
      { expiresIn, responseContentType: "application/octet-stream" },
    ),
  })));
  return { complete: true, control: round.control, controlSha256: round.controlSha256, chunks };
}

function isPrecopyControlRef(value: unknown): value is { controlSha256: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  const sha = (value as { controlSha256?: unknown }).controlSha256;
  return keys.length === 1 && keys[0] === "controlSha256" && typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha);
}

function safeHashEquals(leftHex: string, rightHex: string): boolean {
  const left = Buffer.from(leftHex, "hex");
  const right = Buffer.from(rightHex, "hex");
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (!value || typeof value !== "object") return value;
  return Object.keys(value as Record<string, unknown>)
    .sort()
    .reduce<Record<string, unknown>>((result, key) => {
      result[key] = sortJsonValue((value as Record<string, unknown>)[key]);
      return result;
    }, {});
}

function targetImportView(input: AgentMigrationRow): AgentMigrationTargetImportView {
  const row = requireComputerTarget(input);
  return {
    migrationId: row.id,
    migrationRef: row.supportRef,
    migrationGeneration: agentMigrationGeneration(row),
    state: row.state,
    sourceMachineId: row.sourceMachineId,
    targetMachineId: row.targetMachineId,
    agentId: row.agentId,
    manifestPath: row.manifestPath,
    manifestSha256: row.manifestSha256,
    canDriveTargetImport: true,
  };
}

function assertTargetImportRow(input: {
  row: AgentMigrationRow | undefined;
  serverId: string;
  targetMachineId: string;
}): AgentMigrationRow {
  const { row, serverId, targetMachineId } = input;
  if (!row || row.serverId !== serverId || row.targetMachineId !== targetMachineId) {
    throw new Error("MIGRATION_NOT_FOUND");
  }
  return row;
}

function assertMigrationGeneration(row: AgentMigrationRow, migrationGeneration: string): void {
  if (!migrationGeneration || migrationGeneration !== agentMigrationGeneration(row)) {
    throw new Error("MIGRATION_GENERATION_STALE");
  }
}

async function agentHolderMachineId(
  executor: DatabaseExecutor,
  agentId: string,
): Promise<string | null> {
  const [row] = await executor.select({ machineId: agents.machineId })
    .from(agents)
    .where(and(eq(agents.id, agentId), isNull(agents.deletedAt)))
    .limit(1);
  return row?.machineId ?? null;
}

async function isAgentHeldByTarget(executor: DatabaseExecutor, row: AgentMigrationRow): Promise<boolean> {
  return await agentHolderMachineId(executor, row.agentId) === row.targetMachineId;
}

async function finalizeAgentHolderProjection(
  executor: DatabaseExecutor,
  input: AgentMigrationRow,
  now: Date,
): Promise<void> {
  const migration = requireComputerTarget(input);
  const [updatedAgent] = await executor.update(agents)
    .set({
      machineId: migration.targetMachineId,
      sessionId: null,
      updatedAt: now,
      machineReleaseReason: null,
      machineReleasedAt: null,
    })
    .where(and(
      eq(agents.id, migration.agentId),
      eq(agents.machineId, migration.targetMachineId),
      isNull(agents.deletedAt),
    ))
    .returning({ id: agents.id });
  if (!updatedAgent) throw new Error("MIGRATION_SOURCE_MACHINE_MISMATCH");
}

async function finalizeRuntimeProfileProjection(
  executor: DatabaseExecutor,
  input: AgentMigrationRow,
  now: Date,
): Promise<void> {
  const migration = requireComputerTarget(input);
  const [profile] = await executor.select()
    .from(agentRuntimeProfiles)
    .where(eq(agentRuntimeProfiles.agentId, migration.agentId))
    .limit(1);
  if (!profile) return;
  const [updatedProfile] = await executor.update(agentRuntimeProfiles)
    .set({
      machineId: migration.targetMachineId,
      baselineMachineId: migration.targetMachineId,
      baselineRuntimeProfileFingerprint: profile.pendingAfterRuntimeProfileFingerprint ?? profile.runtimeProfileFingerprint,
      baselineRuntime: profile.pendingAfterRuntime ?? profile.runtime,
      baselineModel: profile.pendingAfterModel ?? profile.model,
      baselineReasoningEffort: profile.pendingAfterReasoningEffort ?? profile.reasoningEffort,
      baselineExecutionMode: profile.pendingAfterExecutionMode ?? profile.executionMode,
      baselineDaemonVersion: profile.pendingAfterDaemonVersion ?? profile.daemonVersion,
      sessionRefLabel: null,
      sessionRefPath: null,
      sessionRefMachineId: null,
      sessionRefRuntime: null,
      sessionRefReachable: null,
      sessionRefReason: null,
      migrationStatus: "stable",
      pendingKind: null,
      pendingKey: null,
      pendingBeforeRuntimeProfileFingerprint: null,
      pendingAfterRuntimeProfileFingerprint: null,
      pendingBeforeMachineId: null,
      pendingAfterMachineId: null,
      pendingBeforeRuntime: null,
      pendingAfterRuntime: null,
      pendingBeforeModel: null,
      pendingAfterModel: null,
      pendingBeforeReasoningEffort: null,
      pendingAfterReasoningEffort: null,
      pendingBeforeExecutionMode: null,
      pendingAfterExecutionMode: null,
      pendingBeforeDaemonVersion: null,
      pendingAfterDaemonVersion: null,
      pendingPreviousSessionLabel: null,
      pendingPreviousSessionPath: null,
      pendingPreviousSessionMachineId: null,
      pendingPreviousSessionRuntime: null,
      pendingPreviousSessionReachable: null,
      pendingPreviousSessionReason: null,
      pendingReleaseNotesUrl: null,
      migrationDeliveredAt: null,
      migrationDeliveredLaunchId: null,
      migratingSince: null,
      lastMigrationNudgeAt: null,
      migrationNudgeCount: 0,
      migrationHandledAt: now,
      migrationHandledLaunchId: null,
      revision: profile.revision + 1,
      updatedAt: now,
    })
    .where(and(
      eq(agentRuntimeProfiles.agentId, migration.agentId),
      eq(agentRuntimeProfiles.revision, profile.revision),
    ))
    .returning({ agentId: agentRuntimeProfiles.agentId });
  if (!updatedProfile) throw new Error("MIGRATION_CONCURRENT_UPDATE");
}

export function createAgentMigrationLifecycleEvent(input: {
  migration: AgentMigrationRow;
  occurredAt?: Date | string;
}): AgentLifecycleEvent {
  const { migration } = input;
  const eventType = "migration_aborted";
  return createAgentLifecycleEvent({
    serverId: migration.serverId,
    agentId: migration.agentId,
    // A flipped hosted migration has no target machine; the event then names none.
    machineId: migration.flippedAt ? migration.targetMachineId ?? undefined : migration.sourceMachineId,
    eventType,
    actor: "server",
    source: "server",
    reason: "migration_abort",
    correlationId: `agent_migration:${migration.supportRef}`,
    idempotencyKey: `agent_migration:${migration.supportRef}:${eventType}:${migration.revision}`,
    occurredAt: input.occurredAt,
    attrs: {
      migration_ref: migration.supportRef,
      migration_state: migration.state,
      source_machine_id: migration.sourceMachineId,
      target_machine_id: migration.targetMachineId,
    },
  });
}

function deadlineForState(row: Pick<AgentMigrationRow, "state" | "prepDeadlineAt" | "transferDeadlineAt" | "arrivalDeadlineAt">): {
  deadline: Date;
  reason: Extract<ZenMigratingDeliveryDecision, { action: "deadline-expired" }>["reason"];
} {
  if (row.state === "provisioning" || row.state === "prep") return { deadline: row.prepDeadlineAt, reason: "prep-deadline" };
  if (row.state === "arriving") {
    return { deadline: row.arrivalDeadlineAt, reason: "arrival-deadline" };
  }
  if (row.state === "starting") throw new Error("MIGRATION_STARTING_HAS_NO_DEADLINE");
  return { deadline: row.transferDeadlineAt, reason: "transfer-deadline" };
}

export function planZenMigratingDelivery(input: {
  migration: Pick<AgentMigrationRow, "state" | "prepDeadlineAt" | "transferDeadlineAt" | "arrivalDeadlineAt">
    & Partial<Pick<AgentMigrationRow, "targetKind">> & AgentMigrationPrecopyWindow | null;
  now?: Date;
}): ZenMigratingDeliveryDecision {
  if (!input.migration || !isActiveState(input.migration.state)) {
    return { action: "deliver", reason: "no-active-migration" };
  }
  if (input.migration.state === "starting") {
    return { action: "deliver", reason: "target-starting" };
  }
  // After the switch to hosted the agent is external: messages go to the
  // provider, which holds them until the workspace import lands. No Computer
  // arrival deadline applies; the hosted completion path watches this state.
  if (input.migration.state === "arriving" && input.migration.targetKind === "hosted") {
    return { action: "deliver", reason: "hosted-provider-holds" };
  }
  const now = input.now ?? currentDate();
  const { deadline, reason } = deadlineForState(input.migration);
  if (now.getTime() > deadline.getTime()) {
    return { action: "deadline-expired", reason };
  }
  if (agentMigrationPrecopyDelivers(input.migration, now)) {
    return { action: "deliver", reason: "precopy" };
  }
  return { action: "queue", reason: "zen-migrating" };
}

type AgentMigrationPrecopyWindow = Partial<Pick<AgentMigrationRow, "precopyDeadlineAt" | "precopyStartedAt" | "precopyEndedAt" | "sourceQuiescedAt">>;
type AgentMigrationPrecopyTimes = Partial<Pick<AgentMigrationRow, "precopyDeadlineAt" | "precopyStartedAt" | "precopyEndedAt">>;

/**
 * Two-pass move (§00.7, Tenny: messages keep reaching the agent during pass 1;
 * they queue from the drain): true while the migration offered precopy, is
 * still in provisioning/prep, and pass 1 has not ended (no precopy end, no
 * source quiesce, before precopyDeadlineAt). A single-pass migration never
 * delivers here, exactly as before.
 */
export function agentMigrationPrecopyDelivers(
  migration: Pick<AgentMigrationRow, "state"> & AgentMigrationPrecopyWindow,
  now: Date,
): boolean {
  if (migration.state !== "provisioning" && migration.state !== "prep") return false;
  if (!migration.precopyDeadlineAt || migration.precopyEndedAt || migration.sourceQuiescedAt) return false;
  const beginBy = agentMigrationPrecopyBeginTimedOutAt(migration);
  if (beginBy && now.getTime() >= beginBy.getTime()) return false;
  return now.getTime() < migration.precopyDeadlineAt.getTime();
}

/**
 * Begin timeout (#wg-agent-migration:#32 PLAN-twopass PR 3, Tenny on #17739):
 * a source must call /precopy/begin within the ordinary prep window from the
 * start (start + DEFAULT_PREP_DEADLINE_MS; the start is precopyDeadlineAt −
 * the budget). Past it, with no begin, pass 1 is over: the gate closes at
 * once (agentMigrationPrecopyDelivers), the remediation worker ends the window
 * (closeAgentMigrationPrecopyBeginTimeout) and a late begin is CLOSED. Null
 * when it no longer applies: single pass, or the source has begun.
 */
export function agentMigrationPrecopyBeginTimedOutAt(
  migration: AgentMigrationPrecopyWindow,
): Date | null {
  if (!migration.precopyDeadlineAt || migration.precopyStartedAt) return null;
  return new Date(migration.precopyDeadlineAt.getTime() - AGENT_MIGRATION_PRECOPY_BUDGET_MS + DEFAULT_PREP_DEADLINE_MS);
}

/**
 * When messages to the agent start queuing for this move: the start of its
 * downtime (#wg-agent-migration:#32 §00.3, Tenny: from the queue's start to
 * the agent starting on the target). A single-pass move queues from its
 * creation: planZenMigratingDelivery queues in every active state before
 * `starting` (provisioning and prep included), and a row is created active. A
 * two-pass move delivers during pass 1 (agentMigrationPrecopyDelivers), so
 * its queue starts at the earliest of the precopy end, the source quiesce,
 * the precopy deadline and, while the source has not begun, the begin timeout. The tests "the queue starts at creation ..." and
 * "a two-pass move queues from ..." pin this to the gate.
 */
export function agentMigrationQueueStartedAt(
  row: Pick<AgentMigrationRow, "createdAt"> & AgentMigrationPrecopyWindow,
): Date {
  if (!row.precopyDeadlineAt) return row.createdAt;
  const ends = [row.precopyEndedAt, row.sourceQuiescedAt, row.precopyDeadlineAt, agentMigrationPrecopyBeginTimedOutAt(row)]
    .filter((at): at is Date => at instanceof Date)
    .map((at) => at.getTime());
  return new Date(Math.max(row.createdAt.getTime(), Math.min(...ends)));
}

async function abortElapsedDeadlineMigration(
  migration: AgentMigrationRow,
  deadlineReason: Extract<ZenMigratingDeliveryDecision, { action: "deadline-expired" }>["reason"],
  now: Date,
  executor: DatabaseExecutor,
): Promise<AgentMigrationRow | null> {
  return await executor.transaction(async (tx) => {
    const aborted = await abortElapsedDeadlineMigrationRow(migration, deadlineReason, now, tx);
    if (!aborted) return null;
    // Tell the agent, best-effort: a missing receipt surface (legacy rows) must
    // never keep an expired migration active. The savepoint keeps a receipt
    // failure from rolling back the abort itself.
    try {
      await tx.transaction(async (savepoint) => {
        await enqueueAgentMigrationAbortedReceipt(savepoint, aborted, now);
      });
    } catch (error) {
      console.warn(`[AgentMigration] Aborted receipt skipped for ${aborted.id}:`, error instanceof Error ? error.message : error);
    }
    return aborted;
  });
}

/** The columns the deadline sweep writes when it aborts `migration`; reads project the same values without writing. */
function elapsedDeadlineAbortValues(
  migration: Pick<AgentMigrationRow, "revision">,
  deadlineReason: Extract<ZenMigratingDeliveryDecision, { action: "deadline-expired" }>["reason"],
  now: Date,
) {
  return {
    state: "aborted",
    abortReason: deadlineReason,
    abortedAt: now,
    transportTeardownAt: now,
    revision: migration.revision + 1,
    updatedAt: now,
  } as const satisfies Partial<AgentMigrationRow>;
}

async function abortElapsedDeadlineMigrationRow(
  migration: AgentMigrationRow,
  deadlineReason: Extract<ZenMigratingDeliveryDecision, { action: "deadline-expired" }>["reason"],
  now: Date,
  executor: DatabaseExecutor,
): Promise<AgentMigrationRow | null> {
  const [updated] = await executor.update(agentMigrations)
    .set(elapsedDeadlineAbortValues(migration, deadlineReason, now))
    .where(and(
      eq(agentMigrations.id, migration.id),
      eq(agentMigrations.revision, migration.revision),
      inArray(agentMigrations.state, [...TRANSFER_ACTIVE_AGENT_MIGRATION_STATES]),
    ))
    .returning();
  return updated ?? null;
}

/**
 * The only writer of deadline aborts. Reads (the delivery gate, the status API)
 * never write: they treat an expired row as not gating and report it as aborted
 * until this sweep persists the abort. The remediation worker calls this every
 * tick to abort one expired pre-start row. `starting` is excluded: it has no
 * deadline and is handled by auto-start remediation (see
 * AGENT_MIGRATION_ORPHANED_ARRIVAL_GRACE_MS).
 */
export async function sweepElapsedAgentMigrationDeadline(input: {
  now?: Date;
} = {}): Promise<AgentMigrationRow | null> {
  const db = getDb();
  const now = input.now ?? currentDate();
  return await db.transaction(async (tx) => {
    const [candidate] = await tx.select()
      .from(agentMigrations)
      .where(or(
        and(
          inArray(agentMigrations.state, ["provisioning", "prep"]),
          lt(agentMigrations.prepDeadlineAt, now),
        ),
        and(
          inArray(agentMigrations.state, ["ready", "in_transit"]),
          lt(agentMigrations.transferDeadlineAt, now),
        ),
        and(
          eq(agentMigrations.state, "arriving"),
          eq(agentMigrations.targetKind, "computer"),
          lt(agentMigrations.arrivalDeadlineAt, now),
        ),
      ))
      .orderBy(asc(agentMigrations.updatedAt))
      .for("update", { skipLocked: true })
      .limit(1);
    if (!candidate) return null;
    const decision = planZenMigratingDelivery({ migration: candidate, now });
    if (decision.action !== "deadline-expired") return null;
    return await abortElapsedDeadlineMigration(candidate, decision.reason, now, tx);
  });
}

/**
 * The agent's non-terminal migration as of `now`, without writing. A row whose
 * deadline has elapsed is returned as the deadline sweep will persist it
 * (`aborted`), so readers see the same answer before and after the sweep runs.
 */
async function readActiveAgentMigration(
  db: DatabaseExecutor,
  agentId: string,
  now: Date,
): Promise<{ active: AgentMigrationRow | null; expired: AgentMigrationRow | null }> {
  const [row] = await db.select()
    .from(agentMigrations)
    .where(and(
      eq(agentMigrations.agentId, agentId),
      inArray(agentMigrations.state, [...ACTIVE_AGENT_MIGRATION_STATES]),
    ))
    .limit(1);
  if (!row) return { active: null, expired: null };
  const decision = planZenMigratingDelivery({ migration: row, now });
  if (decision.action === "deadline-expired") {
    return { active: null, expired: { ...row, ...elapsedDeadlineAbortValues(row, decision.reason, now) } };
  }
  return { active: row, expired: null };
}

/**
 * Delivery gate. Pure read: a migration past its deadline no longer gates, so
 * delivery proceeds to wherever the agent row points (the source before the
 * flip, the target after it) exactly as it would after the abort. The abort
 * itself is left to sweepElapsedAgentMigrationDeadline.
 */
export async function getAgentMigrationGateStatus(
  agentId: string,
  executor?: DatabaseExecutor,
  now: Date = currentDate(),
): Promise<AgentMigrationGateStatus> {
  if (!executor && !isDatabaseInitialized()) return { migration: null };
  const { active } = await readActiveAgentMigration(executor ?? getDb(), agentId, now);
  return { migration: active };
}

/**
 * getAgentMigrationGateStatus for several agents in one query: whether each
 * agent has an active migration (at most one per agent, by the partial unique
 * index) that still gates delivery.
 */
export async function getAgentMigrationGateActive(
  agentIds: readonly string[],
  executor?: DatabaseExecutor,
  now: Date = currentDate(),
): Promise<Map<string, boolean>> {
  return await readAgentMigrationGates(agentIds, executor, now, false);
}

/**
 * Whether an active migration holds each agent's deliveries (the wake gate,
 * `zen_migrating`): getAgentMigrationGateActive, except while a two-pass move
 * is in pass 1 (agentMigrationPrecopyDelivers), when messages still reach the
 * agent. Only delivery reads this; "has an active migration" stays
 * getAgentMigrationGateActive / getActiveAgentMigration.
 */
export async function getAgentMigrationDeliveryGates(
  agentIds: readonly string[],
  executor?: DatabaseExecutor,
  now: Date = currentDate(),
): Promise<Map<string, boolean>> {
  return await readAgentMigrationGates(agentIds, executor, now, true);
}

/** getAgentMigrationDeliveryGates for one agent. */
export async function getAgentMigrationDeliveryGated(
  agentId: string,
  executor?: DatabaseExecutor,
  now: Date = currentDate(),
): Promise<boolean> {
  const { migration } = await getAgentMigrationGateStatus(agentId, executor, now);
  return Boolean(migration) && !agentMigrationPrecopyDelivers(migration!, now);
}

async function readAgentMigrationGates(
  agentIds: readonly string[],
  executor: DatabaseExecutor | undefined,
  now: Date,
  precopyDelivers: boolean,
): Promise<Map<string, boolean>> {
  const gated = new Map(agentIds.map((id) => [id, false]));
  if (agentIds.length === 0 || (!executor && !isDatabaseInitialized())) return gated;
  const rows = await withDbTraceAttributes(
    { db_callsite: "agent_migrations.gate_active" },
    () => (executor ?? getDb()).select()
      .from(agentMigrations)
      .where(and(
        inArray(agentMigrations.agentId, [...agentIds]),
        inArray(agentMigrations.state, [...ACTIVE_AGENT_MIGRATION_STATES]),
      )),
  );
  for (const row of rows) {
    if (planZenMigratingDelivery({ migration: row, now }).action === "deadline-expired") continue;
    if (precopyDelivers && agentMigrationPrecopyDelivers(row, now)) continue;
    gated.set(row.agentId, true);
  }
  return gated;
}

export async function getActiveAgentMigration(
  agentId: string,
  executor?: DatabaseExecutor,
  now: Date = currentDate(),
): Promise<AgentMigrationRow | null> {
  return (await getAgentMigrationGateStatus(agentId, executor, now)).migration;
}

export async function getLatestAgentMigration(
  agentId: string,
  executor?: DatabaseExecutor,
  now: Date = currentDate(),
): Promise<AgentMigrationRow | null> {
  const db = executor ?? getDb();
  const { active, expired } = await readActiveAgentMigration(db, agentId, now);
  if (active) return active;
  if (expired) return expired;
  const [row] = await db.select()
    .from(agentMigrations)
    .where(eq(agentMigrations.agentId, agentId))
    .orderBy(desc(agentMigrations.updatedAt), desc(agentMigrations.createdAt), desc(agentMigrations.id))
    .limit(1);
  return row ?? null;
}

/**
 * How much of the bundle the target Computer has downloaded, for the owner's progress view. Only while the target
 * downloads (`ready`, upload complete) or unpacks (`in_transit`); null otherwise, for hosted targets, and before the
 * control manifest exists. Counts target receipts of the current transport generation, so a resent lease starts over.
 */
export async function getAgentMigrationTransferProgress(
  row: AgentMigrationRow,
  executor?: DatabaseExecutor,
): Promise<AgentMigrationTransferProgress | null> {
  if (row.targetKind !== "computer" || (row.state !== "ready" && row.state !== "in_transit")) return null;
  const bundle = row.transportControlManifest?.bundle;
  if (!bundle || !row.transportGeneration) return null;
  const db = executor ?? getDb();
  const [received] = await db.select({
    chunks: sql<number>`count(*)::int`,
    bytes: sql<string>`coalesce(sum(${agentMigrationChunkReceipts.sizeBytes}), 0)::text`,
  })
    .from(agentMigrationChunkReceipts)
    .where(and(
      eq(agentMigrationChunkReceipts.migrationId, row.id),
      eq(agentMigrationChunkReceipts.transportGeneration, row.transportGeneration),
      sql`${agentMigrationChunkReceipts.targetReceiptAt} IS NOT NULL`,
    ));
  return {
    receivedBytes: Math.min(Number(received?.bytes ?? 0), bundle.totalBytes),
    totalBytes: bundle.totalBytes,
    receivedChunks: Math.min(received?.chunks ?? 0, bundle.chunks.length),
    totalChunks: bundle.chunks.length,
  };
}

/**
 * Task #93 line C lock acquisition for a human-initiated migration write, taken first in that write's transaction.
 *
 * Order, compatible with transitionMemberRole and owner promotion (`servers` FOR UPDATE, then member rows) and with the
 * migration writers in this file, which all write `agents` before `agent_migrations`:
 *   1. `servers` row FOR SHARE. Every migration write inserts rows whose foreign key references `servers`, which takes a
 *      key-share lock at insert time. Without this lock first, a role transition holding `servers` and waiting on the
 *      actor's member row deadlocks with this write holding that row and waiting on `servers`.
 *   2. The actor's `server_members` row FOR SHARE. A missing row throws ServerMembershipRevokedError before any write.
 *   3. The Agent row FOR UPDATE, then the capability-or-creator decision on the locked role and creator.
 * The caller's resource rows (`machines`, `agent_migrations`) come after.
 */
export async function lockAgentMigrationActorAuthority(
  executor: DatabaseExecutor,
  agentId: string,
  fence: AgentMigrationActorFence,
): Promise<ServerRole> {
  await executor.execute(sql`
    SELECT id
    FROM servers
    WHERE id = ${fence.serverId}
    FOR SHARE
  `);
  const role = await lockActorMembershipRow(executor, fence.serverId, fence.userId, "share");
  const [agent] = await executor
    .select({ serverId: agents.serverId, creatorType: agents.creatorType, creatorId: agents.creatorId, assistantOwnerUserId: agents.assistantOwnerUserId })
    .from(agents)
    .where(and(eq(agents.id, agentId), isNull(agents.deletedAt)))
    .for("update");
  if (!agent || agent.serverId !== fence.serverId) throw new FencedAuthorizationDeniedError("not_found");
  if (!userCanActOnAgentResource(role, fence.userId, agent, fence.capability)) {
    throw new FencedAuthorizationDeniedError("forbidden");
  }
  return role;
}

async function insertAgentMigration(
  input: BeginAgentMigrationInput,
  executor: DatabaseExecutor,
  supportRefFactory: () => string = createMigrationSupportRef,
): Promise<AgentMigrationRow> {
  if (input.actorFence) await lockAgentMigrationActorAuthority(executor, input.agentId, input.actorFence);
  const now = input.now ?? currentDate();
  // Two-pass: pass 1 runs first, with the agent working; everything after it
  // keeps today's windows, shifted by the pass-1 budget.
  const precopy = input.precopy === true && input.sourceDrainsBeforeStop === true && !input.hostedTarget;
  const precopyDeadlineAt = precopy ? addMs(now, AGENT_MIGRATION_PRECOPY_BUDGET_MS) : null;
  const precopyMs = precopy ? AGENT_MIGRATION_PRECOPY_BUDGET_MS : 0;
  const transferDeadlineAt = addMs(now, precopyMs + (input.transferDeadlineMs ?? DEFAULT_TRANSFER_DEADLINE_MS));
  const deadlines: AgentMigrationDeadlines = {
    prepDeadlineAt: addMs(
      now,
      precopyMs + (input.prepDeadlineMs ?? DEFAULT_PREP_DEADLINE_MS) + (input.sourceDrainsBeforeStop ? AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS : 0),
    ),
    transferDeadlineAt,
    arrivalDeadlineAt: addMs(transferDeadlineAt, input.arrivalDeadlineMs ?? DEFAULT_ARRIVAL_DEADLINE_MS),
  };

  const [agent] = await executor.select()
    .from(agents)
    .where(and(eq(agents.id, input.agentId), isNull(agents.deletedAt)))
    .limit(1);
  if (!agent) throw new Error("AGENT_NOT_FOUND");
  if (!agent.machineId) throw new Error("AGENT_HAS_NO_SOURCE_MACHINE");

  // Lock the machine rows in a stable order so migration creation serializes
  // with Computer deletion after terminal history becomes FK-independent. A
  // hosted target has no machine row; only the source is locked.
  const machineIds = input.hostedTarget ? [agent.machineId] : [agent.machineId, input.targetMachineId];
  const migrationMachines = await executor.select()
    .from(machines)
    .where(and(
      eq(machines.serverId, agent.serverId),
      inArray(machines.id, machineIds),
    ))
    .orderBy(asc(machines.id))
    .for("update");
  const sourceMachine = migrationMachines.find((machine) => machine.id === agent.machineId);
  if (!sourceMachine) throw new Error("AGENT_HAS_NO_SOURCE_MACHINE");
  if (input.agentRetry && input.batch) throw new Error("MIGRATION_RETRY_AND_BATCH_EXCLUSIVE");
  if (input.agentRetry) {
    await lockAndCheckAgentMigrationRetry(executor, {
      agentId: agent.id,
      agentMachineId: agent.machineId,
      retryOfMigrationId: input.agentRetry.retryOfMigrationId,
      targetMachineId: input.targetMachineId ?? null,
      now,
    });
  }
  let target: { kind: "computer"; machineId: string; name: string } | { kind: "hosted" };
  if (input.hostedTarget) {
    target = { kind: "hosted" };
  } else {
    const targetMachine = migrationMachines.find((machine) => machine.id === input.targetMachineId);
    if (!targetMachine || targetMachine.serverId !== agent.serverId) {
      throw new Error("TARGET_MACHINE_NOT_IN_AGENT_SERVER");
    }
    if (targetMachine.id === agent.machineId) {
      throw new Error("TARGET_MACHINE_MATCHES_SOURCE");
    }
    target = { kind: "computer", machineId: targetMachine.id, name: targetMachine.name };
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const [row] = await insertAgentMigrationRow(executor, {
        serverId: agent.serverId,
        agentId: agent.id,
        sourceMachineId: agent.machineId,
        targetKind: target.kind,
        targetMachineId: target.kind === "computer" ? target.machineId : null,
        sourceMachineNameSnapshot: sourceMachine.name,
        targetMachineNameSnapshot: target.kind === "computer" ? target.name : null,
        receiptChannelId: null,
        supportRef: supportRefFactory(),
        contractVersion: 2,
        // grant_key is NOT NULL UNIQUE but no longer read; the schema migration (phase C) drops it.
        grantKey: `agent_migration:${randomUUID()}`,
        initiatedByUserId: input.initiatedByUserId ?? null,
        retryOfMigrationId: input.agentRetry?.retryOfMigrationId ?? null,
        triggeredByAgentId: input.agentRetry?.triggeredByAgentId ?? input.batch?.triggeredByAgentId ?? null,
        batchId: input.batch?.batchId ?? null,
        userIgnoreAdditions: input.leaveOut ?? null,
        prepDeadlineAt: deadlines.prepDeadlineAt,
        transferDeadlineAt: deadlines.transferDeadlineAt,
        arrivalDeadlineAt: deadlines.arrivalDeadlineAt,
        precopyDeadlineAt,
        transportBundleEncryption: decideAgentMigrationBundleEncryption({
          hostedTarget: target.kind === "hosted",
          sourceCapable: input.bundleEncryption?.sourceCapable === true,
          targetCapable: input.bundleEncryption?.targetCapable === true,
          flagOn: input.bundleEncryption?.flagOn === true,
          flagUnavailable: input.bundleEncryption?.flagUnavailable === true,
        }),
        createdAt: now,
        updatedAt: now,
      });
    if (row) {
      const receiptChannelId = randomUUID();
      await executor.insert(channels).values({
        id: receiptChannelId,
        serverId: row.serverId,
        name: `migration-receipt-${row.supportRef}`,
        description: "Private migration completion receipt",
        type: "dm",
        createdAt: now,
      });
      // read-position: new conversation, no history before this join (no row = position 0)
      await executor.insert(channelAgents).values({
        channelId: receiptChannelId,
        agentId: row.agentId,
        addedAt: now,
      });
      const [withReceiptSurface] = await executor.update(agentMigrations)
        .set({ receiptChannelId })
        .where(and(
          eq(agentMigrations.id, row.id),
          isNull(agentMigrations.receiptChannelId),
        ))
        .returning();
      if (!withReceiptSurface) throw new Error("MIGRATION_RECEIPT_SURFACE_CREATE_FAILED");
      await executor.insert(agentMigrationReceiptChannels).values({
        channelId: receiptChannelId,
        migrationId: row.id,
        serverId: row.serverId,
        agentId: row.agentId,
        createdAt: now,
      });
      if (input.hostedTarget) {
        await executor.insert(agentMigrationHostedTargets).values({
          migrationId: row.id,
          provider: input.hostedTarget.provider,
          hostedModel: input.hostedTarget.hostedModel,
          importLimits: input.hostedTarget.importLimits,
          createdAt: now,
          updatedAt: now,
        });
      }
      return withReceiptSurface;
    }
  }
  throw new Error("MIGRATION_SUPPORT_REF_COLLISION_RETRY_EXHAUSTED");
}

/**
 * One insert of a new migration row (a support-ref collision answers no row,
 * and the caller tries another ref). A second retry of the same migration
 * violates idx_agent_migrations_retry_of: answered as ALREADY_RETRIED.
 */
async function insertAgentMigrationRow(
  executor: DatabaseExecutor,
  values: typeof agentMigrations.$inferInsert,
): Promise<AgentMigrationRow[]> {
  try {
    return await executor.insert(agentMigrations)
      .values(values)
      .onConflictDoNothing({ target: agentMigrations.supportRef })
      .returning();
  } catch (err) {
    if (values.retryOfMigrationId && isAgentMigrationRetryUniqueViolation(err)) {
      throw new AgentMigrationRetryRefusedError("ALREADY_RETRIED");
    }
    throw err;
  }
}

/**
 * Reconciler step 14 (Q-H): until when the source may wait for its agent to
 * be quiet before it stops it: whatever the prep window has beyond the
 * ordinary one (a source that drains got AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS
 * more at creation), so after the wait the source still has the ordinary
 * window to stop the agent and report the quiesce, as before. Null once the
 * source has quiesced, or for a migration without that room: the source
 * stops at once.
 */
export function sourceDrainUntil(
  migration: Pick<AgentMigrationRow, "prepDeadlineAt" | "createdAt" | "sourceQuiescedAt">
    & Partial<Pick<AgentMigrationRow, "precopyEndedAt">>,
): Date | null {
  if (migration.sourceQuiescedAt) return null;
  let untilMs = migration.prepDeadlineAt.getTime() - DEFAULT_PREP_DEADLINE_MS;
  // Two-pass (§C6): the drain starts when pass 1 ends, not at creation, and
  // gets the drain cap from there (recordAgentMigrationPrecopyEnd also pulls
  // the prep deadline in to match, so this is normally the same instant).
  if (migration.precopyEndedAt) {
    untilMs = Math.min(untilMs, migration.precopyEndedAt.getTime() + AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS);
  }
  return untilMs > migration.createdAt.getTime() ? new Date(untilMs) : null;
}

/**
 * The `userIgnoreAdditions` of a migration's source lease: the paths its
 * starter chose to leave out, with the starter's name as it reads now (the
 * comment line the source writes above them). Null when none were chosen.
 * Every source lease send (start, re-provision, reconnect) adds it
 * (AgentOrchestrator.sendAgentMigrationTransportLease); the source counts
 * lines its file already has as already present.
 */
export async function sourceLeaseUserIgnoreAdditions(migrationId: string): Promise<AgentMigrationUserIgnoreAdditions | null> {
  const [row] = await getDb()
    .select({ leaveOut: agentMigrations.userIgnoreAdditions, name: users.name, displayName: users.displayName })
    .from(agentMigrations)
    .leftJoin(users, eq(users.id, agentMigrations.initiatedByUserId))
    .where(eq(agentMigrations.id, migrationId))
    .limit(1);
  if (!row?.leaveOut || row.leaveOut.paths.length === 0) return null;
  return {
    paths: row.leaveOut.paths,
    addedBy: row.displayName?.trim() || row.name || "",
    addedAt: row.leaveOut.addedAt,
  };
}

function buildTransportLeaseDelivery(input: {
  migration: AgentMigrationRow;
  role: "source" | "target";
  token: string;
}): AgentMigrationTransportLeaseDelivery {
  const { role, token } = input;
  const drainUntil = role === "source" ? sourceDrainUntil(input.migration) : null;
  // Only a Computer target has a daemon to lease to. The source lease names
  // the target by its control identity, which for hosted is not a machine.
  const migration = role === "target" ? requireComputerTarget(input.migration) : input.migration;
  if (
    !migration.transportSessionId
    || !migration.transportExpiresAt
    || !migration.transportMaxBytes
    || !migration.transportGeneration
    || !migration.transportLeaseId
    || migration.transportExpectedMigrationRevision === null
  ) {
    throw new Error("MIGRATION_TRANSPORT_NOT_PROVISIONED");
  }
  return {
    machineId: role === "source" ? migration.sourceMachineId : requireComputerTarget(migration).targetMachineId,
    role,
    message: {
      type: "machine:migration_transport:lease",
      agentId: migration.agentId,
      migrationId: migration.id,
      migrationRef: migration.supportRef,
      migrationGeneration: agentMigrationGeneration(migration),
      sessionId: migration.transportSessionId,
      role,
      provider: "object_store",
      transferKind: transferKindForRole(role),
      leaseSource: "server",
      bearerToken: token,
      expiresAt: migration.transportExpiresAt.toISOString(),
      maxBytes: migration.transportMaxBytes,
      controlUrl: `/internal/computer/agent-migrations/by-id/${encodeURIComponent(migration.id)}/resumable`,
      leaseId: migration.transportLeaseId,
      transportGeneration: migration.transportGeneration,
      sourceMachineId: migration.sourceMachineId,
      targetMachineId: migrationTargetControlIdentity(migration),
      expectedMigrationRevision: migration.transportExpectedMigrationRevision,
      ...(drainUntil ? { sourceDrainUntil: drainUntil.toISOString() } : {}),
      // Both roles, from the row's decision only (§6.1): the source waits for
      // the target's key and seals, the target makes one and refuses plaintext.
      ...(agentMigrationBundleEncrypted(migration) ? { bundleEncryption: { scheme: AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME } } : {}),
      // Both roles; AgentOrchestrator drops it for a Computer that does not
      // advertise its role's precopy capability (now).
      ...(migration.precopyDeadlineAt
        ? {
          precopy: {
            deadlineAt: migration.precopyDeadlineAt.toISOString(),
            ...(migration.precopyEndedAt ? { endedAt: migration.precopyEndedAt.toISOString() } : {}),
          },
        }
        : {}),
    },
  };
}

async function insertAgentMigrationProvisioning(
  input: BeginAgentMigrationProvisioningInput,
  executor: DatabaseExecutor,
): Promise<AgentMigrationReprovisionResult> {
  const now = input.now ?? currentDate();
  const transportSessionId = input.transportSessionId ?? randomUUID();
  const transportGeneration = `agent_migration_transport:${randomUUID()}`;
  const sourceToken = createTransportToken();
  const targetToken = createTransportToken();
  const row = await insertAgentMigration(input, executor);
  const [updated] = await executor.update(agentMigrations)
    .set({
      state: "provisioning",
      transportSessionId,
      transportProvider: input.transportProvider ?? "object_store",
      transportLeaseSource: "server",
      transportExpiresAt: addMs(now, input.transportLeaseMs ?? DEFAULT_AGENT_MIGRATION_TRANSPORT_LEASE_MS),
      transportMaxBytes: input.transportMaxBytes ?? DEFAULT_AGENT_MIGRATION_TRANSPORT_MAX_BYTES,
      // Informational only (phase C drops it); every migration uses AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES.
      transportMaxArchiveEntries: AGENT_MIGRATION_MAX_ARCHIVE_ENTRIES,
      sourceTransportTokenHash: sha256(sourceToken),
      targetTransportTokenHash: sha256(targetToken),
      transportProvisioningStartedAt: now,
      transportProtocol: AGENT_MIGRATION_RESUMABLE_PROTOCOL,
      transportGeneration,
      transportLeaseId: transportSessionId,
      transportExpectedMigrationRevision: row.revision + 1,
      revision: row.revision + 1,
      updatedAt: now,
    })
    .where(and(eq(agentMigrations.id, row.id), eq(agentMigrations.revision, row.revision)))
    .returning();
  if (!updated) throw new Error("MIGRATION_CONCURRENT_UPDATE");
  // Its bundle chunks are deleted from object storage once it ends (agentMigrationChunkCleanup.ts).
  await enqueueAgentMigrationChunkCleanup(executor, updated.id, now);
  return {
    migration: updated,
    source: buildTransportLeaseDelivery({ migration: updated, role: "source", token: sourceToken }),
    target: isComputerTargetMigration(updated)
      ? buildTransportLeaseDelivery({ migration: updated, role: "target", token: targetToken })
      : null,
  };
}

/** Minimum age of a transport lease before a reconnect may replace it (the first lease may still be in flight). */
export const AGENT_MIGRATION_LEASE_REPROVISION_MIN_AGE_MS = 30_000;

/**
 * A source or target daemon restarted before the flip and lost its in-memory
 * transfer run; the server only keeps token hashes, so the old lease cannot be
 * re-sent. Rotate to a new transport generation (fresh tokens, session, object
 * key, receipts scope) and hand both daemons new leases. Everything bound to
 * the old generation (control manifest, quiesce receipt, upload completion,
 * transfer summary) is reset so the source re-quiesces and re-uploads; a
 * still-running old run is rejected as stale and exits. Pre-flip only: after
 * the flip the target's step retry and orphaned-arrival remediation apply.
 */
export async function reprovisionAgentMigrationTransport(input: {
  migrationId: string;
  expectedTransportGeneration: string;
  provision: AgentMigrationObjectStoreTransferProvision;
  now?: Date;
}): Promise<AgentMigrationReprovisionResult | null> {
  const now = input.now ?? currentDate();
  return await getDb().transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .for("update")
      .limit(1);
    if (
      !row
      || (row.state !== "provisioning" && row.state !== "prep")
      || row.transportProtocol !== AGENT_MIGRATION_RESUMABLE_PROTOCOL
      || row.transportGeneration !== input.expectedTransportGeneration
      || (row.transportProvisioningStartedAt
        && now.getTime() - row.transportProvisioningStartedAt.getTime() < AGENT_MIGRATION_LEASE_REPROVISION_MIN_AGE_MS)
    ) {
      return null;
    }
    const sourceToken = createTransportToken();
    const targetToken = createTransportToken();
    const [updated] = await tx.update(agentMigrations)
      .set({
        transportSessionId: input.provision.sessionId,
        transportExpiresAt: addMs(now, input.provision.leaseMs),
        transportMaxBytes: input.provision.maxBytes,
        sourceTransportTokenHash: sha256(sourceToken),
        targetTransportTokenHash: sha256(targetToken),
        transportProvisioningStartedAt: now,
        transportGeneration: `agent_migration_transport:${randomUUID()}`,
        transportLeaseId: input.provision.sessionId,
        transportExpectedMigrationRevision: row.revision + 1,
        transportControlManifest: null,
        transportControlSha256: null,
        transportControlRegisteredAt: null,
        transportUploadCompletedAt: null,
        // Pass 1 belongs to the old generation too (§C5): its chunks stay
        // under that generation's receipts for the chunk cleanup.
        precopyControlManifest: null,
        precopyControlSha256: null,
        precopyUploadCompletedAt: null,
        precopyTargetStagedAt: null,
        // The decision stands (§6.1); the target's key was this generation's (§5.7).
        transportBundleEncryption: agentMigrationBundleEncryptionForNewGeneration(row.transportBundleEncryption),
        sourceQuiesceReceipt: null,
        sourceQuiescedAt: null,
        // A drain report belongs to the lost generation's wait.
        ...(isSourceDrainRecord(row.sourceBuildProgress) ? { sourceBuildProgress: null } : {}),
        transferSummary: null,
        revision: row.revision + 1,
        updatedAt: now,
      })
      .where(and(eq(agentMigrations.id, row.id), eq(agentMigrations.revision, row.revision)))
      .returning();
    if (!updated) return null;
    return {
      migration: updated,
      source: buildTransportLeaseDelivery({ migration: updated, role: "source", token: sourceToken }),
      target: isComputerTargetMigration(updated)
        ? buildTransportLeaseDelivery({ migration: updated, role: "target", token: targetToken })
        : null,
    };
  });
}

/**
 * The target daemon restarted before the flip. Its download is resumable from
 * the chunks already on its disk, and the upload may be complete, so keep the
 * transport generation and only re-issue the target's lease with a fresh token
 * (the old token is only stored hashed). Covers every pre-flip state, including
 * `ready`/`in_transit`. Bookkeeping only: no revision bump, so the source's
 * in-flight steps are unaffected.
 */
export async function reissueAgentMigrationTargetLease(input: {
  migrationId: string;
  expectedTransportGeneration: string;
  now?: Date;
}): Promise<AgentMigrationTransportLeaseDelivery | null> {
  const now = input.now ?? currentDate();
  return await getDb().transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .for("update")
      .limit(1);
    if (
      !row
      || !AGENT_MIGRATION_TARGET_LEASE_REISSUE_STATES.includes(row.state)
      || row.transportProtocol !== AGENT_MIGRATION_RESUMABLE_PROTOCOL
      || row.transportGeneration !== input.expectedTransportGeneration
      || !row.transportExpiresAt
      || row.transportExpiresAt.getTime() <= now.getTime()
      || (row.transportProvisioningStartedAt
        && now.getTime() - row.transportProvisioningStartedAt.getTime() < AGENT_MIGRATION_LEASE_REPROVISION_MIN_AGE_MS)
    ) {
      return null;
    }
    const targetToken = createTransportToken();
    const [updated] = await tx.update(agentMigrations)
      .set({ targetTransportTokenHash: sha256(targetToken), updatedAt: now })
      .where(and(
        eq(agentMigrations.id, row.id),
        eq(agentMigrations.revision, row.revision),
        eq(agentMigrations.transportGeneration, input.expectedTransportGeneration),
      ))
      .returning();
    if (!updated) return null;
    return buildTransportLeaseDelivery({ migration: updated, role: "target", token: targetToken });
  });
}

const AGENT_MIGRATION_TARGET_LEASE_REISSUE_STATES: readonly AgentMigrationRow["state"][] = [
  "provisioning",
  "prep",
  "ready",
  "in_transit",
];

/**
 * Whether a lost run on `role` may be recovered for this row right now; lets
 * callers skip provisioning an object-store session for ineligible rows.
 */
export function agentMigrationLostRunRecovery(
  row: AgentMigrationRow,
  role: "source" | "target",
  now: Date = currentDate(),
): "rotate_generation" | "reissue_target_lease" | null {
  if (row.transportProtocol !== AGENT_MIGRATION_RESUMABLE_PROTOCOL || !row.transportGeneration) return null;
  if (
    row.transportProvisioningStartedAt
    && now.getTime() - row.transportProvisioningStartedAt.getTime() < AGENT_MIGRATION_LEASE_REPROVISION_MIN_AGE_MS
  ) {
    return null;
  }
  if (role === "target") {
    return AGENT_MIGRATION_TARGET_LEASE_REISSUE_STATES.includes(row.state) ? "reissue_target_lease" : null;
  }
  // The source only matters until its upload completed (`ready`).
  return row.state === "provisioning" || row.state === "prep" ? "rotate_generation" : null;
}

/** Pre-flip resumable migrations in which this machine is the source or target. */
export async function listAgentMigrationsAwaitingTransportOnMachine(machineId: string): Promise<AgentMigrationRow[]> {
  return await getDb().select().from(agentMigrations)
    .where(and(
      inArray(agentMigrations.state, ["provisioning", "prep", "ready", "in_transit"]),
      eq(agentMigrations.transportProtocol, AGENT_MIGRATION_RESUMABLE_PROTOCOL),
      or(eq(agentMigrations.sourceMachineId, machineId), eq(agentMigrations.targetMachineId, machineId)),
    ));
}

export async function beginAgentMigrationProvisioning(
  input: BeginAgentMigrationProvisioningInput & { targetMachineId: string; hostedTarget?: undefined },
  executor: DatabaseExecutor = getDb(),
): Promise<AgentMigrationProvisioningResult> {
  const result = "transaction" in executor
    ? await executor.transaction(async (tx) => insertAgentMigrationProvisioning(input, tx))
    : await insertAgentMigrationProvisioning(input, executor);
  if (!result.target) throw new Error("MIGRATION_TARGET_NOT_COMPUTER");
  return { ...result, target: result.target };
}

/**
 * `POST /agents/:id/migrate` for an agent on no Computer (`machine_id` NULL:
 * unbound when its Computer was detached or revoked, by an account deletion
 * request, or after a failed move to the cloud), or on a Computer whose access
 * was revoked (`revokedSourceMachineId`, reconciler step 15 B15: it stays
 * bound, and the machine never connects again): there is nothing to stop and
 * nothing to bring over, so it is placed on the target at once, in one
 * transaction, with a fresh session. No `agent_migrations` row (that row
 * needs a source); the audit event `computer.agent_assigned` with
 * `via: "placed_without_source"` records who placed it where.
 *
 * Locks as a migration start does (lockAgentMigrationActorAuthority: the
 * actor's authority is re-checked on the locked agent row), then re-checks
 * under that lock that the agent is still on no Computer (or still on that
 * revoked one, still revoked) and has no active
 * migration, and that the target still takes agents (lockMachineTakingAgents,
 * MachineKeyRevokedError). The route has already run the target checks the
 * migration start runs (target in the server, online, runtime support).
 */
export type AgentPlacementWithoutSourceResult =
  | { placed: true; previousStatus: string }
  | { placed: false; code: "AGENT_SOURCE_MACHINE_CHANGED" | "MIGRATION_ALREADY_IN_PROGRESS" };

export async function placeAgentWithoutSource(
  input: {
    agentId: string;
    /** The revoked Computer the agent is still bound to; null or absent: the agent is on no Computer. */
    revokedSourceMachineId?: string | null;
    targetMachineId: string;
    actorFence: AgentMigrationActorFence;
    now?: Date;
  },
  executor: DatabaseExecutor = getDb(),
): Promise<AgentPlacementWithoutSourceResult> {
  const sourceMachineId = input.revokedSourceMachineId ?? null;
  const run = async (tx: DatabaseExecutor): Promise<AgentPlacementWithoutSourceResult> => {
    const actorRole = await lockAgentMigrationActorAuthority(tx, input.agentId, input.actorFence);
    const now = input.now ?? currentDate();
    const [agent] = await tx.select({ id: agents.id, machineId: agents.machineId, status: agents.status, assistantOwnerUserId: agents.assistantOwnerUserId })
      .from(agents)
      .where(and(eq(agents.id, input.agentId), isNull(agents.deletedAt)))
      .limit(1);
    if (!agent) throw new FencedAuthorizationDeniedError("not_found");
    // A personal assistant is never on a machine (agents_assistant_not_on_machine); the route refuses first.
    if (agent.assistantOwnerUserId) throw new AssistantCannotUseComputerError();
    // Placed (or moved) meanwhile: this request no longer describes the agent.
    if (agent.machineId !== sourceMachineId) return { placed: false, code: "AGENT_SOURCE_MACHINE_CHANGED" };
    // Its key is live again (adopted back): it can bring the agent over, so this is a migration again.
    if (sourceMachineId && !(await findAccessRevokedMachineIds(tx, [sourceMachineId])).has(sourceMachineId)) {
      return { placed: false, code: "AGENT_SOURCE_MACHINE_CHANGED" };
    }
    const [activeMigration] = await tx.select({ id: agentMigrations.id })
      .from(agentMigrations)
      .where(and(
        eq(agentMigrations.agentId, input.agentId),
        inArray(agentMigrations.state, [...ACTIVE_AGENT_MIGRATION_STATES]),
      ))
      .limit(1);
    if (activeMigration) return { placed: false, code: "MIGRATION_ALREADY_IN_PROGRESS" };
    // A RaftBench service agent is never bound to a Computer (as agentService.assignMachine refused).
    const [serviceBinding] = await tx.select({ agentId: raftbenchServiceAgents.agentId })
      .from(raftbenchServiceAgents)
      .where(eq(raftbenchServiceAgents.agentId, input.agentId))
      .limit(1);
    if (serviceBinding) throw new FencedAuthorizationDeniedError("forbidden");
    await lockMachineTakingAgents(tx, input.targetMachineId);
    const [target] = await tx.select({ userId: machines.userId })
      .from(machines)
      .where(eq(machines.id, input.targetMachineId))
      .limit(1);

    // A fresh session on the target; wakeable again: the unbind stopped it
    // (computerAgents.ts unbindAndStopAgents) "until its owner moves it".
    const [updated] = await tx.update(agents)
      .set({
        machineId: input.targetMachineId,
        sessionId: null,
        updatedAt: now,
        machineReleaseReason: null,
        machineReleasedAt: null,
        ...(agent.status === "stopped" ? { status: "inactive" as const } : {}),
      })
      .where(and(
        eq(agents.id, input.agentId),
        sourceMachineId ? eq(agents.machineId, sourceMachineId) : isNull(agents.machineId),
        isNull(agents.deletedAt),
      ))
      .returning({ id: agents.id });
    if (!updated) return { placed: false, code: "AGENT_SOURCE_MACHINE_CHANGED" };
    await revokeRunnerCredentialsOffMachine(tx, { agentIds: [input.agentId], machineId: input.targetMachineId, now });
    await recordIntegrationAuditEvent({
      serverId: input.actorFence.serverId,
      eventType: "computer.agent_assigned",
      outcome: "success",
      source: "web",
      actor: { type: "human", id: input.actorFence.userId },
      target: { type: "agent", id: input.agentId },
      metadata: {
        agentId: input.agentId,
        machineId: input.targetMachineId,
        previousMachineId: sourceMachineId,
        machineOwnerIsActor: target ? target.userId === input.actorFence.userId : null,
        via: "placed_without_source",
        ...serverAuditContextMetadata({ actorRole }),
      },
    }, tx);
    return { placed: true, previousStatus: agent.status };
  };
  return "transaction" in executor
    ? await executor.transaction(async (tx) => run(tx))
    : await run(executor);
}

/**
 * Start a migration to Raft hosted: the same source side as a Computer
 * migration (quiesce, bundle upload), with no target daemon. The server's
 * hosted importer takes it from `ready`.
 */
export async function beginHostedAgentMigrationProvisioning(
  input: BeginAgentMigrationProvisioningInput & { targetMachineId?: undefined; hostedTarget: AgentMigrationHostedTargetInput },
  executor: DatabaseExecutor = getDb(),
): Promise<HostedAgentMigrationProvisioningResult> {
  const withMaxBytes = { ...input, transportMaxBytes: input.transportMaxBytes ?? DEFAULT_HOSTED_AGENT_MIGRATION_TRANSPORT_MAX_BYTES };
  const result = "transaction" in executor
    ? await executor.transaction(async (tx) => insertAgentMigrationProvisioning(withMaxBytes, tx))
    : await insertAgentMigrationProvisioning(withMaxBytes, executor);
  return { migration: result.migration, source: result.source };
}

export async function markAgentMigrationTransportProvisionFailed(input: {
  migrationId: string;
  code?: string;
  message?: string | null;
  now?: Date;
}): Promise<AgentMigrationRow | null> {
  const db = getDb();
  const now = input.now ?? currentDate();
  const code = input.code ?? "MIGRATION_TRANSPORT_PROVISION_FAILED";
  return await db.transaction(async (tx) => {
    const [updated] = await tx.update(agentMigrations)
      .set({
        state: "failed",
        failureReason: code,
        transportProvisionFailedAt: now,
        transportTeardownAt: now,
        transportErrorCode: code,
        transportErrorMessage: input.message ?? null,
        revision: sql`${agentMigrations.revision} + 1`,
        updatedAt: now,
      })
      .where(and(eq(agentMigrations.id, input.migrationId), eq(agentMigrations.state, "provisioning")))
      .returning();
    if (!updated) return null;
    await enqueueAgentMigrationFailedReceipt(tx, updated, now);
    return updated;
  });
}

/**
 * A daemon that fails validating its own transfer summary reports the raw
 * `JS_ZodError` as a lost transport, which the UI shows as "connection lost".
 * Fields only the summary has identify it (Kirby, #wg-agent-migration:bd465449).
 */
const TRANSFER_SUMMARY_ONLY_FIELDS = /"(?:excludedIgnored|excludedRegenerable|includedFileCount|memoryMdPresent|notesPresent)"/;

export function agentMigrationTransportLostCode(input: {
  code: AgentMigrationTransportFailureCode;
  detailCode?: string | null;
  message?: string | null;
}): { failureReason: AgentMigrationTransportFailureCode; transportErrorCode: string } {
  if (input.detailCode === "JS_ZodError" && input.message && TRANSFER_SUMMARY_ONLY_FIELDS.test(input.message)) {
    return { failureReason: "MIGRATION_TRANSFER_SUMMARY_INVALID", transportErrorCode: "MIGRATION_TRANSFER_SUMMARY_INVALID" };
  }
  return { failureReason: input.code, transportErrorCode: input.detailCode ?? input.code };
}

export async function markAgentMigrationTransportLostForComputer(input: {
  migrationId: string;
  serverId: string;
  machineId: string;
  code?: AgentMigrationTransportFailureCode;
  /** Unfiltered daemon cause; `failureReason` stays within the known code set. */
  detailCode?: string | null;
  /** Transport generation of the reporting run (newer daemons); stale runs must not fail a re-provisioned migration. */
  transportGeneration?: string | null;
  message?: string | null;
  /**
   * Migration capabilities the reporting Computer advertises, when known. Used
   * only when it is the source: they pick the next step a size failure's
   * receipt offers (missing keeps the wording every version supports).
   */
  reporterMigrationCapabilities?: readonly string[] | null;
  now?: Date;
}): Promise<AgentMigrationRow> {
  const db = getDb();
  const now = input.now ?? currentDate();
  return await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations).where(eq(agentMigrations.id, input.migrationId)).limit(1);
    if (
      !row
      || row.serverId !== input.serverId
      || (row.sourceMachineId !== input.machineId && row.targetMachineId !== input.machineId)
    ) {
      throw new Error("MIGRATION_NOT_FOUND");
    }
    const { failureReason: code, transportErrorCode } = agentMigrationTransportLostCode({
      code: input.code ?? "MIGRATION_TRANSPORT_LOST",
      detailCode: input.detailCode,
      message: input.message,
    });
    if (row.state === "failed" && row.failureReason === code) {
      return row;
    }
    if (input.transportGeneration && row.transportGeneration && input.transportGeneration !== row.transportGeneration) {
      // A run from a replaced generation; the current generation is unaffected.
      return row;
    }
    if (!isTransferActiveState(row.state)) {
      throw new Error("MIGRATION_NOT_ACTIVE");
    }

    const [updated] = await tx.update(agentMigrations)
      .set({
        state: "failed",
        failureReason: code,
        transportLostAt: now,
        transportTeardownAt: now,
        transportErrorCode,
        transportErrorMessage: input.message ?? null,
        revision: row.revision + 1,
        updatedAt: now,
      })
      .where(and(eq(agentMigrations.id, row.id), eq(agentMigrations.revision, row.revision)))
      .returning();
    if (!updated) throw new Error("MIGRATION_CONCURRENT_UPDATE");
    const sourceCapabilities = row.sourceMachineId === input.machineId ? input.reporterMigrationCapabilities : null;
    await enqueueAgentMigrationFailedReceipt(tx, updated, now, {}, sourceCapabilities);
    // AgentConfig.migrationReadiness now names this failure: its revision moves
    // with the write, and the caller pushes it (agentMigrationSizeFailureNeedsConfigPush).
    if (agentMigrationSizeFailureNeedsConfigPush(updated)) await bumpAgentConfigRevision(tx, [updated.agentId]);
    return updated;
  });
}

/**
 * Whether a failed migration is a workspace-size failure of a move to another
 * Computer, which changes AgentConfig.migrationReadiness: the agent's config
 * revision was bumped with it, and the caller sends the agent the new config
 * after commit (the agent may keep running without a fresh start).
 */
export function agentMigrationSizeFailureNeedsConfigPush(
  row: Pick<AgentMigrationRow, "state" | "targetKind" | "transportErrorCode" | "transportErrorMessage">,
): boolean {
  return row.state === "failed" && row.targetKind === "computer" && agentMigrationWorkspaceSizeErrorCode(row) !== null;
}

/**
 * Fails every transfer-active migration whose source or target is one of
 * `machineIds`, in the caller's transaction: their owner asked to delete their
 * account and the Computers' keys were just revoked, so these moves can never
 * finish (services/accountDeletion/requests.ts; Tenny, #triage:d10ace06). Same
 * write as a lost transport (markAgentMigrationTransportLostForComputer), with
 * its own reason, and the same failed receipt to the agent's owner.
 */
export async function failAgentMigrationsForDeletedComputerOwner(
  tx: DatabaseExecutor,
  machineIds: readonly string[],
  now: Date = currentDate(),
): Promise<AgentMigrationRow[]> {
  if (machineIds.length === 0) return [];
  const rows = await tx.select().from(agentMigrations).where(and(
    or(inArray(agentMigrations.sourceMachineId, [...machineIds]), inArray(agentMigrations.targetMachineId, [...machineIds])),
    inArray(agentMigrations.state, [...TRANSFER_ACTIVE_AGENT_MIGRATION_STATES]),
  ));
  const failed: AgentMigrationRow[] = [];
  for (const row of rows) {
    // One that cannot be failed leaves that move as it was, rather than undo
    // the deletion request around it; the cleanup then waits for it.
    try {
      const updated = await failMigrationRow(tx, row, "MIGRATION_COMPUTER_OWNER_DELETED", now);
      if (updated) failed.push(updated);
    } catch (error) {
      console.warn(`[AgentMigration] Could not fail ${row.id} for a deleted Computer owner:`, error instanceof Error ? error.message : error);
    }
  }
  return failed;
}

/**
 * Fails one move for `code`, with its receipt, in a savepoint (a terminal row
 * requires its receipt: both or neither). Null when the row changed meanwhile.
 */
async function failMigrationRow(
  tx: DatabaseExecutor,
  row: AgentMigrationRow,
  code: AgentMigrationTransportFailureCode,
  now: Date,
): Promise<AgentMigrationRow | null> {
  return await tx.transaction(async (savepoint) => {
    const [updated] = await savepoint.update(agentMigrations)
      .set({
        state: "failed",
        failureReason: code,
        transportLostAt: now,
        transportTeardownAt: now,
        transportErrorCode: code,
        transportErrorMessage: null,
        revision: row.revision + 1,
        updatedAt: now,
      })
      .where(and(eq(agentMigrations.id, row.id), eq(agentMigrations.revision, row.revision)))
      .returning();
    if (!updated) return null;
    await enqueueAgentMigrationFailedReceipt(savepoint, updated, now);
    return updated;
  });
}

export async function getAgentMigrationTargetImport(input: {
  migrationId: string;
  serverId: string;
  targetMachineId: string;
}): Promise<AgentMigrationTargetImportView> {
  const db = getDb();
  const [row] = await db.select().from(agentMigrations).where(eq(agentMigrations.id, input.migrationId)).limit(1);
  return targetImportView(assertTargetImportRow({ row, serverId: input.serverId, targetMachineId: input.targetMachineId }));
}

export async function assertAgentMigrationTargetArrivalArchivable(input: {
  migrationId: string;
  migrationGeneration: string;
  serverId: string;
  targetMachineId: string;
  now?: Date;
}): Promise<AgentMigrationTargetImportView> {
  const db = getDb();
  const now = input.now ?? currentDate();
  return await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations).where(eq(agentMigrations.id, input.migrationId)).limit(1);
    const migration = assertTargetImportRow({ row, serverId: input.serverId, targetMachineId: input.targetMachineId });
    const archivableState = migration.state === "arriving"
      || migration.state === "starting"
      || migration.state === "completed";
    // Without an archive receipt, a replay must present the current generation:
    // stale authority must never trigger another source archive request (the
    // background retry owns failed archives, behind its agent-moved guards).
    if (
      archivableState
      && migration.sourceWorkspaceArchivedAt
      && await isAgentHeldByTarget(tx, migration)
    ) {
      return targetImportView(migration);
    }
    assertMigrationGeneration(migration, input.migrationGeneration);
    if (!archivableState) throw new Error("MIGRATION_NOT_ARRIVING");
    if (
      migration.state === "arriving"
      && now.getTime() > migration.arrivalDeadlineAt.getTime()
    ) {
      throw new Error("MIGRATION_ARRIVAL_DEADLINE_EXPIRED");
    }
    if (!await isAgentHeldByTarget(tx, migration)) throw new Error("MIGRATION_SOURCE_MACHINE_MISMATCH");
    return targetImportView(migration);
  });
}

export async function recordAgentMigrationSourceWorkspaceArchived(input: {
  migrationId: string;
  migrationGeneration: string;
  serverId: string;
  targetMachineId: string;
  now?: Date;
}): Promise<AgentMigrationTargetImportView> {
  const db = getDb();
  const now = input.now ?? currentDate();
  return await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations).where(eq(agentMigrations.id, input.migrationId)).limit(1);
    const migration = assertTargetImportRow({ row, serverId: input.serverId, targetMachineId: input.targetMachineId });
    if (
      migration.sourceWorkspaceArchivedAt
      && (migration.state === "arriving" || migration.state === "starting" || migration.state === "completed")
      && await isAgentHeldByTarget(tx, migration)
    ) {
      return targetImportView(migration);
    }
    assertMigrationGeneration(migration, input.migrationGeneration);
    if (migration.state !== "arriving" && migration.state !== "starting" && migration.state !== "completed") {
      throw new Error("MIGRATION_NOT_ARRIVING");
    }
    if (!await isAgentHeldByTarget(tx, migration)) throw new Error("MIGRATION_SOURCE_MACHINE_MISMATCH");

    const [updated] = await tx.update(agentMigrations)
      .set({
        sourceWorkspaceArchivedAt: now,
        revision: migration.revision + 1,
        updatedAt: now,
      })
      .where(and(
        eq(agentMigrations.id, migration.id),
        eq(agentMigrations.revision, migration.revision),
        isNull(agentMigrations.sourceWorkspaceArchivedAt),
      ))
      .returning();
    if (updated) return targetImportView(updated);

    const [current] = await tx.select().from(agentMigrations).where(eq(agentMigrations.id, migration.id)).limit(1);
    if (
      current?.sourceWorkspaceArchivedAt
      && (current.state === "arriving" || current.state === "starting" || current.state === "completed")
      && await isAgentHeldByTarget(tx, current)
    ) {
      return targetImportView(current);
    }
    throw new Error("MIGRATION_CONCURRENT_UPDATE");
  });
}

export const AGENT_MIGRATION_SOURCE_ARCHIVE_MAX_ATTEMPTS = 12;
export const AGENT_MIGRATION_SOURCE_ARCHIVE_CLAIM_LEASE_MS = 2 * 60 * 1000;
const AGENT_MIGRATION_SOURCE_ARCHIVE_BASE_BACKOFF_MS = 60 * 1000;
const AGENT_MIGRATION_SOURCE_ARCHIVE_MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;
const SOURCE_ARCHIVE_ERROR_CODE_PATTERN = /^[A-Za-z0-9_:.-]{1,160}$/;
const SOURCE_ARCHIVE_AGENT_MOVED_CODES: ReadonlySet<string> = new Set([
  "MIGRATION_WORKSPACE_ARCHIVE_AGENT_RUNNING",
  "MIGRATION_WORKSPACE_ARCHIVE_NEWER_OWNER",
]);

function sourceArchiveBackoffMs(attempts: number): number {
  return Math.min(
    AGENT_MIGRATION_SOURCE_ARCHIVE_BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1),
    AGENT_MIGRATION_SOURCE_ARCHIVE_MAX_BACKOFF_MS,
  );
}

// The source-archive bookkeeping below deliberately does not bump `revision`:
// it is independent of the transfer/auto-start state machine, whose writers
// are revision-guarded and must not lose a race to a background cleanup.

/** Record a failed source-archive attempt; schedules a retry or abandons after the cap. */
export async function recordAgentMigrationSourceArchiveAttemptFailed(input: {
  migrationId: string;
  errorCode?: string | null;
  now?: Date;
}): Promise<AgentMigrationRow | null> {
  const now = input.now ?? currentDate();
  const errorCode = input.errorCode && SOURCE_ARCHIVE_ERROR_CODE_PATTERN.test(input.errorCode)
    ? input.errorCode
    : "MIGRATION_SOURCE_WORKSPACE_ARCHIVE_FAILED";
  return await getDb().transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .for("update")
      .limit(1);
    if (!row || row.sourceWorkspaceArchivedAt || row.sourceWorkspaceArchiveAbandonedAt) return row ?? null;
    const attempts = row.sourceWorkspaceArchiveAttempts + 1;
    // The source daemon refused because the workspace is live again (the agent
    // runs there, or a newer migration committed it): retrying cannot succeed.
    const agentMoved = SOURCE_ARCHIVE_AGENT_MOVED_CODES.has(errorCode);
    const exhausted = agentMoved || attempts >= AGENT_MIGRATION_SOURCE_ARCHIVE_MAX_ATTEMPTS;
    const [updated] = await tx.update(agentMigrations)
      .set({
        sourceWorkspaceArchiveAttempts: attempts,
        sourceWorkspaceArchiveLastError: agentMoved ? "agent_moved" : errorCode,
        sourceWorkspaceArchiveRetryAt: exhausted ? null : new Date(now.getTime() + sourceArchiveBackoffMs(attempts)),
        sourceWorkspaceArchiveAbandonedAt: exhausted ? now : null,
        updatedAt: now,
      })
      .where(eq(agentMigrations.id, row.id))
      .returning();
    return updated ?? null;
  });
}

export type AgentMigrationSourceArchiveRetryClaim =
  | { action: "archive"; migration: AgentMigrationRow }
  | { action: "abandoned"; migration: AgentMigrationRow; reason: "agent_moved" };

/**
 * Claim one completed/starting migration whose source archive failed and is
 * due for a retry. Guards against archiving a live workspace: if the agent no
 * longer runs on this migration's target, or a newer migration of the agent
 * exists, the pending archive is abandoned instead (task #4's target-side
 * quarantine handles any leftover directory on a later move back).
 */
export async function claimAgentMigrationSourceArchiveRetry(input: {
  now?: Date;
  leaseMs?: number;
} = {}): Promise<AgentMigrationSourceArchiveRetryClaim | null> {
  const now = input.now ?? currentDate();
  const leaseMs = input.leaseMs ?? AGENT_MIGRATION_SOURCE_ARCHIVE_CLAIM_LEASE_MS;
  return await getDb().transaction(async (tx) => {
    const [candidate] = await tx.select()
      .from(agentMigrations)
      .where(and(
        inArray(agentMigrations.state, ["starting", "completed"]),
        isNull(agentMigrations.sourceWorkspaceArchivedAt),
        isNull(agentMigrations.sourceWorkspaceArchiveAbandonedAt),
        // Only rows whose archive was attempted and failed under this policy;
        // historical rows are never silently swept or backfilled.
        gt(agentMigrations.sourceWorkspaceArchiveAttempts, 0),
        lte(agentMigrations.sourceWorkspaceArchiveRetryAt, now),
      ))
      .orderBy(asc(agentMigrations.sourceWorkspaceArchiveRetryAt))
      .for("update", { skipLocked: true })
      .limit(1);
    if (!candidate) return null;

    const [newer] = await tx.select({ id: agentMigrations.id })
      .from(agentMigrations)
      .where(and(
        eq(agentMigrations.agentId, candidate.agentId),
        gt(agentMigrations.createdAt, candidate.createdAt),
      ))
      .limit(1);
    if (newer || !await isAgentHeldByTarget(tx, candidate)) {
      const [abandoned] = await tx.update(agentMigrations)
        .set({
          sourceWorkspaceArchiveAbandonedAt: now,
          sourceWorkspaceArchiveRetryAt: null,
          sourceWorkspaceArchiveLastError: "agent_moved",
          updatedAt: now,
        })
        .where(eq(agentMigrations.id, candidate.id))
        .returning();
      return abandoned ? { action: "abandoned", migration: abandoned, reason: "agent_moved" } : null;
    }

    const [claimed] = await tx.update(agentMigrations)
      .set({ sourceWorkspaceArchiveRetryAt: new Date(now.getTime() + leaseMs) })
      .where(eq(agentMigrations.id, candidate.id))
      .returning();
    return claimed ? { action: "archive", migration: claimed } : null;
  });
}

/** Background counterpart of recordAgentMigrationSourceWorkspaceArchived (no daemon generation). */
export async function recordAgentMigrationSourceWorkspaceArchivedById(input: {
  migrationId: string;
  now?: Date;
}): Promise<AgentMigrationRow | null> {
  const now = input.now ?? currentDate();
  const [updated] = await getDb().update(agentMigrations)
    .set({
      sourceWorkspaceArchivedAt: now,
      sourceWorkspaceArchiveRetryAt: null,
      updatedAt: now,
    })
    .where(and(
      eq(agentMigrations.id, input.migrationId),
      isNull(agentMigrations.sourceWorkspaceArchivedAt),
    ))
    .returning();
  return updated ?? null;
}

export async function startAgentMigrationTargetImport(input: {
  migrationId: string;
  migrationGeneration: string;
  serverId: string;
  targetMachineId: string;
  now?: Date;
}): Promise<AgentMigrationTargetImportView> {
  const db = getDb();
  const now = input.now ?? currentDate();
  return await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations).where(eq(agentMigrations.id, input.migrationId)).limit(1);
    const migration = assertTargetImportRow({ row, serverId: input.serverId, targetMachineId: input.targetMachineId });
    assertMigrationGeneration(migration, input.migrationGeneration);
    if (migration.state !== "ready") throw new Error("MIGRATION_NOT_READY");
    if (now.getTime() > migration.transferDeadlineAt.getTime()) throw new Error("MIGRATION_TRANSFER_DEADLINE_EXPIRED");

    const [updated] = await tx.update(agentMigrations)
      .set({ state: "in_transit", revision: migration.revision + 1, updatedAt: now })
      .where(and(eq(agentMigrations.id, migration.id), eq(agentMigrations.revision, migration.revision)))
      .returning();
    if (!updated) throw new Error("MIGRATION_CONCURRENT_UPDATE");
    return targetImportView(updated);
  });
}

export async function flipAgentMigrationTargetImport(input: {
  migrationId: string;
  migrationGeneration: string;
  serverId: string;
  targetMachineId: string;
  now?: Date;
}): Promise<AgentMigrationTargetImportView> {
  const db = getDb();
  const now = input.now ?? currentDate();
  // Set when this call moved the agent (not on a replay of a flip already done).
  let flippedAgentId: string | null = null;
  const view = await db.transaction(async (tx): Promise<AgentMigrationTargetImportView | null> => {
    const [row] = await tx.select().from(agentMigrations).where(eq(agentMigrations.id, input.migrationId)).limit(1);
    const migration = assertTargetImportRow({ row, serverId: input.serverId, targetMachineId: input.targetMachineId });
    if ((migration.state === "arriving" || migration.state === "completed") && await isAgentHeldByTarget(tx, migration)) {
      return targetImportView(migration);
    }
    assertMigrationGeneration(migration, input.migrationGeneration);
    if (migration.state !== "in_transit") throw new Error("MIGRATION_NOT_FLIPPABLE");
    if (now.getTime() > migration.transferDeadlineAt.getTime()) throw new Error("MIGRATION_TRANSFER_DEADLINE_EXPIRED");
    const nextArrivalDeadlineAt = addMs(now, arrivalWindowMs(migration));

    // Not onto a target whose Computer key was revoked meanwhile: its row FOR
    // SHARE first, so a revoke holding it FOR UPDATE is seen
    // (computerAgents.ts). The move fails, the agent stays on its source.
    if (!await lockMachineIfTakesAgents(tx, input.targetMachineId)) {
      await failMigrationRow(tx, migration, "MIGRATION_TARGET_COMPUTER_DETACHED", now);
      return null;
    }

    const [updatedAgent] = await tx.update(agents)
      .set({ machineId: migration.targetMachineId, updatedAt: now, machineReleaseReason: null, machineReleasedAt: null })
      .where(and(
        eq(agents.id, migration.agentId),
        eq(agents.machineId, migration.sourceMachineId),
        isNull(agents.deletedAt),
        sql`EXISTS (
          SELECT 1
          FROM ${agentMigrations}
          WHERE ${agentMigrations.id} = ${migration.id}
            AND ${agentMigrations.revision} = ${migration.revision}
            AND ${agentMigrations.state} = 'in_transit'
        )`,
      ))
      .returning({ id: agents.id });
    if (!updatedAgent) {
      const [current] = await tx.select().from(agentMigrations).where(eq(agentMigrations.id, migration.id)).limit(1);
      if (current && (current.state === "arriving" || current.state === "completed") && await isAgentHeldByTarget(tx, current)) {
        return targetImportView(current);
      }
      throw new Error("MIGRATION_SOURCE_MACHINE_MISMATCH");
    }
    // The source's runner credentials go with the flip. The target can mint
    // only once it holds the agent, i.e. after this flip; its keys are spared anyway.
    await revokeRunnerCredentialsOffMachine(tx, { agentIds: [migration.agentId], machineId: migration.targetMachineId, now });
    flippedAgentId = migration.agentId;

    const [updated] = await tx.update(agentMigrations)
      .set({
        state: "arriving",
        flippedAt: now,
        arrivalDeadlineAt: nextArrivalDeadlineAt,
        revision: migration.revision + 1,
        updatedAt: now,
      })
      .where(and(
        eq(agentMigrations.id, migration.id),
        eq(agentMigrations.revision, migration.revision),
        eq(agentMigrations.state, "in_transit"),
      ))
      .returning();
    if (!updated) throw new Error("MIGRATION_CONCURRENT_UPDATE");
    return targetImportView(updated);
  });
  // The source Computer's screen is not the target's (docs/contracts/agent-screen.md), deleted after the flip commits.
  if (flippedAgentId) await deleteAgentScreen(flippedAgentId);
  if (!view) throw new Error("MIGRATION_TARGET_COMPUTER_DETACHED");
  return view;
}

export async function markAgentMigrationTargetImportArrived(input: {
  migrationId: string;
  migrationGeneration: string;
  serverId: string;
  targetMachineId: string;
  reportPath?: string | null;
  reportSha256?: string | null;
  /**
   * The symlinks the target could not create (Windows EPERM), from a target
   * that saw SERVER_CAPABILITY_MIGRATION_SKIPPED_LINKS_V1: kept as the
   * summary's `skippedLinks` for the receipt. A legacy row without a summary
   * keeps none.
   */
  skippedLinks?: NonNullable<AgentMigrationTransferSummary["skippedLinks"]> | null;
  now?: Date;
}): Promise<AgentMigrationTargetArrivalResult> {
  const db = getDb();
  const now = input.now ?? currentDate();
  return await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations).where(eq(agentMigrations.id, input.migrationId)).limit(1);
    const migration = assertTargetImportRow({ row, serverId: input.serverId, targetMachineId: input.targetMachineId });
    if (migration.state === "completed" && await isAgentHeldByTarget(tx, migration)) {
      return { migration: targetImportView(migration), autoStart: "none" };
    }
    if (migration.state === "starting" && await isAgentHeldByTarget(tx, migration)) {
      if (migration.failureReason === null) {
        if (now.getTime() < migration.updatedAt.getTime() + AGENT_MIGRATION_AUTO_START_LEASE_MS) {
          return { migration: targetImportView(migration), autoStart: "observe" };
        }
        const [reclaimed] = await tx.update(agentMigrations)
          .set({
            revision: migration.revision + 1,
            updatedAt: now,
          })
          .where(and(
            eq(agentMigrations.id, migration.id),
            eq(agentMigrations.revision, migration.revision),
            eq(agentMigrations.state, "starting"),
            isNull(agentMigrations.failureReason),
          ))
          .returning();
        if (reclaimed) return { migration: targetImportView(reclaimed), autoStart: "dispatch" };
        const [current] = await tx.select().from(agentMigrations).where(eq(agentMigrations.id, migration.id)).limit(1);
        if (!current) throw new Error("MIGRATION_NOT_FOUND");
        return { migration: targetImportView(current), autoStart: "observe" };
      }
      if (migration.failureReason !== "auto_start_failed") {
        return { migration: targetImportView(migration), autoStart: "observe" };
      }
      const [claimed] = await tx.update(agentMigrations)
        .set({
          failureReason: null,
          autoStartRemediationLeaseId: null,
          autoStartRemediationLeaseExpiresAt: null,
          revision: migration.revision + 1,
          updatedAt: now,
        })
        .where(and(
          eq(agentMigrations.id, migration.id),
          eq(agentMigrations.revision, migration.revision),
          eq(agentMigrations.state, "starting"),
          eq(agentMigrations.failureReason, "auto_start_failed"),
        ))
        .returning();
      if (claimed) return { migration: targetImportView(claimed), autoStart: "dispatch" };
      const [current] = await tx.select().from(agentMigrations).where(eq(agentMigrations.id, migration.id)).limit(1);
      if (!current) throw new Error("MIGRATION_NOT_FOUND");
      return { migration: targetImportView(current), autoStart: "observe" };
    }
    assertMigrationGeneration(migration, input.migrationGeneration);
    if (migration.state !== "arriving") throw new Error("MIGRATION_NOT_ARRIVING");
    if (
      !migration.sourceWorkspaceArchivedAt
      && now.getTime() > migration.arrivalDeadlineAt.getTime()
    ) {
      throw new Error("MIGRATION_ARRIVAL_DEADLINE_EXPIRED");
    }
    if (!await isAgentHeldByTarget(tx, migration)) throw new Error("MIGRATION_SOURCE_MACHINE_MISMATCH");
    await finalizeAgentHolderProjection(tx, migration, now);
    await finalizeRuntimeProfileProjection(tx, migration, now);

    const [updated] = await tx.update(agentMigrations)
      .set({
        state: "starting",
        arrivalReportPath: input.reportPath ?? null,
        arrivalReportSha256: input.reportSha256 ?? null,
        ...(input.skippedLinks && migration.transferSummary
          ? { transferSummary: { ...migration.transferSummary, skippedLinks: input.skippedLinks } }
          : {}),
        failureReason: null,
        autoStartRemediationLeaseId: null,
        autoStartRemediationLeaseExpiresAt: null,
        arrivedAt: now,
        revision: migration.revision + 1,
        updatedAt: now,
      })
      .where(and(
        eq(agentMigrations.id, migration.id),
        eq(agentMigrations.revision, migration.revision),
        eq(agentMigrations.state, "arriving"),
      ))
      .returning();
    if (!updated) {
      const [current] = await tx.select().from(agentMigrations).where(eq(agentMigrations.id, migration.id)).limit(1);
      if (current && (current.state === "starting" || current.state === "completed") && await isAgentHeldByTarget(tx, current)) {
        return {
          migration: targetImportView(current),
          autoStart: current.state === "completed"
            ? "none"
            : current.failureReason === "auto_start_failed"
              ? "dispatch"
              : "observe",
        };
      }
      throw new Error("MIGRATION_CONCURRENT_UPDATE");
    }
    return { migration: targetImportView(updated), autoStart: "dispatch" };
  });
}

/** Arrived (the agent is already on the target), then auto-start retries ran out. Only a later start can finish it. */
export function isAutoStartFailedAfterArrival(row: Pick<AgentMigrationRow, "state" | "failureReason" | "arrivedAt">): boolean {
  return row.state === "failed" && row.failureReason === "auto_start_failed" && row.arrivedAt !== null;
}

export async function completeAgentMigrationAutoStart(input: {
  migrationId: string;
  agentId: string;
  targetMachineId: string;
  remediationLeaseId?: string | null;
  now?: Date;
  actorFence?: AgentMigrationActorFence;
  /** An explicit start on the target also settles a row whose auto-start retries ran out (see isAutoStartFailedAfterArrival). */
  settleFailedAutoStart?: boolean;
}, receiptHooks: AgentMigrationReceiptEnqueueHooks = {}): Promise<AgentMigrationRow> {
  const db = getDb();
  const now = input.now ?? currentDate();
  let transitioned = false;
  const result = await db.transaction(async (tx) => {
    if (input.actorFence) await lockAgentMigrationActorAuthority(tx, input.agentId, input.actorFence);
    const [row] = await tx.select().from(agentMigrations).where(eq(agentMigrations.id, input.migrationId)).limit(1);
    if (!row || row.agentId !== input.agentId || row.targetMachineId !== input.targetMachineId) {
      throw new Error("MIGRATION_NOT_FOUND");
    }
    // Completion means the agent runs on the target. Source cleanup is tracked
    // separately (source_workspace_archive_*) and retried in the background.
    if (row.state === "completed" && await isAgentHeldByTarget(tx, row)) return row;
    // Auto-start retries end in failed/auto_start_failed, but the agent already moved at arrival. A later start on the
    // target finishes the move, so settle the row; the failure stage/code stay on it as a note.
    const settlesFailedAutoStart = Boolean(input.settleFailedAutoStart)
      && isAutoStartFailedAfterArrival(row)
      && !input.remediationLeaseId;
    if (row.state !== "starting" && !settlesFailedAutoStart) throw new Error("MIGRATION_NOT_STARTING");
    if (!await isAgentHeldByTarget(tx, row)) throw new Error("MIGRATION_SOURCE_MACHINE_MISMATCH");
    if (settlesFailedAutoStart) {
      // A failed row is outside the one-active-migration index: settle it only while it is still the agent's newest
      // migration by creation (a later source-archive write can make an older row look latest by updated_at).
      const [newest] = await tx.select({ id: agentMigrations.id })
        .from(agentMigrations)
        .where(eq(agentMigrations.agentId, row.agentId))
        .orderBy(desc(agentMigrations.createdAt), desc(agentMigrations.id))
        .limit(1);
      if (newest?.id !== row.id) throw new Error("MIGRATION_SUPERSEDED");
    }

    if (input.remediationLeaseId) {
      const ownsLiveLease =
        row.autoStartRemediationLeaseId === input.remediationLeaseId
        && row.autoStartRemediationLeaseExpiresAt
        && row.autoStartRemediationLeaseExpiresAt.getTime() > now.getTime();
      if (!ownsLiveLease) {
        throw new Error("MIGRATION_AUTO_START_REMEDIATION_LEASE_STALE");
      }
    }

    const [updated] = await tx.update(agentMigrations)
      .set({
        state: "completed",
        failureReason: null,
        autoStartRemediationLeaseId: null,
        autoStartRemediationLeaseExpiresAt: null,
        completedAt: now,
        transportTeardownAt: now,
        revision: row.revision + 1,
        updatedAt: now,
      })
      .where(and(
        eq(agentMigrations.id, row.id),
        eq(agentMigrations.revision, row.revision),
        settlesFailedAutoStart
          ? and(eq(agentMigrations.state, "failed"), eq(agentMigrations.failureReason, "auto_start_failed"))
          : eq(agentMigrations.state, "starting"),
        ...(input.remediationLeaseId
          ? [
              eq(agentMigrations.autoStartRemediationLeaseId, input.remediationLeaseId),
              gt(agentMigrations.autoStartRemediationLeaseExpiresAt, now),
            ]
          : []),
      ))
      .returning();
    if (!updated) throw new Error("MIGRATION_CONCURRENT_UPDATE");
    await enqueueAgentMigrationCompletedReceipt(tx, updated, now, receiptHooks, agentMigrationMoveTimes(updated));
    transitioned = true;
    return updated;
  });
  if (transitioned) recordAgentMigrationCompletedTrace(result);
  if (transitioned) {
    // Computer-to-Computer migration preserves the agent's session, so only clear
    // old-machine account/model blockers (`InputTooLargeError` & retryable turns remain accurate).
    await clearFailedTurnsByClassesForAgent(
      result.agentId,
      AGENT_RECOVERY_CLEARED_FAILED_TURN_CLASSES,
      "migrated",
      result.serverId,
    ).catch((err) => {
      console.warn(`[AgentMigration] failed-turn clear after migration ${result.id} failed:`, err instanceof Error ? err.message : String(err));
    });
  }
  // #proj-raft-computer:#135: watched until its first completed turn on the target (agentMigrationLanding.ts).
  if (transitioned) await watchMigrationLanding(result, now.getTime());
  return result;
}

/**
 * `server.agent_migration.completed`, once per move, on both completion
 * writes: a Computer target's (completeAgentMigrationAutoStart) and a hosted
 * target's (hostedAgentMigrationCompletion.ts completeHostedAgentMigration).
 * Measurement only: called after the commit, and a failure is logged and
 * swallowed, so it never turns a completed move into an error.
 */
export function recordAgentMigrationCompletedTrace(
  row: Pick<AgentMigrationRow, "id" | "createdAt" | "completedAt" | "sourceQuiescedAt" | "arrivedAt" | "targetKind">
    & AgentMigrationPrecopyTimes,
): void {
  try {
    recordTraceEvent("server.agent_migration.completed", agentMigrationCompletedTraceAttrs(row));
  } catch (error) {
    console.warn(`[AgentMigration] completed trace not recorded for ${row.id}:`, error instanceof Error ? error.message : String(error));
  }
}

/**
 * Phase 0 (#wg-agent-migration:#32 §00.3, Tenny): a completed move's
 * downtime, from when messages to the agent start queuing
 * (agentMigrationQueueStartedAt) to when the agent starts on the target.
 * `completed_at` is when the start on the target was dispatched (no column
 * records the runtime actually up; that is the closest). From existing
 * columns only. `quiesced_to_arrived_ms` is the older, smaller reading
 * (`arrived_at - source_quiesced_at`), kept to compare. A two-pass move also
 * reports `pass1_ms` (precopy begin to end), never added to the downtime
 * (§00.7).
 */
export function agentMigrationCompletedTraceAttrs(
  row: Pick<AgentMigrationRow, "id" | "createdAt" | "completedAt" | "sourceQuiescedAt" | "arrivedAt" | "targetKind">
    & AgentMigrationPrecopyTimes,
): Record<string, string | number | boolean> {
  const queueStartedAt = agentMigrationQueueStartedAt(row);
  const { downtimeMs, pass1Ms } = agentMigrationMoveTimes(row);
  const quiescedToArrivedMs = msBetween(row.sourceQuiescedAt, row.arrivedAt);
  return {
    migration_id: row.id,
    outcome: "completed",
    target_kind: row.targetKind,
    queue_started_at: queueStartedAt.toISOString(),
    ...(downtimeMs !== null ? { downtime_ms: downtimeMs } : {}),
    ...(quiescedToArrivedMs !== null ? { quiesced_to_arrived_ms: quiescedToArrivedMs } : {}),
    ...(row.precopyDeadlineAt ? { precopy: true } : {}),
    ...(pass1Ms !== null ? { pass1_ms: pass1Ms } : {}),
  };
}

function msBetween(from: Date | null | undefined, to: Date | null | undefined): number | null {
  return from && to ? Math.max(0, to.getTime() - from.getTime()) : null;
}

/**
 * A completed move's downtime and, for a two-pass move, pass 1's time (as
 * agentMigrationCompletedTraceAttrs reports them): the trace and the receipt
 * (§C9) read the same numbers.
 */
export function agentMigrationMoveTimes(
  row: Pick<AgentMigrationRow, "createdAt" | "completedAt"> & AgentMigrationPrecopyWindow,
): { downtimeMs: number | null; pass1Ms: number | null } {
  return {
    downtimeMs: msBetween(agentMigrationQueueStartedAt(row), row.completedAt),
    pass1Ms: msBetween(row.precopyStartedAt, row.precopyEndedAt),
  };
}

export async function recordAgentMigrationAutoStartFailure(input: {
  migrationId: string;
  agentId: string;
  targetMachineId: string;
  stage: AgentMigrationAutoStartFailureStage;
  code: AgentMigrationAutoStartFailureCode;
  remediationLeaseId?: string | null;
  now?: Date;
}): Promise<AgentMigrationRow> {
  const db = getDb();
  const now = input.now ?? currentDate();
  return await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agentMigrations).where(eq(agentMigrations.id, input.migrationId)).limit(1);
    if (!row || row.agentId !== input.agentId || row.targetMachineId !== input.targetMachineId) {
      throw new Error("MIGRATION_NOT_FOUND");
    }
    if (row.state === "completed" && await isAgentHeldByTarget(tx, row)) return row;
    if (row.state !== "starting") throw new Error("MIGRATION_NOT_STARTING");
    if (input.remediationLeaseId) {
      const ownsLiveLease =
        row.autoStartRemediationLeaseId === input.remediationLeaseId
        && row.autoStartRemediationLeaseExpiresAt
        && row.autoStartRemediationLeaseExpiresAt.getTime() > now.getTime();
      if (!ownsLiveLease) {
        throw new Error("MIGRATION_AUTO_START_REMEDIATION_LEASE_STALE");
      }
    }
    const [updated] = await tx.update(agentMigrations)
      .set({
        failureReason: "auto_start_failed",
        autoStartFailureStage: input.stage,
        autoStartFailureCode: input.code,
        revision: row.revision + 1,
        updatedAt: now,
      })
      .where(and(
        eq(agentMigrations.id, row.id),
        eq(agentMigrations.revision, row.revision),
        eq(agentMigrations.state, "starting"),
        ...(input.remediationLeaseId
          ? [
              eq(agentMigrations.autoStartRemediationLeaseId, input.remediationLeaseId),
              gt(agentMigrations.autoStartRemediationLeaseExpiresAt, now),
            ]
          : []),
      ))
      .returning();
    if (!updated) throw new Error("MIGRATION_CONCURRENT_UPDATE");
    return updated;
  });
}

export async function claimAgentMigrationAutoStartRemediation(input: {
  workerId: string;
  now?: Date;
  leaseMs?: number;
}): Promise<AgentMigrationAutoStartRemediationClaim | null> {
  const db = getDb();
  const now = input.now ?? currentDate();
  const leaseMs = input.leaseMs ?? AGENT_MIGRATION_AUTO_START_REMEDIATION_LEASE_MS;
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new Error("MIGRATION_AUTO_START_REMEDIATION_LEASE_INVALID");

  return await db.transaction(async (tx) => {
    const typedFailedPredicate = and(
      eq(agentMigrations.failureReason, "auto_start_failed"),
      sql`${agentMigrations.autoStartFailureStage} IS NOT NULL`,
      sql`${agentMigrations.autoStartFailureCode} IS NOT NULL`,
    );
    const orphanedDispatchPredicate = and(
      isNull(agentMigrations.failureReason),
      sql`${agentMigrations.autoStartFailureStage} IS NOT NULL`,
      sql`${agentMigrations.autoStartFailureCode} IS NOT NULL`,
      sql`${agentMigrations.autoStartRemediationLeaseId} IS NOT NULL`,
      lte(agentMigrations.autoStartRemediationLeaseExpiresAt, now),
    );
    const orphanedArrivalPredicate = and(
      isNull(agentMigrations.failureReason),
      isNull(agentMigrations.autoStartFailureStage),
      isNull(agentMigrations.autoStartFailureCode),
      // No lease-id filter: a remediation claim that crashed before recording an
      // outcome leaves an expired lease on this same shape (the outer lease
      // predicate below admits it again).
      lte(agentMigrations.arrivedAt, new Date(now.getTime() - AGENT_MIGRATION_ORPHANED_ARRIVAL_GRACE_MS)),
    );
    const [candidate] = await tx.select()
      .from(agentMigrations)
      .where(and(
        eq(agentMigrations.state, "starting"),
        or(typedFailedPredicate, orphanedDispatchPredicate, orphanedArrivalPredicate),
        or(
          isNull(agentMigrations.autoStartRemediationLeaseExpiresAt),
          lte(agentMigrations.autoStartRemediationLeaseExpiresAt, now),
        ),
      ))
      .orderBy(asc(agentMigrations.autoStartLastRetryAt), asc(agentMigrations.updatedAt))
      .for("update")
      .limit(1);
    if (!candidate) return null;
    const candidateVariant: AgentMigrationAutoStartRemediationCandidateVariant =
      candidate.failureReason === "auto_start_failed"
        ? "typed_failed"
        : candidate.autoStartFailureStage === null
          ? "orphaned_arrival"
          : "orphaned_dispatch";
    const candidateVariantPredicate = candidateVariant === "typed_failed"
      ? typedFailedPredicate
      : candidateVariant === "orphaned_arrival"
        ? orphanedArrivalPredicate
        : orphanedDispatchPredicate;
    const candidateLeasePredicate = candidate.autoStartRemediationLeaseId
      ? and(
          eq(agentMigrations.autoStartRemediationLeaseId, candidate.autoStartRemediationLeaseId),
          candidate.autoStartRemediationLeaseExpiresAt
            ? eq(agentMigrations.autoStartRemediationLeaseExpiresAt, candidate.autoStartRemediationLeaseExpiresAt)
            : isNull(agentMigrations.autoStartRemediationLeaseExpiresAt),
        )
      : and(
          isNull(agentMigrations.autoStartRemediationLeaseId),
          isNull(agentMigrations.autoStartRemediationLeaseExpiresAt),
        );

    const deadlineAt = candidate.autoStartRetryDeadlineAt
      ?? new Date(now.getTime() + AGENT_MIGRATION_AUTO_START_REMEDIATION_WINDOW_MS);
    const exhausted =
      candidate.autoStartRetryAttempts >= AGENT_MIGRATION_AUTO_START_MAX_RETRY_ATTEMPTS ||
      now.getTime() >= deadlineAt.getTime();

    if (exhausted) {
      const [terminal] = await tx.update(agentMigrations)
        .set({
          state: "failed",
          failureReason: "auto_start_failed",
          transportTeardownAt: now,
          autoStartRemediationLeaseId: null,
          autoStartRemediationLeaseExpiresAt: null,
          revision: candidate.revision + 1,
          updatedAt: now,
        })
        .where(and(
          eq(agentMigrations.id, candidate.id),
          eq(agentMigrations.revision, candidate.revision),
          eq(agentMigrations.state, "starting"),
          candidateVariantPredicate,
          candidateLeasePredicate,
        ))
        .returning();
      if (!terminal) return null;
      await enqueueAgentMigrationFailedReceipt(tx, terminal, now);
      return { migration: terminal, action: "terminal", leaseId: null, candidateVariant };
    }

    const leaseId = `${input.workerId}:${randomUUID()}`;
    const [claimed] = await tx.update(agentMigrations)
      .set({
        failureReason: null,
        autoStartRetryAttempts: candidate.autoStartRetryAttempts + 1,
        autoStartRetryDeadlineAt: deadlineAt,
        autoStartLastRetryAt: now,
        autoStartRemediationLeaseId: leaseId,
        autoStartRemediationLeaseExpiresAt: new Date(now.getTime() + leaseMs),
        revision: candidate.revision + 1,
        updatedAt: now,
      })
      .where(and(
        eq(agentMigrations.id, candidate.id),
        eq(agentMigrations.revision, candidate.revision),
        eq(agentMigrations.state, "starting"),
        candidateVariantPredicate,
        candidateLeasePredicate,
      ))
      .returning();
    if (!claimed) return null;
    return { migration: claimed, action: "dispatch", leaseId, candidateVariant };
  });
}

function cancellationDispositionFor(row: AgentMigrationRow): AgentMigrationCancelDisposition {
  return row.flippedAt
    || row.state === "arriving"
    || row.state === "starting"
    || row.state === "completed"
    || row.state === "cancel_requested_post_flip"
    || row.state === "canceled_post_flip"
    ? "post_flip_target_authoritative"
    : "pre_flip_source_authoritative";
}

function cancellationSuccessOutcomeFor(
  disposition: AgentMigrationCancelDisposition,
  role: AgentMigrationCancelRole,
): "cleaned" | "stopped" {
  return disposition === "post_flip_target_authoritative" && role === "target"
    ? "stopped"
    : "cleaned";
}

function canceledStateFor(disposition: AgentMigrationCancelDisposition): Extract<AgentMigrationState, "canceled_pre_flip" | "canceled_post_flip"> {
  return disposition === "pre_flip_source_authoritative" ? "canceled_pre_flip" : "canceled_post_flip";
}

function cancellationCleanupPending(row: Pick<AgentMigrationRow,
  "state" | "cancelGeneration" | "cancelTransportGeneration" | "cancelDisposition" | "cancelSourceAckAt" | "cancelTargetAckAt" | "cancelNeedsAttentionAt"
>): boolean {
  return (row.state === "canceled_pre_flip" || row.state === "canceled_post_flip")
    && Boolean(row.cancelGeneration)
    && Boolean(row.cancelTransportGeneration)
    && Boolean(row.cancelDisposition)
    && !row.cancelNeedsAttentionAt
    && (!row.cancelSourceAckAt || !row.cancelTargetAckAt);
}

function terminalCleanupError(row: Pick<AgentMigrationRow, "cancelAttentionDeadlineAt" | "cancelDispatchAttempts">, now: Date): string | null {
  if (row.cancelAttentionDeadlineAt && now.getTime() > row.cancelAttentionDeadlineAt.getTime()) {
    return "cancel_ack_deadline_exceeded";
  }
  if (row.cancelDispatchAttempts >= AGENT_MIGRATION_CANCEL_MAX_DISPATCH_ATTEMPTS) {
    return "cancel_dispatch_retry_exhausted";
  }
  return null;
}

export function projectAgentMigrationUpdatedPayload(row: AgentMigrationRow): AgentMigrationUpdatedPayload {
  const disposition = row.cancelDisposition ?? (
    row.state === "cancel_requested_pre_flip" || row.state === "canceled_pre_flip"
      ? "pre_flip_source_authoritative"
      : row.state === "cancel_requested_post_flip" || row.state === "canceled_post_flip"
        ? "post_flip_target_authoritative"
        : null
  );
  return {
    agentId: row.agentId,
    migrationRef: row.supportRef,
    state: row.state,
    revision: row.revision,
    authority: cancellationDispositionFor(row) === "post_flip_target_authoritative" ? "target" : "source",
    disposition,
    needsAttention: Boolean(row.cancelNeedsAttentionAt),
    dispatchAttempts: row.cancelDispatchAttempts,
    attentionDeadlineAt: row.cancelAttentionDeadlineAt?.toISOString() ?? null,
    sourceAcknowledgedAt: row.cancelSourceAckAt?.toISOString() ?? null,
    targetAcknowledgedAt: row.cancelTargetAckAt?.toISOString() ?? null,
    targetOutcome: row.cancelTargetOutcome,
    canceledAt: row.canceledAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function buildAgentMigrationCancellationDeliveries(
  row: AgentMigrationRow,
): Array<{ machineId: string; message: AgentMigrationCancelMessage }> {
  if (
    (row.state !== "cancel_requested_pre_flip"
      && row.state !== "cancel_requested_post_flip"
      && row.state !== "canceled_pre_flip"
      && row.state !== "canceled_post_flip")
    || !row.cancelGeneration
    || !row.cancelTransportGeneration
    || !row.cancelDisposition
  ) {
    throw new Error("MIGRATION_CANCEL_NOT_REQUESTED");
  }
  const base = {
    type: "machine:migration:cancel" as const,
    agentId: row.agentId,
    migrationId: row.id,
    migrationRef: row.supportRef,
    transportGeneration: row.cancelTransportGeneration,
    cancelGeneration: row.cancelGeneration,
    migrationRevision: row.revision,
    sessionId: row.transportSessionId,
    disposition: row.cancelDisposition,
  };
  const source = {
    machineId: row.sourceMachineId,
    message: { ...base, role: "source" as const, stopAgent: false },
  };
  // A hosted target has no daemon to tell; its side of a cancel is settled
  // by the hosted importer (R4).
  if (!isComputerTargetMigration(row)) return [source];
  return [
    source,
    {
      machineId: row.targetMachineId,
      message: {
        ...base,
        role: "target",
        stopAgent: row.cancelDisposition === "post_flip_target_authoritative",
      },
    },
  ];
}

export async function requestAgentMigrationCancellation(input: {
  agentId: string;
  migrationRef: string;
  expectedRevision: number;
  initiatedByUserId: string;
  reason: string;
  now?: Date;
  actorFence?: AgentMigrationActorFence;
}): Promise<AgentMigrationCancellationRequestResult> {
  const db = getDb();
  const now = input.now ?? currentDate();
  return await db.transaction(async (tx) => {
    if (input.actorFence) await lockAgentMigrationActorAuthority(tx, input.agentId, input.actorFence);
    const [row] = await tx.select()
      .from(agentMigrations)
      .where(and(
        eq(agentMigrations.agentId, input.agentId),
        eq(agentMigrations.supportRef, input.migrationRef),
      ))
      .for("update")
      .limit(1);
    if (!row) throw new Error("MIGRATION_NOT_FOUND");

    const disposition = row.cancelDisposition ?? cancellationDispositionFor(row);
    if (row.state === "cancel_requested_pre_flip" || row.state === "cancel_requested_post_flip") {
      const errorCode = terminalCleanupError(row, now);
      const [terminal] = await tx.update(agentMigrations)
        .set({
          state: canceledStateFor(disposition),
          cancelNeedsAttentionAt: errorCode ? now : row.cancelNeedsAttentionAt,
          cancelErrorCode: errorCode ?? row.cancelErrorCode,
          cancelErrorMessage: errorCode
            ? "Cancellation cleanup did not complete inside the bounded retry window"
            : row.cancelErrorMessage,
          canceledAt: row.canceledAt ?? now,
          transportTeardownAt: row.transportTeardownAt ?? now,
          cancelCleanupLeaseId: null,
          cancelCleanupLeaseExpiresAt: null,
          revision: row.revision + 1,
          updatedAt: now,
        })
        .where(eq(agentMigrations.id, row.id))
        .returning();
      if (!terminal) throw new Error("MIGRATION_CONCURRENT_UPDATE");
      await enqueueAgentMigrationCanceledReceipt(tx, terminal, now);
      return { migration: terminal, disposition, dispatch: errorCode ? "none" : "required" };
    }
    if (
      row.state === "canceled_pre_flip"
      || row.state === "canceled_post_flip"
      || row.state === "completed"
      || row.state === "aborted"
      || row.state === "failed"
    ) {
      return { migration: row, disposition, dispatch: "none" };
    }
    if (row.revision !== input.expectedRevision) throw new Error("MIGRATION_REVISION_STALE");
    // After the switch to hosted the agent already runs at the provider; there
    // is no daemon to hand it back to, so the switch is final.
    const hostedTarget = !isComputerTargetMigration(row);
    if (hostedTarget && disposition === "post_flip_target_authoritative") throw new Error("MIGRATION_NOT_CANCELABLE");

    const [updated] = await tx.update(agentMigrations)
      .set({
        state: canceledStateFor(disposition),
        cancelGeneration: createMigrationCancelGeneration(),
        cancelTransportGeneration: row.transportGeneration ?? agentMigrationGeneration(row),
        cancelDisposition: disposition,
        cancelRequestedAt: now,
        cancelRequestedByUserId: input.initiatedByUserId,
        cancelReason: input.reason,
        cancelDispatchAttempts: 1,
        cancelLastDispatchAt: now,
        cancelAttentionDeadlineAt: addMs(now, AGENT_MIGRATION_CANCEL_ATTENTION_WINDOW_MS),
        cancelSourceAckAt: null,
        cancelSourceOutcome: null,
        // A hosted target has nothing to clean on a daemon: the server-side
        // importer stops on the revision change, so its side is done now.
        cancelTargetAckAt: hostedTarget ? now : null,
        cancelTargetOutcome: hostedTarget ? "cleaned" : null,
        cancelNeedsAttentionAt: null,
        cancelErrorCode: null,
        cancelErrorMessage: null,
        cancelCleanupLeaseId: null,
        cancelCleanupLeaseExpiresAt: null,
        canceledAt: now,
        transportTeardownAt: now,
        revision: row.revision + 1,
        updatedAt: now,
      })
      .where(eq(agentMigrations.id, row.id))
      .returning();
    if (!updated) throw new Error("MIGRATION_CONCURRENT_UPDATE");
    await enqueueAgentMigrationCanceledReceipt(tx, updated, now);
    return { migration: updated, disposition, dispatch: "required" };
  });
}

/**
 * The profile shows an ended move between computers that failed until someone
 * closes it. Only a terminal failed/aborted Computer-target row without a
 * cancel needing attention can be closed (the web's endedComputerMigration
 * "failed"); moves to the cloud keep their own view.
 */
export function isAgentMigrationNoticeDismissible(row: AgentMigrationRow): boolean {
  return (row.state === "failed" || row.state === "aborted")
    && isComputerTargetMigration(row)
    && !row.cancelNeedsAttentionAt;
}

/**
 * Close the agent's latest migration card (POST /api/agents/:id/migration/dismiss).
 * Guarded like a cancel: the ref must still be the agent's latest migration
 * (MIGRATION_SUPERSEDED otherwise, so a stale click cannot hide a newer row) and
 * the revision the person saw must be current (MIGRATION_REVISION_STALE). A row
 * already closed is returned unchanged. Writes only notice_dismissed_at and the
 * revision; updatedAt stays the time the migration last changed.
 */
export async function dismissAgentMigrationNotice(input: {
  agentId: string;
  migrationRef: string;
  expectedRevision: number;
  now?: Date;
  actorFence?: AgentMigrationActorFence;
}): Promise<{ migration: AgentMigrationRow; changed: boolean }> {
  const db = getDb();
  const now = input.now ?? currentDate();
  return await db.transaction(async (tx) => {
    // The fence locks the agent row, which every migration start also takes,
    // so no newer migration can appear between the latest read and the write.
    if (input.actorFence) await lockAgentMigrationActorAuthority(tx, input.agentId, input.actorFence);
    const latest = await getLatestAgentMigration(input.agentId, tx, now);
    if (!latest || latest.supportRef !== input.migrationRef) throw new Error("MIGRATION_SUPERSEDED");
    const [row] = await tx.select()
      .from(agentMigrations)
      .where(eq(agentMigrations.id, latest.id))
      .for("update")
      .limit(1);
    if (!row) throw new Error("MIGRATION_SUPERSEDED");
    if (row.noticeDismissedAt) return { migration: row, changed: false };
    if (!isAgentMigrationNoticeDismissible(row)) throw new Error("MIGRATION_NOT_DISMISSIBLE");
    if (row.revision !== input.expectedRevision) throw new Error("MIGRATION_REVISION_STALE");
    const [updated] = await tx.update(agentMigrations)
      .set({ noticeDismissedAt: now, revision: row.revision + 1 })
      .where(and(eq(agentMigrations.id, row.id), eq(agentMigrations.revision, input.expectedRevision)))
      .returning();
    if (!updated) throw new Error("MIGRATION_CONCURRENT_UPDATE");
    return { migration: updated, changed: true };
  });
}

export async function acknowledgeAgentMigrationCancellation(input: {
  migrationId: string;
  migrationRef: string;
  transportGeneration: string;
  cancelGeneration: string;
  serverId: string;
  machineId: string;
  role: AgentMigrationCancelRole;
  outcome: "cleaned" | "stopped" | "needs_attention";
  cleanupLeaseId?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  now?: Date;
}): Promise<AgentMigrationRow> {
  const db = getDb();
  const now = input.now ?? currentDate();
  return await db.transaction(async (tx) => {
    const [row] = await tx.select()
      .from(agentMigrations)
      .where(eq(agentMigrations.id, input.migrationId))
      .for("update")
      .limit(1);
    const expectedMachineId = input.role === "source" ? row?.sourceMachineId : row?.targetMachineId;
    if (
      !row
      || row.supportRef !== input.migrationRef
      || row.serverId !== input.serverId
      || expectedMachineId !== input.machineId
    ) {
      throw new Error("MIGRATION_NOT_FOUND");
    }
    if (!row.cancelGeneration || row.cancelGeneration !== input.cancelGeneration) {
      throw new Error("MIGRATION_CANCEL_GENERATION_STALE");
    }
    if (!row.cancelTransportGeneration || row.cancelTransportGeneration !== input.transportGeneration) {
      throw new Error("MIGRATION_GENERATION_STALE");
    }
    const cancellationState = row.state === "cancel_requested_pre_flip"
      || row.state === "cancel_requested_post_flip"
      || row.state === "canceled_pre_flip"
      || row.state === "canceled_post_flip";
    if (!cancellationState || !row.cancelDisposition) {
      throw new Error("MIGRATION_CANCEL_NOT_REQUESTED");
    }
    if (
      input.outcome !== "needs_attention"
      && input.outcome !== cancellationSuccessOutcomeFor(row.cancelDisposition, input.role)
    ) {
      throw new Error("MIGRATION_CANCEL_OUTCOME_MISMATCH");
    }
    if (input.outcome === "needs_attention") {
      if (input.cleanupLeaseId) {
        const ownsLiveLease =
          row.cancelCleanupLeaseId === input.cleanupLeaseId
          && row.cancelCleanupLeaseExpiresAt
          && row.cancelCleanupLeaseExpiresAt.getTime() > now.getTime();
        if (!ownsLiveLease) {
          throw new Error("MIGRATION_CANCEL_CLEANUP_LEASE_STALE");
        }
      }
      if (
        row.cancelNeedsAttentionAt
        && row.cancelErrorCode === (input.errorCode ?? "cleanup_incomplete")
        && row.cancelErrorMessage === (input.errorMessage ?? null)
      ) {
        return row;
      }
      const [updated] = await tx.update(agentMigrations)
        .set({
          cancelNeedsAttentionAt: now,
          cancelErrorCode: input.errorCode ?? "cleanup_incomplete",
          cancelErrorMessage: input.errorMessage ?? null,
          cancelCleanupLeaseId: null,
          cancelCleanupLeaseExpiresAt: null,
          revision: row.revision + 1,
          updatedAt: now,
        })
        .where(and(
          eq(agentMigrations.id, row.id),
          ...(input.cleanupLeaseId
            ? [
                eq(agentMigrations.cancelCleanupLeaseId, input.cleanupLeaseId),
                gt(agentMigrations.cancelCleanupLeaseExpiresAt, now),
              ]
            : []),
        ))
        .returning();
      if (!updated) throw new Error("MIGRATION_CONCURRENT_UPDATE");
      return updated;
    }

    const alreadyAcknowledged = input.role === "source" ? row.cancelSourceAckAt : row.cancelTargetAckAt;
    if (alreadyAcknowledged) return row;
    const sourceAckAt = input.role === "source" ? now : row.cancelSourceAckAt;
    const targetAckAt = input.role === "target" ? now : row.cancelTargetAckAt;
    const terminal = Boolean(sourceAckAt && targetAckAt);
    const terminalState = row.state === "cancel_requested_pre_flip" || row.state === "canceled_pre_flip"
      ? "canceled_pre_flip"
      : "canceled_post_flip";
    const [updated] = await tx.update(agentMigrations)
      .set({
        state: terminal ? terminalState : row.state,
        ...(input.role === "source"
          ? { cancelSourceAckAt: now, cancelSourceOutcome: input.outcome }
          : { cancelTargetAckAt: now, cancelTargetOutcome: input.outcome }),
        cancelNeedsAttentionAt: terminal ? null : row.cancelNeedsAttentionAt,
        cancelErrorCode: terminal ? null : row.cancelErrorCode,
        cancelErrorMessage: terminal ? null : row.cancelErrorMessage,
        cancelCleanupLeaseId: terminal ? null : row.cancelCleanupLeaseId,
        cancelCleanupLeaseExpiresAt: terminal ? null : row.cancelCleanupLeaseExpiresAt,
        canceledAt: terminal ? (row.canceledAt ?? now) : row.canceledAt,
        transportTeardownAt: terminal ? now : row.transportTeardownAt,
        revision: row.revision + 1,
        updatedAt: now,
      })
      .where(eq(agentMigrations.id, row.id))
      .returning();
    if (!updated) throw new Error("MIGRATION_CONCURRENT_UPDATE");
    return updated;
  });
}

export async function claimAgentMigrationCancellationCleanup(input: {
  workerId: string;
  now?: Date;
  leaseMs?: number;
}): Promise<AgentMigrationCancellationCleanupClaim | null> {
  const db = getDb();
  const now = input.now ?? currentDate();
  const leaseMs = input.leaseMs ?? AGENT_MIGRATION_CANCEL_CLEANUP_LEASE_MS;
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new Error("MIGRATION_CANCEL_CLEANUP_LEASE_INVALID");

  return await db.transaction(async (tx) => {
    const [candidate] = await tx.select()
      .from(agentMigrations)
      .where(and(
        inArray(agentMigrations.state, ["canceled_pre_flip", "canceled_post_flip"]),
        isNull(agentMigrations.cancelNeedsAttentionAt),
        or(isNull(agentMigrations.cancelSourceAckAt), isNull(agentMigrations.cancelTargetAckAt)),
        or(
          isNull(agentMigrations.cancelCleanupLeaseExpiresAt),
          lte(agentMigrations.cancelCleanupLeaseExpiresAt, now),
        ),
      ))
      .orderBy(asc(agentMigrations.cancelLastDispatchAt), asc(agentMigrations.updatedAt))
      .for("update")
      .limit(1);
    if (!candidate || !cancellationCleanupPending(candidate)) return null;

    const errorCode = terminalCleanupError(candidate, now);
    if (errorCode) {
      const [attention] = await tx.update(agentMigrations)
        .set({
          cancelNeedsAttentionAt: now,
          cancelErrorCode: errorCode,
          cancelErrorMessage: "Cancellation cleanup did not complete inside the bounded retry window",
          cancelCleanupLeaseId: null,
          cancelCleanupLeaseExpiresAt: null,
          revision: candidate.revision + 1,
          updatedAt: now,
        })
        .where(and(
          eq(agentMigrations.id, candidate.id),
          eq(agentMigrations.revision, candidate.revision),
        ))
        .returning();
      if (!attention) throw new Error("MIGRATION_CANCEL_CLEANUP_CAS_LOST");
      await enqueueAgentMigrationCanceledReceipt(tx, attention, now);
      return { migration: attention, dispatch: "none", leaseId: null, deliveries: [] };
    }

    const leaseId = `${input.workerId}:${randomUUID()}`;
    const [claimed] = await tx.update(agentMigrations)
      .set({
        cancelCleanupLeaseId: leaseId,
        cancelCleanupLeaseExpiresAt: new Date(now.getTime() + leaseMs),
        cancelDispatchAttempts: candidate.cancelDispatchAttempts + 1,
        cancelLastDispatchAt: now,
        revision: candidate.revision + 1,
        updatedAt: now,
      })
      .where(and(
        eq(agentMigrations.id, candidate.id),
        eq(agentMigrations.revision, candidate.revision),
        or(
          isNull(agentMigrations.cancelCleanupLeaseExpiresAt),
          lte(agentMigrations.cancelCleanupLeaseExpiresAt, now),
        ),
      ))
      .returning();
    if (!claimed) return null;
    return {
      migration: claimed,
      dispatch: "required",
      leaseId,
      deliveries: buildAgentMigrationCancellationDeliveries(claimed),
    };
  });
}
