// /internal/computer/* — RFC v0.8 Computer control-plane surface.
//
// Slice-1 active surface:
//   POST /internal/computer/runners/:agentId/credentials — runner mint
//
// Auth is wired upstream via `authFromRegistry()` which dispatches to
// `requireComputerAuth` based on the entry in `routeAuthPolicy`. By the
// time these handlers run:
//   - req.principalKind === "computer"
//   - req.computerId   === <computer attachment id>
//   - req.serverId     === <computer's bound server id>
//
// Cross-principal rejection (RFC §5.6) is enforced by the dispatcher; an
// sk_agent_* caller hitting this surface gets 401 invalid_principal before
// reaching here. Phase 1 accepts sk_machine_* as a Computer alias until the
// wire prefix migration lands.

import { Router, type Request, type Response, type Router as RouterType } from "express";
import rateLimit from "express-rate-limit";
import type { Server as SocketServer } from "socket.io";
import {
  AGENT_MIGRATION_TERMINAL_FAILURE_CODES,
  DAEMON_CAPABILITY_RUNNER_CREDENTIAL_RENEW_V1,
  agentMigrationSkippedLinksSchema,
  currentDate,
  type AgentMigrationControlManifest,
  type AgentMigrationSourceQuiesceReceipt,
} from "@botiverse/raft-shared";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { agents, computers, machines, servers } from "../db/schema";
import { handleMachineLocalRouting } from "../machineLocalReplay";
import { createMachineLocalComputerLifecycleOperation } from "../services/computerLifecycleOperationService";
import { revokeComputerKeyInTransaction } from "../services/computerKeyRevocation";
import { noticeOwnersOfDetachedComputer } from "../services/computerDetachedNotices";
import { OthersAgentsOnComputerError, unbindForcedOthersAgents, type OthersAgentOnMachine } from "../services/computerAgents";
import { parseAgentIdList, withOwnerNotifyTimes } from "../services/accountDeletion/ownerNotices";
import { postAgentActionRequiredNotice } from "../services/agentActionRequiredNoticeService";
import { newAuditOperationId, recordIntegrationAuditEvent, serverAuditContextMetadata } from "../services/integrationAuditService";
import { closeDeviceSessionKeys } from "../services/deviceSessionKeys";
import { addTraceEvent } from "../tracing/semanticTrace";
import { reportComputerPairingAlreadyAttached } from "../services/computerPairingService";
import { surfaceDisabled } from "./deviceAuth";
import {
  mintAgentCredential,
  normalizeAgentCapabilities,
  renewRunnerCredential,
  RUNNER_CREDENTIAL_RENEW_OVERLAP_MS,
  revokeAgentCredentialWithOutcome,
  runnerCredentialExpiresAt,
  type AgentCapability,
  type RunnerCredentialRenewRefusal,
} from "../services/agentCredentialService";
import { refuse, rateLimitRefusal, type RefusalStatus } from "../lib/refusal";
import { acceptComputerHandover, finishComputerHandoverAccept, notifyComputerHandoverAccepted, pendingHandoverOfComputer } from "../services/computerHandoverService";
import { broadcastAgentCredentialRevocation } from "../replicaRouter";
// task #30 PR-A: preflight derives its principal/path view DIRECTLY from the
// live auth registry — never a copied/static `EXPECTED_PRINCIPALS` list. A
// registry gap therefore fails preflight and real auth identically (the
// fake-unregistered-path test is the regression form of that invariant).
import {
  routeAuthPolicy,
  CLAIMED_AUTH_POLICY_PREFIXES,
} from "../middleware/routeAuthPolicy";
import { SERVER_VERSION } from "../version";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { archiveMigrationSourceWorkspace } from "../services/agentMigrationSourceArchive";
import {
  acknowledgeAgentMigrationCancellation,
  assertAgentMigrationTargetArrivalArchivable,
  completeAgentMigrationAutoStart,
  completeAgentMigrationResumableUpload,
  flipAgentMigrationTargetImport,
  getAgentMigrationTargetImport,
  getAgentMigrationResumableControl,
  markAgentMigrationTransportLostForComputer,
  agentMigrationSizeFailureNeedsConfigPush,
  markAgentMigrationTargetImportArrived,
  planAgentMigrationChunkTransfers,
  prepareAgentMigrationStreamedChunk,
  recordAgentMigrationChunkReceipt,
  recordAgentMigrationSourceArchiveAttemptFailed,
  recordAgentMigrationSourceWorkspaceArchived,
  recordAgentMigrationSourceBuildProgress,
  recordAgentMigrationSourceQuiesced,
  registerAgentMigrationTargetKey,
  getAgentMigrationTargetKey,
  recordAgentMigrationPrecopyBegin,
  AgentMigrationPrecopyClosedError,
  recordAgentMigrationPrecopyEnd,
  prepareAgentMigrationPrecopyStreamedChunk,
  recordAgentMigrationPrecopyChunkReceipt,
  registerAgentMigrationPrecopyControlManifest,
  getAgentMigrationPrecopyControl,
  planAgentMigrationPrecopyChunkDownloads,
  completeAgentMigrationPrecopyUpload,
  recordAgentMigrationPrecopyTargetStaged,
  recordAgentMigrationPrecopyTargetFailed,
  requestAgentMigrationPrecopyRetransmit,
  getAgentMigrationPrecopyRetransmitRequest,
  prepareAgentMigrationPrecopyRetransmitChunk,
  completeAgentMigrationPrecopyRetransmit,
  getAgentMigrationPrecopyRetransmit,
  sourceDrainUntil,
  registerAgentMigrationControlManifest,
  recordAgentMigrationAutoStartFailure,
  startAgentMigrationTargetImport,
  type AgentMigrationTransportFailureCode,
  type AgentMigrationTargetImportView,
} from "../services/agentMigrationService";
import {
  emitAgentMigrationUpdated,
  emitAgentMigrationUpdatedByRef,
} from "../services/agentMigrationRealtime";
import { sendJsonServerError } from "./errorResponse";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { setRequestTraceComputerCaller } from "../middleware/requestObservability";
import { guardUuidPathParams } from "../lib/uuidPathParams";

export const internalComputerRouter: RouterType = Router();

// #4482: agents.id and agent_credentials.id are uuid columns; a malformed id
// would raise Postgres 22P02 and come back as an opaque 500. It names no
// agent, so it gets the unknown agent's (credential's) answer. Every route of
// this router with these params is a /runners/:agentId/* route.
guardUuidPathParams(internalComputerRouter, {
  agentId: { error: "Agent not found", code: "agent_missing" },
  credentialId: { error: "Credential not found", code: "credential_missing" },
});

const AGENT_MIGRATION_TRANSPORT_FAILURE_CODES: ReadonlySet<AgentMigrationTransportFailureCode> =
  new Set(AGENT_MIGRATION_TERMINAL_FAILURE_CODES);
// Code-shaped only (no free text): stored verbatim in transport_error_code.
const AGENT_MIGRATION_TRANSPORT_DETAIL_CODE_PATTERN = /^[A-Za-z0-9_:.-]{1,160}$/;

function jsonBody(req: { body?: unknown }): Record<string, unknown> {
  return req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? req.body as Record<string, unknown>
    : {};
}

function requiredString(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function migrationTransportToken(req: { headers: Record<string, string | string[] | undefined> }): string | null {
  const value = req.headers["x-raft-migration-token"];
  const token = Array.isArray(value) ? value[0] : value;
  return typeof token === "string" && token.trim() ? token.trim() : null;
}

async function computerMigrationContext(
  req: { serverId?: string; machineId?: string; computerId?: string; params?: Record<string, string | undefined> },
  res: { locals?: Record<string, unknown> },
) {
  const serverId = req.serverId ?? null;
  let machineId = req.machineId ?? null;
  if (serverId && !machineId && req.computerId) {
    const [computer] = await getDb()
      .select({ machineId: computers.machineId })
      .from(computers)
      .where(eq(computers.id, req.computerId));
    machineId = computer?.machineId ?? null;
  }
  if (!serverId || !machineId) return null;
  setRequestTraceComputerCaller(res, { machineId, migrationId: req.params?.migrationId });
  return { serverId, machineId };
}

async function targetImportContext(
  req: { serverId?: string; machineId?: string; computerId?: string; params?: Record<string, string | undefined> },
  res: { locals?: Record<string, unknown> },
) {
  const ctx = await computerMigrationContext(req, res);
  if (!ctx) return null;
  return { serverId: ctx.serverId, targetMachineId: ctx.machineId };
}

function sendMigrationTargetImport(res: Response, view: AgentMigrationTargetImportView): void {
  res.status(200).json({ ok: true, migration: view });
}

function sendMigrationError(res: Response, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  const byMessage: Record<string, { status: number; code: string; error: string }> = {
    MIGRATION_NOT_FOUND: { status: 404, code: "migration_missing", error: "Migration not found" },
    MIGRATION_NOT_READY: { status: 409, code: "migration_not_ready", error: "Migration is not ready for transfer" },
    MIGRATION_NOT_IN_PREP: { status: 409, code: "migration_not_in_prep", error: "Migration is not in prep" },
    MIGRATION_NOT_FLIPPABLE: { status: 409, code: "migration_not_flippable", error: "Migration is not ready to flip" },
    MIGRATION_NOT_ARRIVING: { status: 409, code: "migration_not_arriving", error: "Migration is not arriving" },
    MIGRATION_PREP_DEADLINE_EXPIRED: { status: 409, code: "migration_prep_deadline_expired", error: "Migration prep deadline expired" },
    MIGRATION_TRANSFER_DEADLINE_EXPIRED: { status: 409, code: "migration_transfer_deadline_expired", error: "Migration transfer deadline expired" },
    MIGRATION_ARRIVAL_DEADLINE_EXPIRED: { status: 409, code: "migration_arrival_deadline_expired", error: "Migration arrival deadline expired" },
    MIGRATION_CONCURRENT_UPDATE: { status: 409, code: "migration_concurrent_update", error: "Migration changed concurrently" },
    MIGRATION_SOURCE_MACHINE_MISMATCH: { status: 409, code: "migration_source_machine_mismatch", error: "Source machine no longer owns the agent" },
    MIGRATION_TARGET_COMPUTER_DETACHED: { status: 409, code: "migration_target_computer_detached", error: "This Computer's key was revoked; the migration failed" },
    MIGRATION_NOT_ACTIVE: { status: 409, code: "migration_not_active", error: "Migration is not active" },
    MIGRATION_TRANSFER_ENDED: { status: 410, code: "migration_transfer_ended", error: "Migration has ended; stop transferring" },
    MIGRATION_RESUMABLE_PROTOCOL_REQUIRED: { status: 409, code: "migration_resumable_protocol_required", error: "Resumable migration protocol is required" },
    MIGRATION_TRANSPORT_TOKEN_INVALID: { status: 401, code: "migration_transport_token_invalid", error: "Migration transport token is invalid" },
    MIGRATION_LEASE_EXPIRED: { status: 410, code: "migration_lease_expired", error: "Migration transfer lease expired" },
    MIGRATION_GENERATION_STALE: { status: 409, code: "migration_generation_stale", error: "Migration generation is stale" },
    MIGRATION_CANCEL_GENERATION_STALE: { status: 409, code: "migration_cancel_generation_stale", error: "Migration cancel generation is stale" },
    MIGRATION_CANCEL_NOT_REQUESTED: { status: 409, code: "migration_cancel_not_requested", error: "Migration cancellation was not requested" },
    MIGRATION_CANCEL_OUTCOME_MISMATCH: { status: 409, code: "migration_cancel_outcome_mismatch", error: "Migration cancel outcome does not match the frozen disposition" },
    MIGRATION_SOURCE_NOT_QUIESCED: { status: 409, code: "migration_source_not_quiesced", error: "Source runtime is not quiesced" },
    MIGRATION_SOURCE_QUIESCE_RECEIPT_INVALID: { status: 400, code: "migration_source_quiesce_receipt_invalid", error: "Source quiesce receipt is invalid" },
    MIGRATION_SOURCE_PROGRESS_INVALID: { status: 400, code: "migration_source_progress_invalid", error: "Source build progress is invalid" },
    MIGRATION_PRECOPY_REPORT_INVALID: { status: 400, code: "migration_precopy_report_invalid", error: "Pass-1 report is invalid" },
    MIGRATION_PRECOPY_NOT_OFFERED: { status: 409, code: "migration_precopy_not_offered", error: "This migration moves the workspace in one pass" },
    MIGRATION_PRECOPY_CLOSED: { status: 409, code: "migration_precopy_closed", error: "Pass 1 is over for this migration; move the workspace in one pass" },
    MIGRATION_PRECOPY_CONTROL_MISMATCH: { status: 409, code: "migration_precopy_control_mismatch", error: "The pass-1 control named is not the one this migration's target staged" },
    MIGRATION_PRECOPY_RETRANSMIT_INVALID: { status: 409, code: "migration_precopy_retransmit_invalid", error: "This retransmit round was not asked for, is out of turn, or differs from the one recorded" },
    MIGRATION_SOURCE_QUIESCE_RECEIPT_CONFLICT: { status: 409, code: "migration_source_quiesce_receipt_conflict", error: "Source quiesce receipt conflicts with the active generation" },
    MIGRATION_TARGET_KEY_INVALID: { status: 400, code: "migration_target_key_invalid", error: "The receiving Computer's public key is not a 32-byte X25519 key" },
    MIGRATION_TARGET_KEY_CONFLICT: { status: 409, code: "migration_target_key_conflict", error: "Another public key is already registered for this transfer" },
    MIGRATION_TARGET_KEY_PENDING: { status: 409, code: "migration_target_key_pending", error: "The receiving Computer has not registered its public key yet" },
    MIGRATION_BUNDLE_ENCRYPTION_NOT_OFFERED: { status: 422, code: "migration_bundle_encryption_not_offered", error: "This migration moves its workspace unencrypted" },
    MIGRATION_BUNDLE_ENCRYPTION_REQUIRED: { status: 409, code: "migration_bundle_encryption_required", error: "This migration's workspace must be encrypted" },
    MIGRATION_BUNDLE_RECIPIENT_MISMATCH: { status: 409, code: "migration_bundle_recipient_mismatch", error: "The bundle is not encrypted to the receiving Computer's registered key" },
    MIGRATION_CONTROL_MANIFEST_INVALID: { status: 400, code: "migration_control_manifest_invalid", error: "Migration control manifest is invalid" },
    MIGRATION_CONTROL_MANIFEST_TOO_LARGE: { status: 413, code: "migration_control_manifest_too_large", error: "Migration control manifest exceeds its fixed budget" },
    MIGRATION_CONTROL_MANIFEST_CONFLICT: { status: 409, code: "migration_control_manifest_conflict", error: "Migration control manifest conflicts with the active generation" },
    MIGRATION_CONTROL_MANIFEST_MISSING: { status: 409, code: "migration_control_manifest_missing", error: "Migration control manifest is not registered" },
    MIGRATION_STREAMED_CHUNK_INVALID: { status: 400, code: "migration_streamed_chunk_invalid", error: "Streamed chunk is invalid" },
    MIGRATION_CHUNK_RECEIPT_MISMATCH: { status: 409, code: "migration_chunk_receipt_mismatch", error: "Migration chunk receipt does not match the active control manifest" },
    MIGRATION_CHUNK_RECEIPT_SET_MISMATCH: { status: 409, code: "migration_chunk_receipt_set_mismatch", error: "Migration chunk receipt set does not match the active control manifest" },
    MIGRATION_CHUNKS_MISSING: { status: 409, code: "migration_chunks_missing", error: "Migration chunks are still missing" },
    MIGRATION_SOURCE_WORKSPACE_ARCHIVE_FAILED: { status: 503, code: "migration_source_workspace_archive_failed", error: "Migration source workspace archival is not yet confirmed" },
    MIGRATION_SOURCE_WORKSPACE_ARCHIVE_PENDING: { status: 409, code: "migration_source_workspace_archive_pending", error: "Migration source workspace archival is not yet confirmed" },
  };
  const mapped = byMessage[message];
  if (mapped) {
    res.status(mapped.status).json({ error: mapped.error, code: mapped.code });
    return;
  }
  // Never the raw error: a failed query's message carries its params (a
  // posted public key, a control's `encryption` block).
  console.error("internal.computer.agent-migrations error:", serializeErrorForLog(err));
  res.status(500).json({ error: "Failed to drive migration target import", code: "migration_target_import_failed" });
}

/**
 * POST /internal/computer/preflight
 *
 * task #30 PR-A — synthetic, READ-ONLY, side-effect-free attach/login
 * preflight (RFC v0.8 §9). `raft-computer attach/login` calls this BEFORE
 * writing any local attachment state; it must never mint a credential,
 * write `agent_credentials`, create runner-lifecycle rows, or emit audit.
 *
 * The endpoint being reachable at all already proves three contract
 * properties via the existing `authFromRegistry()` dispatcher — no extra
 * logic here:
 *   - it is explicitly registered as `sk_computer` (an unregistered sibling
 *     under `/internal/computer/` fail-closes upstream with
 *     `401 auth_policy_unregistered_path`);
 *   - a wrong principal (e.g. `sk_agent_*`) fail-closes upstream with
 *     `401 invalid_principal` before reaching this handler.
 *
 * The response is derived live from `routeAuthPolicy` /
 * `CLAIMED_AUTH_POLICY_PREFIXES` so the client can verify the server's
 * surface + auth-registry + principal split are aligned, WITHOUT the server
 * keeping a parallel hand-written list that could silently drift.
 */
internalComputerRouter.post("/preflight", async (req, res) => {
  // Derived live from the registry — NOT a static list. Distinct principals
  // registered anywhere + the computer-surface route view.
  const claimedPrefixes = [...CLAIMED_AUTH_POLICY_PREFIXES];
  const registeredPrincipals = [
    ...new Set(routeAuthPolicy.map((e) => e.principal)),
  ].sort();
  const computerSurface = routeAuthPolicy
    .filter((e) => e.path.startsWith("/internal/computer/"))
    .map((e) => ({ method: e.method, path: e.path, principal: e.principal }));

  let serverSlug: string | null = null;
  if (req.serverId) {
    const db = getDb();
    const [server] = await db
      .select({ slug: servers.slug })
      .from(servers)
      .where(and(eq(servers.id, req.serverId), isNull(servers.deletedAt)));
    serverSlug = server?.slug ?? null;
  }

  res.status(200).json({
    ok: true,
    serverSlug,
    surfaceVersion: SERVER_VERSION,
    claimedPrefixes,
    registeredPrincipals,
    computerSurface,
    // Capability echo: confirms the principal split was actually enforced
    // for THIS request (set by requireComputerAuth upstream). No secrets.
    principal: {
      kind: req.principalKind ?? null,
      computerId: req.computerId ?? null,
      serverId: req.serverId ?? null,
    },
  });
});

// ---------------------------------------------------------------------------
// Device-auth PR 3c: what the Computer CLI used a person's session for, done
// with the machine's own key. Each route acts on the presenting key's own
// Computer and machine only: the machine comes from that key's live
// `computers` row, never from the request, so a key can never reach another
// machine. The Phase 1 sk_machine_* alias (requireComputerAuth sets
// req.machineId) has no `computers` row and is refused here.
// ---------------------------------------------------------------------------

type OwnComputer = { computerId: string; serverId: string; machineId: string; name: string };

/** The presenting key's own live Computer, or an answer already sent. */
async function ownComputerOrRefuse(
  req: { computerId?: string; serverId?: string; machineId?: string },
  res: Response,
): Promise<OwnComputer | null> {
  if (req.machineId) {
    refuse(res, 403, {
      code: "computer_key_required",
      error: "This needs a Computer key, but the request came with an old machine key. Adopt this machine into Raft Computer, then try again.",
    });
    return null;
  }
  if (!req.computerId || !req.serverId) {
    res.status(500).json({ error: "Computer authentication state missing", code: "computer_binding_missing" });
    return null;
  }
  const [row] = await getDb()
    .select({ id: computers.id, serverId: computers.serverId, machineId: computers.machineId, name: computers.name })
    .from(computers)
    .where(and(eq(computers.id, req.computerId), eq(computers.serverId, req.serverId), isNull(computers.revokedAt)))
    .limit(1);
  if (!row) {
    refuse(res, 401, { code: "computer_revoked", error: "This Computer's key was revoked" });
    return null;
  }
  if (!row.machineId) {
    refuse(res, 409, { code: "machine_binding_missing", error: "This Computer has no machine on the server" });
    return null;
  }
  return { computerId: row.id, serverId: row.serverId, machineId: row.machineId, name: row.name };
}

const MACHINE_LOCAL_LIFECYCLE_ACTIONS: ReadonlySet<string> = new Set(["start", "stop", "restart"]);
const LIFECYCLE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /internal/computer/lifecycle-operations
 *
 * The same start/stop/restart record as POST
 * /api/servers/:id/machines/:machineId/computer-lifecycle-operations (which
 * stays for older Computers), authenticated by this Computer's own key and
 * recorded as "this machine, locally" (cause machine_local, no actor user).
 * Body: { action: start|stop|restart, operationId, parentOperationId }. A
 * `machineId` or `serverId` in the body that is not this key's own is
 * refused; upgrade (a Hands release decision) stays on the person's route.
 */
internalComputerRouter.post("/lifecycle-operations", async (req, res) => {
  try {
    const body = jsonBody(req);
    const action = body.action;
    const operationId = body.operationId;
    const parentOperationId = body.parentOperationId;
    if (typeof action !== "string" || !MACHINE_LOCAL_LIFECYCLE_ACTIONS.has(action)) {
      refuse(res, 400, { code: "unknown_action", error: "Unknown Computer lifecycle action" });
      return;
    }
    if (typeof operationId !== "string" || !LIFECYCLE_UUID_RE.test(operationId)) {
      refuse(res, 400, { code: "invalid_operation_id", error: "Raft couldn't read which start, stop or restart this records. Upgrade Raft on this Computer, then try again." });
      return;
    }
    if (typeof parentOperationId !== "string" || !LIFECYCLE_UUID_RE.test(parentOperationId)) {
      refuse(res, 400, { code: "invalid_parent_operation_id", error: "Raft couldn't read which request this start, stop or restart belongs to. Upgrade Raft on this Computer, then try again." });
      return;
    }
    if (body.targetVersion !== undefined || body.completionMode !== undefined) {
      refuse(res, 400, { code: "invalid_target_version", error: "Only start, stop and restart are recorded here" });
      return;
    }
    const own = await ownComputerOrRefuse(req, res);
    if (!own) return;
    if ((body.machineId !== undefined && body.machineId !== own.machineId)
      || (body.serverId !== undefined && body.serverId !== own.serverId)) {
      refuse(res, 403, { code: "computer_machine_mismatch", error: "A Computer records only its own lifecycle" });
      return;
    }
    const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;
    const routing = await handleMachineLocalRouting(
      req,
      res,
      own.machineId,
      () => orchestrator.hasMachineLocally(own.machineId),
    );
    if (routing === "handled") return;
    const connectionEpoch = routing === "confirmed_local"
      ? orchestrator.getMachineConnectionEpoch?.(own.machineId) ?? null
      : null;
    if (action === "start" && connectionEpoch) {
      refuse(res, 409, { code: "computer_already_online", error: "Computer is already online" });
      return;
    }
    if (action !== "start" && !connectionEpoch) {
      refuse(res, 409, { code: "computer_offline", error: "Computer is not online" });
      return;
    }
    // Under a share lock on this key's live row: a revoke (web, link, detach)
    // updates it first, so a record either commits before it or finds the key
    // revoked and writes nothing.
    const operation = await getDb().transaction(async (tx) => {
      const [live] = await tx
        .select({ id: computers.id })
        .from(computers)
        .where(and(eq(computers.id, own.computerId), isNull(computers.revokedAt)))
        .for("share");
      if (!live) return "revoked" as const;
      return createMachineLocalComputerLifecycleOperation({
        operationId,
        parentOperationId,
        serverId: own.serverId,
        machineId: own.machineId,
        action: action as "start" | "stop" | "restart",
        connectionEpochBefore: connectionEpoch,
      }, { executor: tx });
    });
    if (operation === "revoked") {
      refuse(res, 401, { code: "computer_revoked", error: "This Computer's key was revoked" });
      return;
    }
    if (!operation) {
      refuse(res, 409, { code: "computer_lifecycle_operation_conflict", error: "Operation identity does not match" });
      return;
    }
    addTraceEvent("operation.intent.recorded", {
      operation_id: operation.operationId,
      action,
      server_id: own.serverId,
      machine_id: own.machineId,
      dispatch_mode: "local",
      cause: "machine_local",
    });
    res.status(201).json({ operationId: operation.operationId, action });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to record the Computer lifecycle operation",
      code: "computer_lifecycle_record_failed",
      logPrefix: "[internal.computer] lifecycle-operations failed",
      err,
    });
  }
});

/**
 * GET /internal/computer/self
 *
 * How the server sees this Computer, for `raft-computer doctor`: its own row
 * and machine only, and only what doctor shows (names, ids, how many agents
 * are assigned to the machine). Nothing about other machines or people.
 */
internalComputerRouter.get("/self", async (req, res) => {
  try {
    const own = await ownComputerOrRefuse(req, res);
    if (!own) return;
    const db = getDb();
    const [machine] = await db
      .select({ name: machines.name })
      .from(machines)
      .where(and(eq(machines.id, own.machineId), eq(machines.serverId, own.serverId)))
      .limit(1);
    if (!machine) {
      refuse(res, 409, { code: "machine_binding_missing", error: "This Computer has no machine on the server" });
      return;
    }
    const [count] = await db
      .select({ value: sql<number>`count(*)::int` })
      .from(agents)
      .where(and(eq(agents.serverId, own.serverId), eq(agents.machineId, own.machineId), isNull(agents.deletedAt)));
    res.status(200).json({
      computer: {
        computerId: own.computerId,
        computerName: own.name,
        serverId: own.serverId,
        machineId: own.machineId,
        machineName: machine.name,
        agentCount: Number(count?.value) || 0,
      },
      // #599 PR B: a pending handover of this Computer (whom to, until when),
      // for `raft-computer handover accept` and setup's pointer to it; null
      // when there is none. Absent from older servers.
      pendingHandover: await pendingHandoverOfComputer(own.computerId),
    });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to read this Computer",
      code: "computer_self_failed",
      logPrefix: "[internal.computer] self failed",
      err,
    });
  }
});

/**
 * POST /internal/computer/pairings/already-attached `{ pairingId }` (#171)
 *
 * `raft-computer setup /<slug> --pair <id>` on a machine already attached to
 * that server: no device login starts, so the Add Computer window holding the
 * pairing would wait forever. This Computer's own key reports it instead. The
 * machine and server come from the key's live computers row
 * (ownComputerOrRefuse), never from the body; the pairing id only names which
 * window. Recorded only for a live, unused pairing of the key's own server
 * (computerPairingService reportComputerPairingAlreadyAttached); it grants
 * and approves nothing. Always 200 `{ recorded }` for a Computer key: a
 * pairing that doesn't qualify is traced, never an error for setup.
 */
const pairingReportLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  keyGenerator: (req) => `pairing-report:${req.computerId ?? req.machineId ?? "unknown"}`,
  handler: rateLimitRefusal(
    "computer_pairing_report_rate_limited",
    "This Computer reported to Add Computer windows too often: wait, then try again.",
  ),
});

internalComputerRouter.post("/pairings/already-attached", pairingReportLimiter, async (req, res) => {
  try {
    if (surfaceDisabled(res)) return;
    const own = await ownComputerOrRefuse(req, res);
    if (!own) return;
    const outcome = await reportComputerPairingAlreadyAttached({
      rawPairingId: jsonBody(req).pairingId,
      reporter: { serverId: own.serverId, machineId: own.machineId, computerId: own.computerId },
    });
    // The pairing's owner only (`user:<id>`), by its row id, never the raw id.
    const io = req.app.get("io") as SocketServer | undefined;
    if (io && outcome.outcome === "recorded") {
      io.to(`user:${outcome.userId}`).emit("computer_pairing:already_attached", { pairingRef: outcome.pairingRef });
    } else if (io && outcome.outcome === "conflict") {
      io.to(`user:${outcome.userId}`).emit("computer_pairing:voided", { pairingRef: outcome.pairingRef, reason: "conflict" });
    }
    res.setHeader("Cache-Control", "no-store");
    // Recorded now, or already by this same machine (setup run twice).
    res.status(200).json({ recorded: outcome.outcome === "recorded" || outcome.outcome === "unchanged" });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to report to the Add Computer window",
      code: "computer_pairing_report_failed",
      logPrefix: "[internal.computer] pairing already-attached failed",
      err,
    });
  }
});

/**
 * POST /internal/computer/handover/accept `{ migrateToken }` (#599 PR B)
 *
 * `raft-computer handover accept`: the Computer's current key (the machine's
 * proof) and the designee's migrate token from a grant bound to this
 * Computer's pending handover (their consent). On success the key is rotated
 * in place and the designee is the Attached by (computerHandoverService
 * acceptComputerHandover): 201 `{ apiKey, computerId, machineId, serverId,
 * runnerCredentialGraceSeconds, registrant }`, the new key returned once;
 * `registrant` is `{ moved: true, consequences: string[] }` when the machine
 * row moved to the designee, else `{ moved: false, registeredBy: name|null }`. Every refusal is
 * the same 409 body, whatever the reason (no handover, expired, used,
 * canceled, another Computer's key, not the designee's approval...); the
 * reason goes to the trace as a closed code. Neither the key nor the token is
 * logged.
 */
const HANDOVER_ACCEPT_REFUSAL = {
  code: "handover_not_accepted",
  error: "This Computer can't be handed over to you now. Ask for the handover again, then approve it with the account it names.",
} as const;

internalComputerRouter.post("/handover/accept", async (req, res) => {
  try {
    const migrateToken = (req.body as { migrateToken?: unknown } | undefined)?.migrateToken;
    const result = typeof migrateToken === "string" && migrateToken.length > 0
      ? await acceptComputerHandover({ computerKey: req.computerKey, migrateToken })
      : { ok: false as const, reason: "token_invalid" as const };
    if (!result.ok) {
      addTraceEvent("computer.handover_accept_refused", { reason: result.reason, ...(req.computerId ? { computer_id: req.computerId } : {}) });
      refuse(res, 409, HANDOVER_ACCEPT_REFUSAL);
      return;
    }
    await finishComputerHandoverAccept(result);
    void notifyComputerHandoverAccepted({ serverId: result.serverId, computerName: result.computerName, handover: result.handover });
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json({
      apiKey: result.apiKey, // raw sk_computer_* — returned exactly once
      computerId: result.computerId,
      machineId: result.machineId,
      serverId: result.serverId,
      runnerCredentialGraceSeconds: RUNNER_CREDENTIAL_RENEW_OVERLAP_MS / 1000,
      // The machine row (B3): moved to the designee, with what that means in
      // plain words; or left with whoever registered it (named when that is
      // a third person: the Computer still depends on their account).
      registrant: result.registrant.moved
        ? { moved: true, consequences: result.registrant.consequences }
        : { moved: false, registeredBy: result.registrant.registeredByName },
    });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to accept the handover",
      code: "computer_handover_accept_failed",
      logPrefix: "[internal.computer] handover accept failed",
      err,
    });
  }
});

/**
 * POST /internal/computer/detach
 *
 * `raft-computer detach <server>`: this Computer revokes its own key on this
 * server, with every runner key (`sk_agent_*`) its machine minted, and their
 * connections are closed after commit (computerKeyRevocation.ts, via
 * `detach`). The machine, its agents and their history stay, as with the web
 * revoke; the machine comes back only with a new attach. It reaches nothing
 * else: no other Computer, machine or person. The Computer deletes its local
 * credential only after this answers 200.
 *
 * Gated like the web revoke by the person who attached it (routes/servers.ts
 * revoke-computer-key; Tenny, #triage:d10ace06 msg=670f6e97), or a detach from
 * the command line would get around that gate and the account deletion's:
 * someone else's live agent on the machine (as the machine's person,
 * `machines.user_id`, sees it, as on the web)
 * refuses it, 409 `others_agents_on_computer` with the same `agents` list,
 * until it is moved or the body's `forceAgentIds` names every one of them.
 * Then they are unbound and stopped (not deleted) in the revoke's transaction,
 * audited (`computer.revoke_unbound_others_agents`, via `detach`), and each
 * owner is told after commit. The list is read under the machine row lock
 * (FOR UPDATE) held until commit, so no bind lands in between
 * (computerAgents.ts lockMachineTakingAgents).
 *   { forceAgentIds?: string[] } -> { ok, computerId, machineId, unboundAgentIds }
 */
internalComputerRouter.post("/detach", async (req, res) => {
  // Whose view the 409's agent list and its notice times are in: the machine's person.
  const gate = { attacherUserId: null as string | null };
  try {
    const own = await ownComputerOrRefuse(req, res);
    if (!own) return;
    const rawForce = jsonBody(req).forceAgentIds;
    const forceAgentIds = rawForce === undefined ? [] : parseAgentIdList(rawForce);
    if (!forceAgentIds) {
      refuse(res, 400, { code: "invalid_force_agent_ids", error: "Raft couldn't read which agents to remove from this Computer (at most 200). Check the list of agents, then try again." });
      return;
    }
    const now = currentDate();
    const outcome = await getDb().transaction(async (tx) => {
      // The machine row FOR UPDATE first, as the web revoke takes it (then the Computer row).
      const [machine] = await tx
        .select({ id: machines.id, userId: machines.userId, name: machines.name })
        .from(machines)
        .where(and(eq(machines.id, own.machineId), eq(machines.serverId, own.serverId)))
        .for("update");
      // Then the Computer row FOR UPDATE, held until commit: a revoke that takes no machine lock (the revoke
      // link, the security cascades) either commits first, and this finds the key revoked and unbinds nothing,
      // or waits for this one.
      const [live] = await tx
        .select({ id: computers.id })
        .from(computers)
        .where(and(eq(computers.id, own.computerId), isNull(computers.revokedAt)))
        .for("update");
      let unbound: OthersAgentOnMachine[] = [];
      // A key revoked meanwhile is refused below whatever is on the machine.
      if (machine && live) {
        // "Other people's" as the machine's person sees it (`machines.user_id`), the same rule as the web revoke,
        // even for a legacy machine an admin adopted (whose Computer's attached_by_user_id is the admin).
        gate.attacherUserId = machine.userId;
        unbound = await unbindForcedOthersAgents(tx, { machineId: machine.id, attacherUserId: machine.userId, forceAgentIds, now });
      }
      const operationId = newAuditOperationId();
      if (unbound.length > 0) {
        await recordIntegrationAuditEvent({
          serverId: own.serverId,
          eventType: "computer.revoke_unbound_others_agents",
          outcome: "success",
          // Asked by the Computer itself with its own key, never by a person: the actor is that Computer (a
          // system actor whose id is the Computer's; the audit actor kinds have no machine kind), so the record
          // does not read as the machine's person having done it.
          source: "cli",
          actor: { type: "system", id: own.computerId },
          requester: null,
          target: { type: "machine", id: own.machineId },
          metadata: { agentIds: unbound.map((agent) => agent.id), machineId: own.machineId, computerId: own.computerId, via: "detach", ...serverAuditContextMetadata({ operationId }) },
        }, tx);
      }
      const result = await revokeComputerKeyInTransaction(tx, { computerId: own.computerId, by: { via: "detach" }, now, operationId });
      return {
        result,
        unbound: unbound.map((agent) => ({ agentId: agent.id, ownerUserId: agent.owner?.id ?? null })),
        computerName: machine?.name ?? own.name,
      };
    });
    const { result } = outcome;
    if (!result?.revoked) {
      // Revoked by something else between auth and here: the key is dead, its
      // cascade ran with that revoke (this call repaired anything still live).
      if (result) await closeDeviceSessionKeys(result.reach);
      refuse(res, 401, { code: "computer_revoked", error: "This Computer's key was revoked" });
      return;
    }
    await closeDeviceSessionKeys(result.reach);
    const io = req.app.get("io") as SocketServer | undefined;
    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    await noticeOwnersOfDetachedComputer(io, agentOrchestrator, result.detached);
    // The agents unbound by force are no longer on the machine: their owners are told here.
    for (const agent of outcome.unbound) {
      agentOrchestrator?.evictCache(agent.agentId);
      if (!agent.ownerUserId || !io || !agentOrchestrator) continue;
      await postAgentActionRequiredNotice(io, agentOrchestrator, {
        agentId: agent.agentId,
        ownerUserId: agent.ownerUserId,
        notice: { kind: "computer_detached", computerName: outcome.computerName },
      }).catch((err) => console.warn("[internal.computer] unbound agent notice failed", { agentId: agent.agentId, err: serializeErrorForLog(err) }));
    }
    io?.to(`server:${own.serverId}`).emit("machine:updated", {
      serverId: own.serverId,
      machineId: own.machineId,
    });
    res.status(200).json({ ok: true, computerId: own.computerId, machineId: own.machineId, unboundAgentIds: outcome.unbound.map((agent) => agent.agentId) });
  } catch (err) {
    if (err instanceof OthersAgentsOnComputerError && gate.attacherUserId) {
      // refusal-ok: top-level `agents`, the list the person detaching is shown
      res.status(409).json({
        error: "Other people's agents run on this computer. Ask their owners to move them first, or name them to unbind them.",
        code: "others_agents_on_computer",
        agents: await withOwnerNotifyTimes(gate.attacherUserId, err.agents, currentDate().getTime()),
      });
      return;
    }
    sendJsonServerError(req, res, {
      error: "Failed to detach this Computer",
      code: "computer_detach_failed",
      logPrefix: "[internal.computer] detach failed",
      err,
    });
  }
});

/**
 * GET /internal/computer/agent-migrations/by-id/:migrationId
 *
 * Target import view. The authenticated target Computer can resolve the
 * migration id once server ownership and target-machine binding match.
 */
internalComputerRouter.get("/agent-migrations/by-id/:migrationId", async (req, res) => {
  try {
    const ctx = await targetImportContext(req, res);
    if (!ctx) {
      res.status(500).json({ error: "Computer machine binding missing", code: "machine_binding_missing" });
      return;
    }
    const view = await getAgentMigrationTargetImport({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      targetMachineId: ctx.targetMachineId,
    });
    sendMigrationTargetImport(res, view);
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/transport-lost", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    if (!ctx) {
      res.status(500).json({ error: "Computer machine binding missing", code: "machine_binding_missing" });
      return;
    }
    const body = jsonBody(req);
    const code = typeof body.code === "string"
      && AGENT_MIGRATION_TRANSPORT_FAILURE_CODES.has(body.code as AgentMigrationTransportFailureCode)
      ? body.code as AgentMigrationTransportFailureCode
      : "MIGRATION_TRANSPORT_LOST";
    const message = typeof body.message === "string" && body.message.length > 0
      ? body.message.slice(0, 500)
      : null;
    // Newer daemons also send the unfiltered cause; older ones only send `code`.
    const detailCode = typeof body.detailCode === "string"
      && AGENT_MIGRATION_TRANSPORT_DETAIL_CODE_PATTERN.test(body.detailCode)
      ? body.detailCode
      : null;
    const transportGeneration = typeof body.transportGeneration === "string" && body.transportGeneration.length <= 200
      ? body.transportGeneration
      : null;
    const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    // The reporter is connected (it is sending this); as the source its
    // capabilities pick the next step a size failure's receipt offers.
    const reporterTransport = await orchestrator?.getMachineMigrationTransport(ctx.machineId);
    const migration = await markAgentMigrationTransportLostForComputer({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      machineId: ctx.machineId,
      code,
      detailCode,
      transportGeneration,
      message,
      reporterMigrationCapabilities: reporterTransport?.capabilities ?? null,
    });
    await emitAgentMigrationUpdated(req.app.get("io") as SocketServer | undefined, migration);
    if (agentMigrationSizeFailureNeedsConfigPush(migration)) {
      // The size failure is in the agent's migrationReadiness now (its config
      // revision moved with the failure). Best effort: a later start carries it too.
      try {
        await orchestrator?.applyAgentConfig(migration.agentId);
      } catch (err) {
        addTraceEvent("server.agent.migration_readiness_push_failed", {
          agent_id: migration.agentId,
          migration_id: migration.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    res.status(200).json({
      ok: true,
      migration: {
        id: migration.id,
        state: migration.state,
        failureReason: migration.failureReason,
        transportErrorCode: migration.transportErrorCode,
      },
    });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/cancel-ack", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    if (!ctx) {
      res.status(500).json({ error: "Computer machine binding missing", code: "machine_binding_missing" });
      return;
    }
    const body = jsonBody(req);
    const migrationRef = requiredString(body, "migrationRef");
    const transportGeneration = requiredString(body, "transportGeneration");
    const cancelGeneration = requiredString(body, "cancelGeneration");
    const role = body.role === "source" || body.role === "target" ? body.role : null;
    const outcome = body.outcome === "cleaned" || body.outcome === "stopped" || body.outcome === "needs_attention"
      ? body.outcome
      : null;
    if (!migrationRef || !transportGeneration || !cancelGeneration || !role || !outcome) {
      refuse(res, 400, {
        code: "migration_cancel_ack_input_required",
        error: "Raft couldn't read this Computer's report on the cancelled move. Upgrade Raft on this Computer, then try again.",
      });
      return;
    }
    const migration = await acknowledgeAgentMigrationCancellation({
      migrationId: req.params.migrationId,
      migrationRef,
      transportGeneration,
      cancelGeneration,
      serverId: ctx.serverId,
      machineId: ctx.machineId,
      role,
      outcome,
      errorCode: typeof body.errorCode === "string" ? body.errorCode.slice(0, 100) : null,
      errorMessage: typeof body.errorMessage === "string" ? body.errorMessage.slice(0, 500) : null,
    });
    await emitAgentMigrationUpdated(req.app.get("io") as SocketServer | undefined, migration);
    res.status(200).json({
      ok: true,
      migration: {
        migrationRef: migration.supportRef,
        state: migration.state,
        revision: migration.revision,
        disposition: migration.cancelDisposition,
      },
    });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/source-quiesced", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    if (!ctx || !token) {
      res.status(token ? 500 : 401).json({ error: token ? "Computer machine binding missing" : "Migration transport token missing", code: token ? "machine_binding_missing" : "migration_transport_token_missing" });
      return;
    }
    const body = jsonBody(req);
    const receipt = body.receipt;
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
      refuse(res, 400, { code: "migration_source_quiesce_receipt_required", error: "Raft couldn't read this Computer's report that the agent stopped for the move. Upgrade Raft on this Computer, then try again." });
      return;
    }
    const migration = await recordAgentMigrationSourceQuiesced({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      sourceMachineId: ctx.machineId,
      transportToken: token,
      receipt: receipt as AgentMigrationSourceQuiesceReceipt,
    });
    await emitAgentMigrationUpdated(req.app.get("io") as SocketServer | undefined, migration);
    res.status(200).json({ ok: true, migrationGeneration: migration.transportGeneration, leaseId: migration.transportLeaseId });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

// Bundle encryption (#wg-agent-migration:#35 §4.2): the target posts its
// X25519 public key for the generation (first one stands), the source reads
// it before it stops the agent. Only an encrypted migration has one; only
// public keys pass here.
internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/target-key", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    if (!ctx || !token) {
      res.status(token ? 500 : 401).json({ error: token ? "Computer machine binding missing" : "Migration transport token missing", code: token ? "machine_binding_missing" : "migration_transport_token_missing" });
      return;
    }
    const registered = await registerAgentMigrationTargetKey({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      targetMachineId: ctx.machineId,
      transportToken: token,
      body: jsonBody(req),
    });
    res.status(200).json({ ok: true, migrationGeneration: registered.migration.transportGeneration, changed: registered.changed });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.get("/agent-migrations/by-id/:migrationId/resumable/target-key", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    if (!ctx || !token || req.query.role !== "source") {
      res.status(!token ? 401 : req.query.role !== "source" ? 400 : 500).json({ error: !token ? "Migration transport token missing" : req.query.role !== "source" ? "Only the sending Computer reads the receiving Computer's key. Upgrade Raft on this Computer, then try again." : "Computer machine binding missing", code: !token ? "migration_transport_token_missing" : req.query.role !== "source" ? "migration_role_required" : "machine_binding_missing" });
      return;
    }
    const key = await getAgentMigrationTargetKey({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      sourceMachineId: ctx.machineId,
      transportToken: token,
    });
    res.status(200).json({ ok: true, migrationGeneration: key.migrationGeneration, publicKey: key.publicKey });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

// Two-pass move (#wg-agent-migration:#32 §C2): the source starts and ends
// pass 1 while the agent still runs. Only for a migration whose lease carries
// `precopy`; the end answers with the drain window the source has from now.
internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/precopy/begin", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    if (!ctx || !token) {
      res.status(token ? 500 : 401).json({ error: token ? "Computer machine binding missing" : "Migration transport token missing", code: token ? "machine_binding_missing" : "migration_transport_token_missing" });
      return;
    }
    const migration = await recordAgentMigrationPrecopyBegin({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      sourceMachineId: ctx.machineId,
      transportToken: token,
      body: jsonBody(req),
    });
    res.status(200).json({
      ok: true,
      precopyStartedAt: migration.precopyStartedAt!.toISOString(),
      precopyDeadlineAt: migration.precopyDeadlineAt!.toISOString(),
    });
  } catch (err) {
    if (err instanceof AgentMigrationPrecopyClosedError) {
      // Pass 1 is over (begin timeout included): the source moves the
      // workspace in one pass and drains until `sourceDrainUntil` (as the
      // end answers; null: stop at once), not to its lease's budget end.
      if (err.changed) await emitAgentMigrationUpdated(req.app.get("io") as SocketServer | undefined, err.migration);
      // refusal-ok: top-level `sourceDrainUntil`, read by the daemon as /precopy/end's
      res.status(409).json({
        error: "Pass 1 is over for this migration; move the workspace in one pass",
        code: "migration_precopy_closed",
        sourceDrainUntil: err.sourceDrainUntil?.toISOString() ?? null,
      });
      return;
    }
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/precopy/end", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    if (!ctx || !token) {
      res.status(token ? 500 : 401).json({ error: token ? "Computer machine binding missing" : "Migration transport token missing", code: token ? "machine_binding_missing" : "migration_transport_token_missing" });
      return;
    }
    const ended = await recordAgentMigrationPrecopyEnd({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      sourceMachineId: ctx.machineId,
      transportToken: token,
      body: jsonBody(req),
    });
    if (ended.changed) await emitAgentMigrationUpdated(req.app.get("io") as SocketServer | undefined, ended.migration);
    const drainUntil = sourceDrainUntil(ended.migration);
    res.status(200).json({
      ok: true,
      precopyEndedAt: ended.migration.precopyEndedAt?.toISOString() ?? null,
      // Replaces the lease's `sourceDrainUntil` for this migration; null: stop at once.
      sourceDrainUntil: drainUntil?.toISOString() ?? null,
      prepDeadlineAt: ended.migration.prepDeadlineAt.toISOString(),
    });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

// Two-pass move, pass 1's own transfer (#wg-agent-migration:#32 §C2, §C8):
// the same steps as the single-pass routes below, under /resumable/precopy/,
// with pass 1's control and chunk set. Source writes only while pass 1 is
// open; the target downloads and reports it staged once the upload is complete.
internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/precopy/stream-chunks/:chunkIndex", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    const body = jsonBody(req);
    const migrationGeneration = requiredString(body, "migrationGeneration");
    const leaseId = requiredString(body, "leaseId");
    const sha256 = requiredString(body, "sha256");
    if (!ctx || !token || !migrationGeneration || !leaseId || !sha256) {
      res.status(!token ? 401 : 400).json({ error: !token ? "Migration transport token missing" : "Streamed chunk is invalid", code: !token ? "migration_transport_token_missing" : "migration_streamed_chunk_invalid" });
      return;
    }
    const result = await prepareAgentMigrationPrecopyStreamedChunk({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      sourceMachineId: ctx.machineId,
      transportToken: token,
      migrationGeneration,
      leaseId,
      chunkIndex: Number(req.params.chunkIndex),
      sizeBytes: body.sizeBytes as number,
      sha256,
    });
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/precopy/chunks/:chunkIndex/receipt", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    const body = jsonBody(req);
    const role = body.role === "source" || body.role === "target" ? body.role : null;
    const chunkIndex = Number(req.params.chunkIndex);
    const migrationGeneration = requiredString(body, "migrationGeneration");
    const leaseId = requiredString(body, "leaseId");
    const sha256 = requiredString(body, "sha256");
    const sizeBytes = body.sizeBytes;
    if (!ctx || !token || !role || !migrationGeneration || !leaseId || !sha256 || !Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || !Number.isSafeInteger(sizeBytes) || (sizeBytes as number) <= 0) {
      res.status(!token ? 401 : 400).json({ error: !token ? "Migration transport token missing" : "Chunk receipt is invalid", code: !token ? "migration_transport_token_missing" : "migration_chunk_receipt_invalid" });
      return;
    }
    const result = await recordAgentMigrationPrecopyChunkReceipt({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      machineId: ctx.machineId,
      role,
      transportToken: token,
      migrationGeneration,
      leaseId,
      chunkIndex,
      sizeBytes: sizeBytes as number,
      sha256,
      etag: typeof body.etag === "string" ? body.etag.slice(0, 256) : null,
    });
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/precopy/control", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    if (!ctx || !token) {
      res.status(token ? 500 : 401).json({ error: token ? "Computer machine binding missing" : "Migration transport token missing", code: token ? "machine_binding_missing" : "migration_transport_token_missing" });
      return;
    }
    const control = jsonBody(req).control;
    if (!control || typeof control !== "object" || Array.isArray(control)) {
      refuse(res, 400, { code: "migration_control_manifest_required", error: "Raft couldn't read the list of files for this move. Upgrade Raft on this Computer, then try again." });
      return;
    }
    const registered = await registerAgentMigrationPrecopyControlManifest({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      sourceMachineId: ctx.machineId,
      transportToken: token,
      control: control as AgentMigrationControlManifest,
    });
    res.status(200).json({
      ok: true,
      controlSha256: registered.controlSha256,
      missingChunkIndexes: registered.missingChunkIndexes,
    });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.get("/agent-migrations/by-id/:migrationId/resumable/precopy/control", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    const role = req.query.role === "source" || req.query.role === "target" ? req.query.role : null;
    if (!ctx || !token || !role) {
      res.status(!token ? 401 : !role ? 400 : 500).json({ error: !token ? "Migration transport token missing" : !role ? "Raft couldn't read whether this Computer is sending or receiving the agent. Upgrade Raft on this Computer, then try again." : "Computer machine binding missing", code: !token ? "migration_transport_token_missing" : !role ? "migration_role_required" : "machine_binding_missing" });
      return;
    }
    const result = await getAgentMigrationPrecopyControl({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      machineId: ctx.machineId,
      role,
      transportToken: token,
    });
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.get("/agent-migrations/by-id/:migrationId/resumable/precopy/chunks", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    const cursor = req.query.cursor === undefined ? undefined : Number(req.query.cursor);
    if (!ctx || !token || (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0))) {
      res.status(!token ? 401 : cursor !== undefined ? 400 : 500).json({ error: !token ? "Migration transport token missing" : cursor !== undefined ? "Raft couldn't read where to continue the file list for this move. Upgrade Raft on this Computer, then try again." : "Computer machine binding missing", code: !token ? "migration_transport_token_missing" : cursor !== undefined ? "migration_cursor_invalid" : "machine_binding_missing" });
      return;
    }
    const plan = await planAgentMigrationPrecopyChunkDownloads({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      targetMachineId: ctx.machineId,
      transportToken: token,
      cursor,
    });
    res.status(200).json({ ok: true, ...plan });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/precopy/upload-complete", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    const body = jsonBody(req);
    const migrationGeneration = requiredString(body, "migrationGeneration");
    const leaseId = requiredString(body, "leaseId");
    const controlSha256 = requiredString(body, "controlSha256");
    if (!ctx || !token || !migrationGeneration || !leaseId || !controlSha256) {
      res.status(!token ? 401 : 400).json({ error: !token ? "Migration transport token missing" : "Upload completion is invalid", code: !token ? "migration_transport_token_missing" : "migration_upload_completion_invalid" });
      return;
    }
    const completed = await completeAgentMigrationPrecopyUpload({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      sourceMachineId: ctx.machineId,
      transportToken: token,
      migrationGeneration,
      leaseId,
      controlSha256,
    });
    res.status(200).json({ ok: true, uploadCompletedAt: completed.migration.precopyUploadCompletedAt!.toISOString() });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/precopy/target-staged", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    if (!ctx || !token) {
      res.status(token ? 500 : 401).json({ error: token ? "Computer machine binding missing" : "Migration transport token missing", code: token ? "machine_binding_missing" : "migration_transport_token_missing" });
      return;
    }
    const staged = await recordAgentMigrationPrecopyTargetStaged({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      targetMachineId: ctx.machineId,
      transportToken: token,
      body: jsonBody(req),
    });
    // null: too late (pass 2 is already under way); the target merges nothing.
    res.status(200).json({ ok: true, targetStagedAt: staged.migration.precopyTargetStagedAt?.toISOString() ?? null });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

// The target could not stage pass 1: pass 1 ends now (the move goes single
// pass), so the source stops waiting for target-staged.
internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/precopy/target-failed", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    if (!ctx || !token) {
      res.status(token ? 500 : 401).json({ error: token ? "Computer machine binding missing" : "Migration transport token missing", code: token ? "machine_binding_missing" : "migration_transport_token_missing" });
      return;
    }
    const failed = await recordAgentMigrationPrecopyTargetFailed({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      targetMachineId: ctx.machineId,
      transportToken: token,
      body: jsonBody(req),
    });
    if (failed.changed) await emitAgentMigrationUpdated(req.app.get("io") as SocketServer | undefined, failed.migration);
    // targetStagedAt set: an earlier staged report stands (its response was
    // lost), and the target keeps its staging for pass 2 (Tenny on #17750).
    res.status(200).json({
      ok: true,
      precopyEndedAt: failed.migration.precopyEndedAt?.toISOString() ?? null,
      targetStagedAt: failed.migration.precopyTargetStagedAt?.toISOString() ?? null,
    });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

// Two-pass move, pass 2's retransmit rounds (PLAN-twopass PR 5): the target
// asks for the final-manifest entries its merged staging does not match; the
// source, polling, uploads them as a small bundle of their own; the target
// downloads it. Between the upload's completion and the flip only.
internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/precopy/retransmit-request", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    if (!ctx || !token) {
      res.status(token ? 500 : 401).json({ error: token ? "Computer machine binding missing" : "Migration transport token missing", code: token ? "machine_binding_missing" : "migration_transport_token_missing" });
      return;
    }
    const requested = await requestAgentMigrationPrecopyRetransmit({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      targetMachineId: ctx.machineId,
      transportToken: token,
      body: jsonBody(req),
    });
    res.status(200).json({ ok: true, round: requested.round.round, requestedAt: requested.round.requestedAt });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.get("/agent-migrations/by-id/:migrationId/resumable/precopy/retransmit-request", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    if (!ctx || !token) {
      res.status(token ? 500 : 401).json({ error: token ? "Computer machine binding missing" : "Migration transport token missing", code: token ? "machine_binding_missing" : "migration_transport_token_missing" });
      return;
    }
    const result = await getAgentMigrationPrecopyRetransmitRequest({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      sourceMachineId: ctx.machineId,
      transportToken: token,
    });
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/precopy/retransmit/:round/stream-chunks/:chunkIndex", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    const body = jsonBody(req);
    const migrationGeneration = requiredString(body, "migrationGeneration");
    const leaseId = requiredString(body, "leaseId");
    const sha256 = requiredString(body, "sha256");
    if (!ctx || !token || !migrationGeneration || !leaseId || !sha256) {
      res.status(!token ? 401 : 400).json({ error: !token ? "Migration transport token missing" : "Streamed chunk is invalid", code: !token ? "migration_transport_token_missing" : "migration_streamed_chunk_invalid" });
      return;
    }
    const result = await prepareAgentMigrationPrecopyRetransmitChunk({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      sourceMachineId: ctx.machineId,
      transportToken: token,
      migrationGeneration,
      leaseId,
      round: Number(req.params.round),
      chunkIndex: Number(req.params.chunkIndex),
      sizeBytes: body.sizeBytes as number,
      sha256,
    });
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/precopy/retransmit/:round/control", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    const body = jsonBody(req);
    const migrationGeneration = requiredString(body, "migrationGeneration");
    const leaseId = requiredString(body, "leaseId");
    const control = body.control;
    if (!ctx || !token || !migrationGeneration || !leaseId || !control || typeof control !== "object") {
      res.status(!token ? 401 : 400).json({ error: !token ? "Migration transport token missing" : "Migration control manifest is invalid", code: !token ? "migration_transport_token_missing" : "migration_control_manifest_invalid" });
      return;
    }
    const completed = await completeAgentMigrationPrecopyRetransmit({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      sourceMachineId: ctx.machineId,
      transportToken: token,
      migrationGeneration,
      leaseId,
      round: Number(req.params.round),
      control: control as AgentMigrationControlManifest,
    });
    res.status(200).json({ ok: true, controlSha256: completed.controlSha256 });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.get("/agent-migrations/by-id/:migrationId/resumable/precopy/retransmit/:round", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    if (!ctx || !token) {
      res.status(token ? 500 : 401).json({ error: token ? "Computer machine binding missing" : "Migration transport token missing", code: token ? "machine_binding_missing" : "migration_transport_token_missing" });
      return;
    }
    const result = await getAgentMigrationPrecopyRetransmit({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      targetMachineId: ctx.machineId,
      transportToken: token,
      round: Number(req.params.round),
    });
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/source-progress", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    if (!ctx || !token) {
      res.status(token ? 500 : 401).json({ error: token ? "Computer machine binding missing" : "Migration transport token missing", code: token ? "machine_binding_missing" : "migration_transport_token_missing" });
      return;
    }
    const recorded = await recordAgentMigrationSourceBuildProgress({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      sourceMachineId: ctx.machineId,
      transportToken: token,
      report: jsonBody(req),
    });
    res.status(200).json({
      ok: true,
      advanced: recorded.advanced,
      prepDeadlineAt: recorded.migration.prepDeadlineAt.toISOString(),
    });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/control", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    if (!ctx || !token) {
      res.status(token ? 500 : 401).json({ error: token ? "Computer machine binding missing" : "Migration transport token missing", code: token ? "machine_binding_missing" : "migration_transport_token_missing" });
      return;
    }
    const control = jsonBody(req).control;
    if (!control || typeof control !== "object" || Array.isArray(control)) {
      refuse(res, 400, { code: "migration_control_manifest_required", error: "Raft couldn't read the list of files for this move. Upgrade Raft on this Computer, then try again." });
      return;
    }
    const registered = await registerAgentMigrationControlManifest({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      sourceMachineId: ctx.machineId,
      transportToken: token,
      control: control as AgentMigrationControlManifest,
    });
    await emitAgentMigrationUpdated(
      req.app.get("io") as SocketServer | undefined,
      registered.migration,
    );
    res.status(200).json({
      ok: true,
      controlSha256: registered.controlSha256,
      missingChunkIndexes: registered.missingChunkIndexes,
    });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.get("/agent-migrations/by-id/:migrationId/resumable/control", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    const role = req.query.role === "source" || req.query.role === "target" ? req.query.role : null;
    if (!ctx || !token || !role) {
      res.status(!token ? 401 : !role ? 400 : 500).json({ error: !token ? "Migration transport token missing" : !role ? "Raft couldn't read whether this Computer is sending or receiving the agent. Upgrade Raft on this Computer, then try again." : "Computer machine binding missing", code: !token ? "migration_transport_token_missing" : !role ? "migration_role_required" : "machine_binding_missing" });
      return;
    }
    const result = await getAgentMigrationResumableControl({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      machineId: ctx.machineId,
      role,
      transportToken: token,
    });
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.get("/agent-migrations/by-id/:migrationId/resumable/chunks", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    const role = req.query.role === "source" || req.query.role === "target" ? req.query.role : null;
    const cursor = req.query.cursor === undefined ? undefined : Number(req.query.cursor);
    if (!ctx || !token || !role || (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0))) {
      res.status(!token ? 401 : !role || cursor !== undefined ? 400 : 500).json({ error: !token ? "Migration transport token missing" : !role ? "Raft couldn't read whether this Computer is sending or receiving the agent. Upgrade Raft on this Computer, then try again." : cursor !== undefined ? "Raft couldn't read where to continue the file list for this move. Upgrade Raft on this Computer, then try again." : "Computer machine binding missing", code: !token ? "migration_transport_token_missing" : !role ? "migration_role_required" : cursor !== undefined ? "migration_cursor_invalid" : "machine_binding_missing" });
      return;
    }
    const plan = await planAgentMigrationChunkTransfers({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      machineId: ctx.machineId,
      role,
      transportToken: token,
      cursor,
    });
    res.status(200).json({ ok: true, ...plan });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

// Streamed bundles: the source asks for an upload URL for each chunk as soon
// as it is packed, before the control manifest exists.
internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/stream-chunks/:chunkIndex", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    const body = jsonBody(req);
    const migrationGeneration = requiredString(body, "migrationGeneration");
    const leaseId = requiredString(body, "leaseId");
    const sha256 = requiredString(body, "sha256");
    if (!ctx || !token || !migrationGeneration || !leaseId || !sha256) {
      res.status(!token ? 401 : 400).json({ error: !token ? "Migration transport token missing" : "Streamed chunk is invalid", code: !token ? "migration_transport_token_missing" : "migration_streamed_chunk_invalid" });
      return;
    }
    const result = await prepareAgentMigrationStreamedChunk({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      sourceMachineId: ctx.machineId,
      transportToken: token,
      migrationGeneration,
      leaseId,
      chunkIndex: Number(req.params.chunkIndex),
      sizeBytes: body.sizeBytes as number,
      sha256,
    });
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/chunks/:chunkIndex/receipt", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    const body = jsonBody(req);
    const role = body.role === "source" || body.role === "target" ? body.role : null;
    const chunkIndex = Number(req.params.chunkIndex);
    const migrationGeneration = requiredString(body, "migrationGeneration");
    const leaseId = requiredString(body, "leaseId");
    const sha256 = requiredString(body, "sha256");
    const sizeBytes = body.sizeBytes;
    if (!ctx || !token || !role || !migrationGeneration || !leaseId || !sha256 || !Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || !Number.isSafeInteger(sizeBytes) || (sizeBytes as number) <= 0) {
      res.status(!token ? 401 : 400).json({ error: !token ? "Migration transport token missing" : "Chunk receipt is invalid", code: !token ? "migration_transport_token_missing" : "migration_chunk_receipt_invalid" });
      return;
    }
    const result = await recordAgentMigrationChunkReceipt({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      machineId: ctx.machineId,
      role,
      transportToken: token,
      migrationGeneration,
      leaseId,
      chunkIndex,
      sizeBytes: sizeBytes as number,
      sha256,
      etag: typeof body.etag === "string" ? body.etag.slice(0, 256) : null,
    });
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/resumable/upload-complete", async (req, res) => {
  try {
    const ctx = await computerMigrationContext(req, res);
    const token = migrationTransportToken(req);
    const body = jsonBody(req);
    const migrationGeneration = requiredString(body, "migrationGeneration");
    const leaseId = requiredString(body, "leaseId");
    const controlSha256 = requiredString(body, "controlSha256");
    if (!ctx || !token || !migrationGeneration || !leaseId || !controlSha256) {
      res.status(!token ? 401 : 400).json({ error: !token ? "Migration transport token missing" : "Upload completion is invalid", code: !token ? "migration_transport_token_missing" : "migration_upload_completion_invalid" });
      return;
    }
    const migration = await completeAgentMigrationResumableUpload({
      migrationId: req.params.migrationId,
      serverId: ctx.serverId,
      sourceMachineId: ctx.machineId,
      transportToken: token,
      migrationGeneration,
      leaseId,
      controlSha256,
    });
    await emitAgentMigrationUpdated(req.app.get("io") as SocketServer | undefined, migration);
    res.status(200).json({ ok: true, state: migration.state, manifestSha256: migration.manifestSha256 });
  } catch (err) {
    sendMigrationError(res, err);
  }
});

// Target-side steps (start import, flip, arrived). Only the authenticated
// target Computer may drive them; every call echoes the current
// migrationGeneration and receives the next one back.
internalComputerRouter.post("/agent-migrations/by-id/:migrationId/start-transfer", async (req, res) => {
  try {
    const ctx = await targetImportContext(req, res);
    if (!ctx) {
      res.status(500).json({ error: "Computer machine binding missing", code: "machine_binding_missing" });
      return;
    }
    const migrationGeneration = requiredString(jsonBody(req), "migrationGeneration");
    if (!migrationGeneration) {
      refuse(res, 400, { code: "migration_generation_required", error: "Raft couldn't read which attempt of this move the request is for. Upgrade Raft on this Computer, then try again." });
      return;
    }
    const view = await startAgentMigrationTargetImport({
      migrationId: req.params.migrationId,
      migrationGeneration,
      serverId: ctx.serverId,
      targetMachineId: ctx.targetMachineId,
    });
    await emitAgentMigrationUpdatedByRef(req.app.get("io") as SocketServer | undefined, ctx.serverId, view.migrationRef);
    sendMigrationTargetImport(res, view);
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/flip-machine", async (req, res) => {
  try {
    const ctx = await targetImportContext(req, res);
    if (!ctx) {
      res.status(500).json({ error: "Computer machine binding missing", code: "machine_binding_missing" });
      return;
    }
    const migrationGeneration = requiredString(jsonBody(req), "migrationGeneration");
    if (!migrationGeneration) {
      refuse(res, 400, { code: "migration_generation_required", error: "Raft couldn't read which attempt of this move the request is for. Upgrade Raft on this Computer, then try again." });
      return;
    }
    const view = await flipAgentMigrationTargetImport({
      migrationId: req.params.migrationId,
      migrationGeneration,
      serverId: ctx.serverId,
      targetMachineId: ctx.targetMachineId,
    });
    // The flip revoked the source's runner credentials: close their open streams.
    await broadcastAgentCredentialRevocation(view.agentId);
    await emitAgentMigrationUpdatedByRef(req.app.get("io") as SocketServer | undefined, ctx.serverId, view.migrationRef);
    // task #1357 item 1: another Computer: the Raft-defaults signal changes.
    await (req.app.get("agentOrchestrator") as AgentOrchestrator | undefined)?.notifyModelLimitsChanged?.({ agentIds: [view.agentId] });
    sendMigrationTargetImport(res, view);
  } catch (err) {
    sendMigrationError(res, err);
  }
});

internalComputerRouter.post("/agent-migrations/by-id/:migrationId/arrived", async (req, res) => {
  try {
    const ctx = await targetImportContext(req, res);
    if (!ctx) {
      res.status(500).json({ error: "Computer machine binding missing", code: "machine_binding_missing" });
      return;
    }
    const body = jsonBody(req);
    const migrationGeneration = requiredString(body, "migrationGeneration");
    if (!migrationGeneration) {
      refuse(res, 400, { code: "migration_generation_required", error: "Raft couldn't read which attempt of this move the request is for. Upgrade Raft on this Computer, then try again." });
      return;
    }
    const reportPath = body.reportPath === undefined || body.reportPath === null ? null : requiredString(body, "reportPath");
    const reportSha256 = body.reportSha256 === undefined || body.reportSha256 === null ? null : requiredString(body, "reportSha256");
    if (body.reportPath !== undefined && body.reportPath !== null && !reportPath) {
      refuse(res, 400, { code: "report_path_invalid", error: "Raft couldn't read where this Computer saved the move's report. Upgrade Raft on this Computer, then try again." });
      return;
    }
    if (body.reportSha256 !== undefined && body.reportSha256 !== null && !reportSha256) {
      refuse(res, 400, { code: "report_sha256_invalid", error: "Raft couldn't read the checksum of the move's report. Upgrade Raft on this Computer, then try again." });
      return;
    }
    // The flip already committed: a skippedLinks report this Server cannot read
    // is left out of the receipt rather than failing the arrival.
    const skippedLinksParsed = body.skippedLinks === undefined || body.skippedLinks === null
      ? null
      : agentMigrationSkippedLinksSchema.safeParse(body.skippedLinks);
    const skippedLinks = skippedLinksParsed?.data ?? null;
    if (skippedLinksParsed && !skippedLinksParsed.success) {
      addTraceEvent("server.agent_migration.skipped_links_invalid", { migration_id: req.params.migrationId });
    }
    const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    const arrivalStartedAt = currentDate();
    const current = await assertAgentMigrationTargetArrivalArchivable({
      migrationId: req.params.migrationId,
      migrationGeneration,
      serverId: ctx.serverId,
      targetMachineId: ctx.targetMachineId,
      now: arrivalStartedAt,
    });
    const archiveConfirmedAt = currentDate();
    let arrivalGeneration = current.migrationGeneration;
    const archive = await archiveMigrationSourceWorkspace(orchestrator, current);
    if (archive.ok) {
      const archived = await recordAgentMigrationSourceWorkspaceArchived({
        migrationId: req.params.migrationId,
        migrationGeneration: current.migrationGeneration,
        serverId: ctx.serverId,
        targetMachineId: ctx.targetMachineId,
        now: archiveConfirmedAt,
      });
      arrivalGeneration = archived.migrationGeneration;
    } else {
      // The flip already committed: the agent belongs to the target. Leave the
      // source copy to the background retry instead of failing the migration.
      await recordAgentMigrationSourceArchiveAttemptFailed({
        migrationId: current.migrationId,
        errorCode: archive.errorCode,
        now: archiveConfirmedAt,
      });
    }
    const arrival = await markAgentMigrationTargetImportArrived({
      migrationId: req.params.migrationId,
      migrationGeneration: arrivalGeneration,
      serverId: ctx.serverId,
      targetMachineId: ctx.targetMachineId,
      reportPath,
      reportSha256,
      skippedLinks,
      now: archiveConfirmedAt,
    });
    const arrived = arrival.migration;
    const io = req.app.get("io") as SocketServer | undefined;
    await emitAgentMigrationUpdatedByRef(io, ctx.serverId, arrived.migrationRef);
    if (arrival.autoStart !== "dispatch") {
      sendMigrationTargetImport(res, arrived);
      return;
    }

    if (!orchestrator || typeof orchestrator.startAgent !== "function") {
      const failed = await recordAgentMigrationAutoStartFailure({
        migrationId: arrived.migrationId,
        agentId: arrived.agentId,
        targetMachineId: arrived.targetMachineId,
        stage: "orchestrator",
        code: "orchestrator_unavailable",
      });
      await emitAgentMigrationUpdatedByRef(io, ctx.serverId, arrived.migrationRef);
      sendMigrationTargetImport(res, {
        ...arrived,
        state: failed.state,
        migrationGeneration: `agent_migration:${failed.id}:${failed.revision}`,
      });
      return;
    }

    let completedView: AgentMigrationTargetImportView;
    try {
      const startResult = await orchestrator.startAgent(arrived.agentId);
      if (startResult.outcome !== "dispatched") {
        const failed = await recordAgentMigrationAutoStartFailure({
          migrationId: arrived.migrationId,
          agentId: arrived.agentId,
          targetMachineId: arrived.targetMachineId,
          stage: "start_agent",
          code: "start_not_dispatched",
        });
        await emitAgentMigrationUpdatedByRef(io, ctx.serverId, arrived.migrationRef);
        sendMigrationTargetImport(res, {
          ...arrived,
          state: failed.state,
          migrationGeneration: `agent_migration:${failed.id}:${failed.revision}`,
        });
        return;
      }
      const completed = await completeAgentMigrationAutoStart({
        migrationId: arrived.migrationId,
        agentId: arrived.agentId,
        targetMachineId: arrived.targetMachineId,
      });
      await emitAgentMigrationUpdatedByRef(io, ctx.serverId, arrived.migrationRef);
      completedView = {
        ...arrived,
        state: completed.state,
        migrationGeneration: `agent_migration:${completed.id}:${completed.revision}`,
      };
    } catch (err) {
      console.error("internal.computer.agent-migrations auto-start error:", err);
      const failed = await recordAgentMigrationAutoStartFailure({
        migrationId: arrived.migrationId,
        agentId: arrived.agentId,
        targetMachineId: arrived.targetMachineId,
        stage: "start_agent",
        code: "start_threw",
      });
      await emitAgentMigrationUpdatedByRef(io, ctx.serverId, arrived.migrationRef);
      sendMigrationTargetImport(res, {
        ...arrived,
        state: failed.state,
        migrationGeneration: `agent_migration:${failed.id}:${failed.revision}`,
      });
      return;
    }
    sendMigrationTargetImport(res, completedView);
  } catch (err) {
    sendMigrationError(res, err);
  }
});

/**
 * GET /internal/computer/runners
 *
 * task #30 PR-C (RFC v0.8 §12) — list the runners on the Computer's
 * bound server.
 *
 * §12 CONTROL-PLANE WHITELIST IS ENFORCED HERE, SERVER-SIDE. The drizzle
 * SELECT projects ONLY the safe control-plane fields below; the raw
 * `agents` row is never loaded and never serialized. This is
 * defense-in-depth, NOT a client-side filter: even a tampered/forged
 * client cannot make the server emit `sessionId`, `envVars`,
 * `description`, internal ids, etc. — they are not in the query at all.
 * Adding a field here is the ONLY way to widen the surface, which makes
 * the whitelist auditable in one place.
 *
 * Always the authenticated machine's runners. `scope=server` (sent by
 * `raft-computer runners list --all`) is still accepted but no longer widens the
 * list to every agent on the server (#proj-raft-computer:8e6a4629).
 */
const RUNNER_LIST_WHITELIST = ["agentId", "name", "status", "model", "runtime"] as const;

internalComputerRouter.get("/runners", async (req, res) => {
  try {
    const serverId = req.serverId;
    if (!serverId) {
      res.status(500).json({ error: "Computer authentication state missing" });
      return;
    }
    const scope = typeof req.query.scope === "string" ? req.query.scope : null;
    if (scope && scope !== "machine" && scope !== "server") {
      refuse(res, 400, { code: "invalid_scope", error: "Raft lists the agents on this Computer or on the whole server, nothing else. Ask for one of those." });
      return;
    }
    const db = getDb();
    let machineId: string | null = req.machineId ?? null;
    if (!machineId) {
      if (!req.computerId) {
        res.status(500).json({ error: "Computer authentication state missing", code: "computer_binding_missing" });
        return;
      }
      const [computer] = await db
        .select({ machineId: computers.machineId })
        .from(computers)
        .where(eq(computers.id, req.computerId));
      machineId = computer?.machineId ?? null;
    }
    if (!machineId) {
      res.status(500).json({ error: "Computer machine binding missing", code: "machine_binding_missing" });
      return;
    }
    const conditions = [
      eq(agents.serverId, serverId),
      isNull(agents.deletedAt),
      eq(agents.machineId, machineId as string),
    ];
    // Projection IS the whitelist. No `select()` of the whole row, ever.
    const rows = await db
      .select({
        agentId: agents.id,
        name: agents.name,
        status: agents.status,
        model: agents.model,
        runtime: agents.runtime,
      })
      .from(agents)
      .where(and(...conditions));

    res.status(200).json({
      // Echo the whitelist so the client (and the regression test) can
      // assert the server's surface contract without a parallel list.
      whitelist: [...RUNNER_LIST_WHITELIST],
      runners: rows,
    });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to list runners",
      logPrefix: "internal.computer.runners.list error:",
      err,
    });
  }
});

/**
 * POST /internal/computer/runners/:agentId/stop
 *
 * task #30 PR-C (RFC v0.8 §12) — Computer-initiated control-plane stop
 * of one of its runners. Server-mediated: reuses the existing
 * orchestrator stop path (which signals the daemon over its WS), so the
 * Computer CLI stays thin and cross-platform with no local IPC.
 *
 * Cross-server isolation is THIS handler's responsibility (same shape as
 * the credential-mint handler): a Computer attached to server A cannot
 * stop server B's agent — same 404 `agent_missing` (no existence leak).
 * The stop itself is idempotent (orchestrator.stopAgent no-ops on an
 * unknown / already-stopped agent).
 */
internalComputerRouter.post("/runners/:agentId/stop", async (req, res) => {
  try {
    const context = await computerMigrationContext(req, res);
    const serverId = context?.serverId;
    if (!context || !serverId) {
      res.status(500).json({ error: "Computer authentication state missing" });
      return;
    }
    const targetAgentId = req.params.agentId;
    const db = getDb();
    const [agentRow] = await db
      .select({ id: agents.id, serverId: agents.serverId, machineId: agents.machineId })
      .from(agents)
      .where(and(eq(agents.id, targetAgentId), isNull(agents.deletedAt)));
    if (!agentRow || agentRow.serverId !== serverId || agentRow.machineId !== context.machineId) {
      // Uniform 404 — never leak whether another server's agent exists.
      refuse(res, 404, { code: "agent_missing", error: "Agent not found" });
      return;
    }

    const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    if (!orchestrator || typeof orchestrator.stopAgent !== "function") {
      res.status(503).json({ error: "Orchestrator unavailable", code: "orchestrator_unavailable" });
      return;
    }
    await orchestrator.stopAgent(targetAgentId, "manual");
    res.status(200).json({ ok: true, agentId: targetAgentId });
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to stop runner",
      logPrefix: "internal.computer.runners.stop error:",
      err,
    });
  }
});

/**
 * POST /internal/computer/runners/:agentId/credentials
 *
 * RFC v0.8 — Computer-requested runner credential mint.
 *
 * The Computer host (authenticated via sk_computer_*) requests a fresh
 * `sk_agent_*` credential for an agent it will run locally as a runner.
 * The agent MUST belong to the Computer's bound server.
 *
 * Body: { scopes?: AgentCapability[], name?: string | null }
 *   - scopes: subset of ALLOWED_AGENT_CAPABILITIES. Defaults to all.
 *   - name:   human label for the credential (e.g. "computer-Maria-runner-claude").
 *
 * Response 201: { credentialId, apiKey, scopes, agentId, agentName, serverId, expiresAt }
 *   - expiresAt: ISO time, 7 days out, when the calling Machine's daemon
 *     declared `runner-credential-renew:v1`; null (never expires) otherwise.
 *   - apiKey is the raw `sk_agent_*` key, returned exactly once. The
 *     Computer host MUST store it in its private credential store and
 *     never log it.
 *
 * Errors:
 *   404 agent_missing               — agent not found OR cross-server
 *   400 scopes_invalid              — any value outside the v0 enum
 *   400 scopes_empty                — empty after normalization
 *   400 name_invalid                — name is non-string / too long
 *   500                             — unexpected
 */
/**
 * What a Computer may put on an `sk_agent_*` it mints (Tenny,
 * #proj-raft-computer:8e6a4629): exactly what the daemon asks for
 * (RUNNER_CREDENTIAL_SCOPES): the external-agent default plus `server` and `mcp`.
 * Role checks still run live on every call, so `server` lets an admin agent
 * edit the server and nothing more for a member agent. Never `raftbench`.
 * Also the default when the request names no scopes.
 */
export const COMPUTER_MINTABLE_AGENT_CAPABILITIES = [
  "send",
  "read",
  "mentions",
  "tasks",
  "reactions",
  "server",
  "channels",
  "knowledge",
  "mcp",
] as const satisfies readonly AgentCapability[];
const COMPUTER_MINTABLE_AGENT_CAPABILITY_SET: ReadonlySet<AgentCapability> = new Set(COMPUTER_MINTABLE_AGENT_CAPABILITIES);
/** 400 for a scope list that isn't a list of known capabilities. */
const RUNNER_SCOPES_INVALID_ERROR = "Raft couldn't read which permissions the runner credential should have. Leave them out to get the usual ones, then try again.";

internalComputerRouter.post("/runners/:agentId/credentials", async (req, res) => {
  try {
    const computerId = req.computerId;
    const context = await computerMigrationContext(req, res);
    const serverId = context?.serverId;
    if (!computerId || !context || !serverId) {
      // Should never happen — auth middleware sets both. Belt + suspenders.
      res.status(500).json({ error: "Computer authentication state missing" });
      return;
    }

    // Verify the target agent belongs to this Computer’s current machine.
    // The mint primitive does an `agents.deletedAt IS NULL` check internally,
    // but cross-server isolation is THIS handler's responsibility.
    const targetAgentId = req.params.agentId;
    const db = getDb();
    const [agentRow] = await db
      .select({ id: agents.id, serverId: agents.serverId, machineId: agents.machineId })
      .from(agents)
      .where(and(eq(agents.id, targetAgentId), isNull(agents.deletedAt)));
    if (!agentRow) {
      refuse(res, 404, { code: "agent_missing", error: "Agent not found" });
      return;
    }
    if (agentRow.serverId !== serverId || agentRow.machineId !== context.machineId) {
      // Same 404 shape as agent_missing — don't leak existence of other
      // servers' agents to a Computer attached to a different server.
      refuse(res, 404, { code: "agent_missing", error: "Agent not found" });
      return;
    }

    const body = (req.body ?? {}) as { scopes?: unknown; name?: unknown };

    let scopes: AgentCapability[];
    if (body.scopes === undefined) {
      scopes = [...COMPUTER_MINTABLE_AGENT_CAPABILITIES];
    } else if (!Array.isArray(body.scopes)) {
      refuse(res, 400, {
        code: "scopes_invalid",
        error: RUNNER_SCOPES_INVALID_ERROR,
      });
      return;
    } else {
      try {
        scopes = normalizeAgentCapabilities(body.scopes as readonly string[]);
      } catch {
        refuse(res, 400, {
          code: "scopes_invalid",
          error: RUNNER_SCOPES_INVALID_ERROR,
        });
        return;
      }
      if (scopes.length === 0) {
        refuse(res, 400, {
          code: "scopes_empty",
          error: "A runner credential needs at least one permission. Leave them out to get the usual ones.",
        });
        return;
      }
      const beyondCeiling = scopes.filter((scope) => !COMPUTER_MINTABLE_AGENT_CAPABILITY_SET.has(scope));
      if (beyondCeiling.length > 0) {
        refuse(res, 403, {
          code: "scope_not_allowed_for_computer",
          error: "A Computer can't give a runner credential some of the permissions asked for. Leave them out to get the ones a Computer may give.",
        });
        return;
      }
    }

    let name: string | null = null;
    if (body.name !== undefined && body.name !== null) {
      if (typeof body.name !== "string" || body.name.length === 0 || body.name.length > 200) {
        refuse(res, 400, {
          code: "name_invalid",
          error: "A runner credential's name must be text of 1 to 200 characters.",
        });
        return;
      }
      name = body.name;
    }

    // Under a share lock on this Computer's live row: revoking a device login's
    // session revokes the key (UPDATE computers) before the credentials its
    // holder minted, so a mint in flight either commits first and is revoked
    // with them, or finds the key revoked here. The credential carries the
    // family holding the key now (deviceSessionKeys.ts). The sk_machine_*
    // alias (requireComputerAuth sets req.machineId) has no computers row,
    // and no device session issued its key: it mints as before, unfenced.
    // #wg-rbac:#27: a daemon that renews gets a key that expires; any other
    // gets one that never does, as before. Read from the Machine's current
    // connection on any replica (its `ready` capabilities).
    const expiresAt = runnerCredentialExpiresAt(await machineDeclaresRunnerCredentialRenew(req, context.machineId));
    const minted = await db.transaction(async (tx) => {
      let familyId: string | null = null;
      // Only requireComputerAuth's sk_machine_* branch sets req.machineId, so
      // branch on that, never on "no live computers row": a sk_computer_* key
      // revoked mid-mint must still answer computer_revoked below, or it would
      // mint a credential with no family that the revoke cascade misses.
      if (!req.machineId) {
        const [key] = await tx
          .select({ familyId: computers.keyIssuedBySessionFamilyId })
          .from(computers)
          // And still this key (#599 PR B): a handover accept rotates it under
          // the row's FOR UPDATE lock, so a request that waited for it finds
          // the key replaced and is refused, and one that locked first is in
          // the accept's 5-minute credential expiry.
          .where(and(eq(computers.id, computerId), isNull(computers.revokedAt), eq(computers.apiKeyHash, req.computerKey?.keyHash ?? "")))
          .for("share");
        if (!key) return null;
        familyId = key.familyId;
      }
      return mintAgentCredential({
        agentId: targetAgentId,
        scopes,
        name,
        // No person issued it; the minting Machine is recorded instead (the
        // agent's current Machine, checked above).
        issuedVia: "computer",
        issuedByMachineId: context.machineId,
        issuedBySessionFamilyId: familyId,
        createdByUserId: null,
        expiresAt,
      }, { executor: tx });
    });
    if (!minted) {
      refuse(res, 401, { code: "computer_revoked", error: "This Computer's key was revoked" });
      return;
    }

    res.status(201).json({
      credentialId: minted.credentialId,
      // Raw sk_agent_* key — returned exactly once.
      apiKey: minted.apiKey,
      scopes: minted.scopes,
      agentId: minted.agentId,
      agentName: minted.agentName,
      serverId: minted.serverId,
      // ISO time it stops authenticating; null: never (a daemon that does not renew).
      expiresAt: minted.expiresAt?.toISOString() ?? null,
    });
  } catch (err) {
    if (err instanceof Error && err.message === "agent_missing") {
      refuse(res, 404, { code: "agent_missing", error: "Agent not found" });
      return;
    }
    sendJsonServerError(req, res, { error: "Failed to mint runner credential", logPrefix: "internal.computer.runners.credentials.mint error:", err });
  }
});

/** Whether the Machine's daemon declared `runner-credential-renew:v1` on its current connection (any replica). */
async function machineDeclaresRunnerCredentialRenew(req: Request, machineId: string): Promise<boolean> {
  const orchestrator = req.app.get("agentOrchestrator") as Partial<AgentOrchestrator> | undefined;
  if (typeof orchestrator?.machineAdvertisesCapability !== "function") return false;
  return orchestrator.machineAdvertisesCapability(machineId, DAEMON_CAPABILITY_RUNNER_CREDENTIAL_RENEW_V1);
}

/** Renewals one Machine may ask for per minute (per replica). A daemon renews each runner key about every 3.5 days. */
export const RUNNER_CREDENTIAL_RENEW_RATE_LIMIT_PER_MINUTE = 60;
let runnerCredentialRenewRateLimit = RUNNER_CREDENTIAL_RENEW_RATE_LIMIT_PER_MINUTE;
/** Tests only: set the per-minute renewal limit (null restores the default). */
export function __setRunnerCredentialRenewRateLimitForTests(limit: number | null): void {
  runnerCredentialRenewRateLimit = limit ?? RUNNER_CREDENTIAL_RENEW_RATE_LIMIT_PER_MINUTE;
}
// replica-local: abuse guard only, per-replica budget is acceptable. Keyed by
// the authenticated Computer (the Machine is resolved in the handler; the key
// is the same Machine's), never by IP.
const runnerCredentialRenewLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: () => runnerCredentialRenewRateLimit,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  keyGenerator: (req) => `renew:${req.machineId ?? req.computerId ?? "unknown"}`,
  handler: rateLimitRefusal(
    "runner_credential_renew_rate_limited",
    "This Computer asked to renew runner credentials too often: wait, then renew again.",
  ),
});

const RUNNER_CREDENTIAL_RENEW_REFUSALS: Record<RunnerCredentialRenewRefusal, { status: RefusalStatus; error: string }> = {
  agent_missing: { status: 404, error: "Agent not found, or it is not on this Computer." },
  credential_missing: { status: 404, error: "No such credential of this agent: mint a new runner credential instead." },
  credential_not_runner: { status: 403, error: "Only a runner credential a Computer minted can be renewed: mint a new one instead." },
  credential_not_issued_by_this_computer: { status: 403, error: "This Computer did not issue this credential: mint a new runner credential instead." },
  credential_revoked: { status: 409, error: "This credential was revoked and is never renewed: mint a new runner credential instead." },
  renew_window_passed: { status: 409, error: "This credential expired more than 7 days ago and can no longer be renewed: mint a new runner credential instead." },
  already_renewed: { status: 409, error: "This credential was already renewed once: mint a new runner credential instead." },
};
const RUNNER_CREDENTIAL_RENEW_REFUSAL_CODES: Record<RunnerCredentialRenewRefusal, string> = {
  agent_missing: "agent_missing",
  credential_missing: "credential_missing",
  credential_not_runner: "credential_not_runner",
  credential_not_issued_by_this_computer: "credential_not_issued_by_this_computer",
  credential_revoked: "runner_credential_revoked",
  renew_window_passed: "runner_credential_renew_window_passed",
  already_renewed: "runner_credential_already_renewed",
};

/**
 * POST /internal/computer/runners/:agentId/credentials/renew
 *
 * #wg-rbac:#27 — a Computer renews a runner credential it minted, before it
 * expires or after a 401 `agent_credential_expired`. Authenticated by the
 * Computer's own key (the same as the mint), never by the old agent key.
 *
 * Body: { credentialId } — the credential to renew.
 *
 * Response 201: { credentialId, apiKey, expiresAt, scopes, agentId, replacedCredentialId, replacedExpiresAt }
 *   - apiKey: the new raw `sk_agent_*`, returned exactly once; expiresAt: ISO,
 *     7 days out. The old key is not revoked: it keeps working until
 *     replacedExpiresAt (at most 5 minutes out), then answers
 *     `agent_credential_expired`.
 *
 * Errors (every one: the daemon mints a new runner credential instead):
 *   400 credential_id_invalid                    — no credentialId in the body
 *   404 agent_missing                            — agent gone, other server, or not on this Machine
 *   403 runner_credential_renew_not_declared     — the daemon did not declare runner-credential-renew:v1
 *   404 credential_missing                       — no such credential of this agent
 *   403 credential_not_runner                    — not a Computer's runner credential
 *   403 credential_not_issued_by_this_computer   — another Machine's
 *   409 runner_credential_revoked                — revoked: never renewed
 *   409 runner_credential_renew_window_passed    — expired more than 7 days ago
 *   409 runner_credential_already_renewed        — renewed before; nothing new is issued
 *   401 computer_revoked                         — the Computer's key was revoked mid-renewal
 *   429 runner_credential_renew_rate_limited     — more than 60 a minute from this Machine
 */
internalComputerRouter.post("/runners/:agentId/credentials/renew", runnerCredentialRenewLimiter);
internalComputerRouter.post("/runners/:agentId/credentials/renew", async (req, res) => {
  try {
    const computerId = req.computerId;
    const context = await computerMigrationContext(req, res);
    if (!computerId || !context) {
      res.status(500).json({ error: "Computer authentication state missing" });
      return;
    }
    const credentialId = requiredString(jsonBody(req), "credentialId");
    if (!credentialId) {
      refuse(res, 400, { code: "credential_id_invalid", error: "Raft couldn't read which runner credential to renew. Name it, or mint a new runner credential instead." });
      return;
    }
    if (!await machineDeclaresRunnerCredentialRenew(req, context.machineId)) {
      refuse(res, 403, {
        code: "runner_credential_renew_not_declared",
        error: "This Computer's daemon did not declare runner credential renewal on its current connection: mint a new runner credential instead.",
      });
      return;
    }

    // As the mint: under a share lock on this Computer's live row, so a device
    // login's revoke either sees the new key (and revokes it with the rest)
    // or this sees the key revoked; the new key carries the family holding the
    // Computer's key now. The sk_machine_* alias has no computers row.
    const renewal = await getDb().transaction(async (tx) => {
      let familyId: string | null = null;
      if (!req.machineId) {
        const [key] = await tx
          .select({ familyId: computers.keyIssuedBySessionFamilyId })
          .from(computers)
          // And still this key (#599 PR B): a handover accept rotates it under
          // the row's FOR UPDATE lock, so a request that waited for it finds
          // the key replaced and is refused, and one that locked first is in
          // the accept's 5-minute credential expiry.
          .where(and(eq(computers.id, computerId), isNull(computers.revokedAt), eq(computers.apiKeyHash, req.computerKey?.keyHash ?? "")))
          .for("share");
        if (!key) return null;
        familyId = key.familyId;
      }
      return renewRunnerCredential({
        agentId: req.params.agentId,
        serverId: context.serverId,
        machineId: context.machineId,
        credentialId,
        issuedBySessionFamilyId: familyId,
      }, { executor: tx });
    });
    if (!renewal) {
      refuse(res, 401, { code: "computer_revoked", error: "This Computer's key was revoked, so it can no longer renew runner credentials." });
      return;
    }
    if (!renewal.ok) {
      const refusal = RUNNER_CREDENTIAL_RENEW_REFUSALS[renewal.refusal];
      refuse(res, refusal.status, { code: RUNNER_CREDENTIAL_RENEW_REFUSAL_CODES[renewal.refusal], error: refusal.error });
      return;
    }
    res.status(201).json({
      credentialId: renewal.credentialId,
      // Raw sk_agent_* key — returned exactly once.
      apiKey: renewal.apiKey,
      expiresAt: renewal.expiresAt.toISOString(),
      scopes: renewal.scopes,
      agentId: req.params.agentId,
      replacedCredentialId: renewal.replacedCredentialId,
      replacedExpiresAt: renewal.replacedExpiresAt.toISOString(),
    });
  } catch (err) {
    sendJsonServerError(req, res, { error: "Failed to renew runner credential", logPrefix: "internal.computer.runners.credentials.renew error:", err });
  }
});

/**
 * DELETE /internal/computer/runners/:agentId/credentials/:credentialId
 *
 * Managed-runner launch cleanup. External/bootstrap credentials can be
 * long-lived, but Computer-minted managed-runner credentials are bound to the
 * runner launch lifecycle and should be revoked when that launch stops/exits.
 */
internalComputerRouter.delete("/runners/:agentId/credentials/:credentialId", async (req, res) => {
  try {
    const context = await computerMigrationContext(req, res);
    const serverId = context?.serverId;
    if (!context || !serverId) {
      res.status(500).json({ error: "Computer authentication state missing" });
      return;
    }
    const [agent] = await getDb().select({ id: agents.id }).from(agents).where(and(
      eq(agents.id, req.params.agentId), eq(agents.serverId, serverId),
      eq(agents.machineId, context.machineId), isNull(agents.deletedAt),
    ));
    if (!agent) {
      refuse(res, 404, { code: "agent_missing", error: "Agent not found" });
      return;
    }
    const outcome = await revokeAgentCredentialWithOutcome({
      credentialId: req.params.credentialId,
      agentId: req.params.agentId,
      serverId,
      reason: "managed_runner_launch_ended",
      issuedByMachineId: context.machineId,
    });
    if (outcome === null) {
      refuse(res, 404, { code: "credential_missing", error: "Credential not found" });
      return;
    }
    if (outcome === "not_issued_by_machine") {
      // Human, app, provision and other Machines' credentials of this agent
      // stay valid. Daemons send this DELETE once and only trace the status,
      // so a distinct code is enough for them not to retry.
      refuse(res, 403, {
        code: "credential_not_issued_by_this_computer",
        error: "This Computer did not issue this credential",
      });
      return;
    }
    await broadcastAgentCredentialRevocation(req.params.agentId);
    res.status(204).end();
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to revoke runner credential",
      logPrefix: "internal.computer.runners.credentials.revoke error:",
      err,
    });
  }
});
