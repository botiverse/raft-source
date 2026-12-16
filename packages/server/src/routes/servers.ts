import { requestBadgeSnapshot, requestBadgeSnapshots } from "../services/notifications/badgeEvents";
import { computerNameRefusal } from "../services/computerName";
import { codexAccessEnabled } from "../services/codexAccessGate";
import { agentComputerFeatureTooOldFact, computerAttentionForViewer, computerReadinessForViewer, isLiveSessionActivity, loadComputerReadinessInputs, loadMemberDisplayNames, loadReadinessAgentsByMachine, readinessAgentOwnerUserId, readinessViewerForRole, type ReadinessOwnedAgent } from "../services/runtimeReadinessService";
import { objectActivityUnreadBatch } from "../services/objectActivity";
import { hideUnfindableAgentsByParam } from "./unfindableAgentGate";
import { serverSsoRouter } from "./serverSso";
import { SERVER_NOT_FOUND, serverDataExportsRouter } from "./dataExports";
import { dataExportEnabledFor } from "../services/dataExport/jobs";
import { getMemberContextExportEnabled, setMemberContextExportEnabled } from "../services/dataExport/serverSettings";
import { agentContextViewGrantRouter } from "./agentContextViewGrants";
import { agentStateHistoryRouter } from "./agentStateHistory";
import {
  setRequestTraceComputerProbeState,
  setRequestTraceComputerTarget,
  setRequestTraceErrorCode,
} from "../middleware/requestObservability";
import { broadcastTasksUpdated } from "../services/taskMutationBroadcast";
import { computerVersionFloor, machineListVersionGate, refusedComputerVersionOf } from "../services/computerVersionFloorService";
import { isComputerVersionStopRefusedEnabled, listedVersionRefusedAt, readStopRefusedAfterMs, stoppedRefusedMachine } from "../services/computerHandshakeStop";
import { markAgentArchiveWorkspaceDeleted } from "../services/agentArchiveService";
import { Router, type Request, type RequestHandler, type Response, type Router as RouterType } from "express";
import { mapWithConcurrency } from "../lib/mapWithConcurrency";
import { kickAppNotificationDelivery } from "../services/appNotificationDeliveryService";
import multer from "multer";
import { randomUUID } from "node:crypto";
import type { Server as SocketServer } from "socket.io";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { DatabaseExecutor } from "../db/index";
import * as serverService from "../services/serverService";
import { createServerAsOwner, ServerCreateInputError } from "../services/serverCreateService";
import { recordServerCreated } from "../services/onboardingProductEvents";
import * as machineService from "../services/machineService";
import { decodeServerAuditCursor, listServerAuditEvents, newAuditOperationId, parseServerAuditEventFilters, recordIntegrationAuditEvent, serverAuditContextMetadata, SERVER_AUDIT_EVENTS_DEFAULT_LIMIT, SERVER_AUDIT_EVENTS_MAX_LIMIT } from "../services/integrationAuditService";
import { revokeComputerKeyInTransaction, type DetachedComputer } from "../services/computerKeyRevocation";
import { announceComputersRevokedWithMembershipAfterResponse, noticeOwnersOfDetachedComputer } from "../services/computerDetachedNotices";
import { findOthersAgentsOnMachine, OthersAgentsOnComputerError, unbindForcedOthersAgents } from "../services/computerAgents";
import { notifyAgentOwners, parseAgentIdList, parseNotifyAgentOwnersBody, withOwnerNotifyTimes } from "../services/accountDeletion/ownerNotices";
import { postAgentActionRequiredNotice } from "../services/agentActionRequiredNoticeService";
import { closeDeviceSessionKeys } from "../services/deviceSessionKeys";
import * as agentService from "../services/agentService";
import { isAgentFindableBy } from "../services/agentMemberListPolicy";
import * as channelService from "../services/channelService";
import { listServerLounges } from "../services/agentLoungeService";
import * as inviteService from "../services/inviteService";
import * as seatJoinBlockService from "../services/seatJoinBlockService";
import * as onboardingService from "../services/onboardingService";
import * as userService from "../services/userService";
import * as serverAgreementService from "../services/serverAgreementService";
import { countAgents, countMachines, countChannels, getHistoryCutoff, HumanSeatLimitError } from "../services/planService";
import { notePaywallHit } from "./paywallHit";
import type { AgentOrchestrator } from "../services/agentOrchestrator";
import { createMachineRuntimeFlagReader, planMentionRedriveHttpStatus } from "../services/agentOrchestrator";
import { buildMachineReadModel, withoutMachineKeySecrets } from "../services/machineReadModel";
import { sameMachineGroupsForServer } from "../services/computerHostIdentityService";
import {
  getComputerLinkedMachineAttachers,
  getComputerLinkedMachineCreators,
  getComputerLinkedMachineIds,
} from "../services/computerCredentialService";
import { getLatestComputerReleaseNotes, getLatestComputerVersion } from "../services/computerVersionService";
import { getServedSuggestedRuntimeVersions } from "../services/suggestedRuntimeVersionsService";
import {
  COMPUTER_UPGRADE_PAUSED_FOR_PLATFORM_CODE,
  createBatchBroadcastPolicyEvaluator,
  evaluateBroadcastPolicy,
  machineListReleaseCache,
  normalizeComputerPlatform,
  projectComputerBroadcastPolicyDecision,
  type ComputerBroadcastPolicyDecision,
  type ComputerSourceFact,
} from "../services/computerBroadcastPolicyService";
import {
  buildServerSystemNotificationsResponse,
  projectMachineSystemNotifications,
} from "../services/systemNotificationService";
import { createUserComputerLifecycleOperation, markComputerLifecycleCommandSent } from "../services/computerLifecycleOperationService";
import { isTranslationProviderConfigured } from "../services/messageTranslationService";
import { isReceiverStatePushEnabled } from "../services/receiverStatePushService";
import { firstUnavailableRailApp, loadMemberRailPlaces, parseMobileBarCountInput, parseMobileRailPlacesInput, parseRailPlacesInput, railPlaceApps, mobileRailPlacesToStore, withKeptRailPlaces, type MemberRailPlaces, type MobileRailPlacesUpdate } from "../services/railPlacesService";
import { getServerSettings } from "../services/serverSettingsService";
import { projectServerPublicProfile } from "../services/serverProfileProjection";
import {
  createServerSetupStateService,
  DrizzleServerSetupStateRepository,
  resolveServerSetupLiveFacts,
  resetServerSetup,
  ServerSetupStateError,
  type ServerSetupAction,
} from "../services/serverSetupStateService";
import { hasServerCompletedSetupForProjection } from "../services/serverSetupCompletionService";
import { ensureHostedCindy, isHostedCindyTestEntryAvailable, isHostedCindyTestEntryDeployment } from "../services/hostedCindyService";
import {
  handleMachineLocalProbeRouting,
  handleMachineLocalRouting,
  isMachineLocalReplayFailure,
  machineLocalReplayFailureCode,
  sendMachineAffinityUnavailable,
} from "../machineLocalReplay";
import { AGENT_LOUNGE_FEATURE_FLAG_KEY, CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY, asServerId, DAEMON_CAPABILITY_FEEDBACK_DIAGNOSTICS_BUNDLE, feedbackDiagnosticsBundleRequestFor, isFeedbackDiagnosticsBundleRange, type FeedbackDiagnosticsBundleRequest, isRemoteUpgradeSupported, isDaemonInstallKind, asMachineId, COMPUTER_CAPABILITY_SERVICE_IPC_UNREACHABLE, COMPUTER_CAPABILITY_SUPERVISOR_MUTATIONS, currentDate, FEEDBACK_REPORT_SESSION_RECORD_EVENT, feedbackSessionRecordAnswer, INVALID_EMAIL_MESSAGE, parseChannelSideLayout, PUBLIC_SERVER_FEATURE_FLAG_KEY, readComputerSettings, RUNTIMES, runtimeHasClosedModelCatalog, RUNTIME_ACCOUNT_USAGE_PROVIDERS, RAFT_CLIENT_CAPABILITIES_HEADER, runtimeAccountUsageAutoRefreshableWith, runtimeAccountUsageReadableWith, safeParseRuntimeAccountUsageSnapshot, SERVER_NAME_MAX_LENGTH, SERVER_SYSTEM_NOTIFICATIONS_CONTRACT_VERSION, systemAttentionReceiptInputSchema, validateEmailAddress, type ComputerInstallerRepairHint, type ComputerRevocation, type ComputerUpgradeScopeUnavailable, type FeedbackReportSessionRecordEvent, type MachineListRefusalFields, type RuntimeAccountUsageProvider, type RuntimeModelSourceOutcome, type ServerCapability, type ServerDataExportSettings, type ServerModelLabelCatalog, type MemberRemovalImpact, type RailPlaceKey, type ServerPlan, type ServerRole } from "@botiverse/raft-shared";
import { parseRuntimeFormV2ClientCapabilities, RUNTIME_FORM_V2_CLIENT_CAPABILITIES_QUERY } from "@botiverse/raft-runtime-form";
import { canInspectAgentPrivateSurfaces } from "./agents";
import { handleDelegatedMessageRetraction } from "./messageMutations";
import { answerAssistantRemoved } from "../lib/assistantRemoved";
import { buildChannelMembersView } from "./channels";
import { emitMemberAppearanceUpdated, parseMemberAppearanceInput } from "../lib/memberAppearanceInput";
import { getAgentUsageRoute } from "./agentUsage";
import { actorRoleHasServerCapability, decideWorkerRuntimesChange, getActorServerRoleInServer } from "../lib/actorPermissions";
import { feedbackDiagnosticsBundleLimiter } from "../services/feedbackDiagnosticsBundleLimiter";
import { canManageComputer, canSeeComputerRuntimeAccounts, computerActorAllowed, computerControllerUserId, controllerUserIdFromAttachers, isManagedComputerMachine } from "../services/computerControlAuthorization";
import { FencedAuthorizationDeniedError, ServerMembershipRevokedError, withActorMembershipFence } from "../lib/actorMembershipFence";
import { createScopeAttestation } from "../lib/scopeAttestation";
import { getDb } from "../db/index";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { channels, computerLifecycleOperations, computers as computersTable, machines as machinesTable, servers } from "../db/schema";
import { requireServerMatchesParam, respondInvalidOrExpiredToken } from "../middleware/auth";
import { DeviceSessionRevokedError, lockLiveSessionFamily, webSessionFamilyOf } from "../services/sessionService";
import { addTraceEvent, createTraceDbQueryTracer, errorClassOf, recordTraceEvent, tracePhase } from "../tracing/semanticTrace";
import { loadMachineRevocations } from "../services/computerRevocationRead";
import { traceRouteFailure } from "../tracing/routeFailure";
import { sendJsonServerError } from "./errorResponse";
import { refuseWithoutRecentSecondFactor } from "./secondFactor";
import { refuse, RefusalError, refuseServiceError, sentenceQuoting, type RefusalInput } from "../lib/refusal";
import { imageUploadFormRefusal } from "../lib/imageUploadFormRefusal";
import { serviceMessageRefusal } from "./agentRouteRefusals";
import { SERVER_MANAGEMENT_GUEST_REFUSAL } from "../middleware/denyServerGuests";
import { DeploymentUserLimitError } from "../services/deploymentUserLimit";
import { readWithStaleOnOverload, resolveSoftTimeoutMs, STALE_AGE_HEADER, STALE_RESPONSE_HEADER } from "./rwStaleRead";
import type { DbQueryTracer } from "../tracing/dbQueryTrace";
import {
  createAvatarUpload,
  MAX_PROFILE_AVATAR_BYTES,
  PROFILE_AVATAR_BAD_FORMAT_MESSAGE,
  PROFILE_AVATAR_TOO_LARGE_MESSAGE,
  AVATAR_UPLOAD_FIELD,
  runSingleAvatarUpload,
  storeServerAvatar,
} from "../services/avatarService";
import {
  resolveRuntimeAdmissionPolicy,
  runtimeOptionProjectionFromHeaders,
} from "../services/runtimeAdmissionService";
import { projectServerRuntimeCatalog } from "../services/serverRuntimeCatalogService";
import { serverLabsRouter } from "./serverLabs";
import {
  runtimeFormV2Entry,
  withBuiltInModelLimitVisibility,
  withCodexAccessVisibility,
  withCodexSpeedVisibility,
  withPassthroughReasoningEffortCopy,
} from "../services/runtimeFormV2Registry";
import {
  localizeRuntimeFormV2,
  localizeRuntimeFormV2OptionSource,
  runtimeFormCopyLocale,
  setRuntimeFormCopyHeaders,
} from "../services/runtimeFormV2Copy";
import {
  isRuntimeFormV3Request,
  RUNTIME_FORM_V2_RETIRED_REFUSAL,
  serveRuntimeFormV3,
} from "../services/runtimeFormV3";
import { BuiltInModelCatalogError } from "../services/builtinModelCatalogCompatibility";
import { evaluateFeatureFlag, evaluateFeatureFlags } from "../services/featureFlagService";
import {
  computerUpgradeRequestDeadlineMs,
  computerUpgradeRequestTraceAttrs,
  createComputerUpgradeRequest,
  failUndeliveredComputerUpgradeRequest,
  listLatestComputerUpgradeRequests,
  projectComputerUpgradeRequest,
} from "../services/computerUpgradeRequestService";
import { RouteFailureError } from "../tracing/routeFailure";
import { mountRuntimeAuthRoutes } from "./runtimeAuthRoutes";
import { mountComputerOwnerRoutes } from "./computerOwnerRoutes";
import { mountComputerWorkerRuntimesRoutes } from "./computerWorkerRuntimesRoutes";
import { mountComputerHandoverRoutes } from "./computerHandoverRoutes";
import { mountComputerProcJobsRoutes } from "./computerProcJobsRoutes";
import { mountComputerChecksRoutes } from "./computerChecksRoutes";
import { getComputerOwners } from "../services/computerOwnerService";
import { computeActivityUnreadCounts } from "../services/activityUnreadSummaryService";
import { runtimeAccountUsageCacheService } from "../services/runtimeAccountUsageCacheService";
import { runtimeAccountUsageSnapshotForViewer } from "../services/runtimeAccountUsageViewer";
import { createBoundedRuntimeFormProbe } from "../services/boundedRuntimeFormProbe";
import { newAgentRuntimeOptionsForMachine, resolveCreateFormOptionSource } from "../services/createAgentChoices";
import { builtInTypedModelProvidersFor } from "../services/builtInTypedModelProviders";
import { codexSpeedModelsFor } from "../services/codexSpeedModels";
import {
  computerProbeCacheFor,
  computerProbeFreshness,
  type ComputerProbeAnswer,
} from "../services/computerProbeCacheService";
import { usageLimitAttentionService } from "../services/usageLimitAttentionService";
import { machineRuntimeModelCatalogService } from "../services/machineRuntimeModelCatalogService";
import { MachineCatalogStaleError } from "../services/machineCatalogAuthority";
import * as mentionDeliveryOccurrenceService from "../services/mentionDeliveryOccurrenceService";
import { UUID_RE } from "../lib/messageId";
import { guardUuidPathParams } from "../lib/uuidPathParams";
import { broadcastAgentCredentialRevocation, dropMachineConnectionEverywhere } from "../replicaRouter";

export const serverRouter: RouterType = Router();
// Uniform 404 for non-UUID path params (task #12). `messageId` on the
// diagnostic routes is deliberately excluded: those handlers answer a
// contract-shaped {status:"NOT_JOINABLE"} body, kept intact inline.
guardUuidPathParams(serverRouter, {
  id: "Server",
  inviteId: "Invite",
  linkId: "Join link",
  machineId: "Machine",
  agentId: "Agent",
  reportId: "Report",
  memberId: "Member",
  incidentId: "System attention incident",
});
// Another person's personal assistant reads as an unknown agent (agentFindableBy).
hideUnfindableAgentsByParam(serverRouter, "agentId");
const serverAvatarUpload = createAvatarUpload();

const SCOPE_ATTESTATION_TTL_MS = 10 * 60 * 1000;
const ONBOARDING_WIZARD_STEPS = new Set([
  "add-computer",
  "detect-runtime",
  "create-agent",
  "referral-source",
  "invite-teammates",
  "join-community",
  "enable-notifications",
  "complete",
]);
// `defer` is retired (task #172): the endpoint no longer accepts it, so the runtime never
// writes a new `deferred` row. A POST with action `defer` now returns INVALID_SETUP_ACTION.
const SERVER_SETUP_ACTIONS = new Set<ServerSetupAction>(["start", "complete"]);
/**
 * A member's server read back as gone mid-request (deleted, or the membership
 * the lockdown saw ended). A non-member never gets here: the lockdown answers
 * 403 "Not a member of this server" for every server it can't see.
 */
const SERVER_NOT_FOUND_REFUSAL: RefusalInput = { code: "server_not_found", error: "Server not found" };
/**
 * The caller's own member row, or a role change's target, read back as gone
 * (the membership ended mid-request, or the target isn't a member here).
 */
const MEMBER_NOT_FOUND_REFUSAL: RefusalInput = { code: "member_not_found", error: "Member not found" };
/**
 * No profile the viewer may open here: nobody by that id, a person they can't
 * see, and a `channelId` they can't see all answer this, so none is told apart.
 */
const USER_NOT_FOUND_REFUSAL: RefusalInput = { code: "user_not_found", error: "User not found" };
/**
 * No machine by that id on this server, said to a member before the route's
 * capability check and again by its fenced write when the row is gone by then.
 */
const MACHINE_NOT_IN_SERVER_REFUSAL: RefusalInput = { code: "machine_not_found", error: "Machine not found in this server" };
/**
 * The same case in the runtime routes' own words (runtime options, runtime
 * account usage, the runtime forms): no machine by that id on this server,
 * said to a member before the route's capability check.
 */
const COMPUTER_NOT_FOUND_REFUSAL: RefusalInput = { code: "machine_not_found", error: "Computer not found" };
/**
 * No receipt written for that incident: none by that id that is live on this
 * server, and a member who isn't an owner or admin, answer this alike
 * (usageLimitAttentionService writeReceipt), so neither is told apart.
 */
const SYSTEM_ATTENTION_INCIDENT_NOT_FOUND_REFUSAL: RefusalInput = { code: "system_attention_incident_not_found", error: "System attention incident not found" };

type ComputerBroadcastPolicyEvaluator = (
  input: Parameters<typeof evaluateBroadcastPolicy>[0],
) => ComputerBroadcastPolicyDecision | Promise<ComputerBroadcastPolicyDecision>;

function computerBroadcastPolicyEvaluator(
  app: { get(name: string): unknown },
  fallback: ComputerBroadcastPolicyEvaluator = evaluateBroadcastPolicy,
): ComputerBroadcastPolicyEvaluator {
  return (app.get("computerBroadcastPolicyEvaluator") as ComputerBroadcastPolicyEvaluator | undefined)
    ?? fallback;
}

/**
 * The connected Computer said its runner cannot reach its service (#11428).
 * Optional call: route tests stand in partial orchestrators, and a missing
 * answer means "not reported", as for an older Computer.
 */
function reportsServiceUnreachable(orchestrator: Pick<AgentOrchestrator, "hasMachineCapability">, machineId: string): boolean {
  return orchestrator.hasMachineCapability?.(machineId, COMPUTER_CAPABILITY_SERVICE_IPC_UNREACHABLE) === true;
}

/**
 * The connected Computer's advisory installer repair hint
 * (#proj-raft-computer task #34). Optional call, as above: a partial
 * orchestrator in route tests reads as "not reported".
 */
async function readInstallerRepairHint(
  orchestrator: Partial<Pick<AgentOrchestrator, "getMachineInstallerRepairHint">>,
  machineId: string,
): Promise<ComputerInstallerRepairHint | null> {
  return (await orchestrator.getMachineInstallerRepairHint?.(machineId)) ?? null;
}

/**
 * The connected Computer's `ready.upgradeScope`: its systemd manager refuses
 * the scope a web upgrade's installer needs. Null = allowed or unknown
 * (older Computers, a probe that did not run): nothing changes then.
 */
async function readUpgradeScope(
  orchestrator: Partial<Pick<AgentOrchestrator, "getMachineUpgradeScope">>,
  machineId: string,
): Promise<ComputerUpgradeScopeUnavailable | null> {
  return (await orchestrator.getMachineUpgradeScope?.(machineId)) ?? null;
}

async function readComputerSourceFact(
  orchestrator: AgentOrchestrator,
  machineId: string,
): Promise<ComputerSourceFact | null> {
  if (typeof orchestrator.getMachineComputerVersionFact === "function") {
    return orchestrator.getMachineComputerVersionFact(machineId);
  }
  if (typeof orchestrator.getMachineComputerVersion !== "function") {
    return null;
  }
  const version = await orchestrator.getMachineComputerVersion(machineId);
  return { version, observedAt: null, provenance: null };
}

function snapshotComputerBroadcastPolicyDecision(
  decision: ComputerBroadcastPolicyDecision,
): Record<string, unknown> {
  return JSON.parse(JSON.stringify(decision)) as Record<string, unknown>;
}

function serverSetupErrorStatus(error: ServerSetupStateError): number {
  switch (error.code) {
    case "ACTOR_NOT_HUMAN":
    case "CROSS_USER_TRANSITION":
    case "INSUFFICIENT_PERMISSION":
      return 403;
    case "STATE_NOT_FOUND":
      return 404;
    case "OFFICIAL_ONBOARDING_AGENT_NOT_USABLE":
    case "SERVER_ALREADY_SET_UP":
      return 409;
    case "LIVE_FACTS_UNAVAILABLE":
      return 424;
  }
}

function routeServerSetupStateService(orchestrator: AgentOrchestrator) {
  return createServerSetupStateService({
    repository: new DrizzleServerSetupStateRepository(),
    resolveActorRole: (serverId, actor) => getActorServerRoleInServer(serverId, actor.type, actor.id),
    resolveServerCompleted: (serverId) => hasServerCompletedSetupForProjection(getDb(), serverId),
    resolveLiveFacts: (serverId, userId) => resolveServerSetupLiveFacts(serverId, userId, orchestrator),
  });
}

const LOCAL_COMPUTER_LIFECYCLE_ACTIONS = new Set(["start", "stop", "restart", "upgrade"] as const);

function isRuntimeAccountUsageProvider(value: string): value is RuntimeAccountUsageProvider {
  return (RUNTIME_ACCOUNT_USAGE_PROVIDERS as readonly string[]).includes(value);
}

/** The attaching human or `editMachines` (canSeeComputerRuntimeAccounts, shared with the Computer's checks). */
const canInspectRuntimeAccountUsage = canSeeComputerRuntimeAccounts;

function serializeServerNotificationPrefs(prefs: serverService.MemberNotificationPreferences) {
  return {
    serverPushMuted: prefs.serverPushMuted,
    serverPushMentionsOnly: prefs.serverPushMentionsOnly,
    serverPushMode: prefs.serverPushMode,
  };
}

function emitServerNotificationPrefsUpdated(
  req: { app: { get(key: string): unknown }; params: { id: string }; userId?: string },
  prefs: serverService.MemberNotificationPreferences,
): void {
  if (!prefs.changed) return;
  const io = req.app.get("io") as SocketServer | undefined;
  // A server moving to or from `none` enters or leaves the badge (contract
  // §6): a full snapshot, not behind the receiver-state switch.
  requestBadgeSnapshot(req.userId, "push_mode", io);
  if (!isReceiverStatePushEnabled()) return;
  // Same payload as PUT /notification-levels (contract §2.3): `type` and
  // `level` added, the older fields unchanged.
  io?.to(`user:${req.userId}`).emit("notification_prefs:updated", {
    type: "server",
    serverId: req.params.id,
    scopeId: req.params.id,
    level: prefs.serverPushMode,
    prefs: serializeServerNotificationPrefs(prefs),
    prefsVersion: prefs.prefsVersion,
  });
}

function emitServerOrderUpdated(
  req: { app: { get(key: string): unknown }; userId?: string },
  order: serverService.ServerSwitcherOrderPreferences,
): void {
  if (!req.userId || !isReceiverStatePushEnabled()) return;
  const io = req.app.get("io") as SocketServer | undefined;
  io?.to(`user:${req.userId}`).emit("server_order:updated", {
    serverIds: order.serverOrder,
    serverOrderVersion: order.serverOrderVersion,
  });
}

function emitPinnedUpdated(
  req: { app: { get(key: string): unknown }; userId?: string },
  order: serverService.SidebarOrderPreferences & { pinned: serverService.SidebarPinnedRef[] },
): void {
  if (!req.userId || !isReceiverStatePushEnabled()) return;
  const io = req.app.get("io") as SocketServer | undefined;
  io?.to(`user:${req.userId}`).emit("pinned:updated", {
    pinned: order.pinned,
    pinnedVersion: order.pinnedVersion,
  });
}

function sendRailPlacesVersionConflict(res: Response, current: MemberRailPlaces): void {
  // refusal-ok: top-level placesVersion, places and desktopPlaces state what the member's other client wrote; refuse() writes no top-level fields
  res.status(409).json({
    error: "Your places changed on another client",
    code: "RAIL_PLACES_VERSION_CONFLICT",
    placesVersion: current.placesVersion,
    places: current.places,
    desktopPlaces: current.desktopPlaces,
  });
}

/** The person's places on this server changed: every one of their clients redraws its rail / tab bar from this. */
function emitRailPlacesUpdated(
  req: { app: { get(key: string): unknown }; userId?: string },
  serverId: string,
  places: MemberRailPlaces,
): void {
  if (!req.userId || !isReceiverStatePushEnabled()) return;
  const io = req.app.get("io") as SocketServer | undefined;
  io?.to(`user:${req.userId}`).emit("rail_places:updated", {
    serverId,
    places: places.places,
    desktopPlaces: places.desktopPlaces,
    placesVersion: places.placesVersion,
  });
}

function sendMobilePlacesVersionConflict(res: Response, current: MemberRailPlaces): void {
  // refusal-ok: top-level mobilePlacesVersion and mobilePlaces state what the member's other client wrote; refuse() writes no top-level fields
  res.status(409).json({
    error: "Your places changed on another phone or tablet",
    code: "MOBILE_PLACES_VERSION_CONFLICT",
    mobilePlacesVersion: current.mobilePlacesVersion,
    mobilePlaces: current.mobilePlaces,
    mobileBarCount: current.mobileBarCount,
  });
}

/**
 * The person's phone-and-tablet list (or the phone's bar count) on this
 * server changed: their clients redraw it from this. Its own event, not
 * rail_places:updated, which older clients read as the desktop list.
 */
function emitMobilePlacesUpdated(
  req: { app: { get(key: string): unknown }; userId?: string },
  serverId: string,
  places: MemberRailPlaces,
): void {
  if (!req.userId || !isReceiverStatePushEnabled()) return;
  const io = req.app.get("io") as SocketServer | undefined;
  io?.to(`user:${req.userId}`).emit("mobile_places:updated", {
    serverId,
    mobilePlaces: places.mobilePlaces,
    mobilePlacesVersion: places.mobilePlacesVersion,
    mobileBarCount: places.mobileBarCount,
  });
}

type CreateScopeAttestationRequest = {
  scope: string;
};

function normalizeOrderIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    if (seen.has(item)) continue;
    seen.add(item);
    ids.push(item);
  }
  return ids;
}

function normalizePinnedRefs(value: unknown): serverService.SidebarPinnedRef[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const refs: serverService.SidebarPinnedRef[] = [];
  for (const item of value) {
    if (
      !item ||
      typeof item !== "object" ||
      !("kind" in item) ||
      !("id" in item) ||
      (item.kind !== "channel" && item.kind !== "agent" && item.kind !== "human") ||
      typeof item.id !== "string"
    ) {
      return null;
    }
    const key = `${item.kind}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ kind: item.kind, id: item.id });
  }
  return refs;
}

const MAX_SIDEBAR_CUSTOM_SECTIONS = 50;
const MAX_SIDEBAR_SECTION_PLACEMENTS = 1000;
function normalizeCustomSections(value: unknown): serverService.SidebarCustomSection[] | null {
  if (!Array.isArray(value) || value.length > MAX_SIDEBAR_CUSTOM_SECTIONS) return null;
  const seen = new Set<string>();
  const sections: serverService.SidebarCustomSection[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const raw = item as Record<string, unknown>;
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (
      typeof raw.id !== "string"
      || raw.id.length === 0
      || raw.id.length > 80
      || raw.id.startsWith("system:")
      || name.length === 0
      || name.length > 80
      || (raw.emoji !== null && raw.emoji !== undefined && (typeof raw.emoji !== "string" || raw.emoji.length > 16))
      || typeof raw.sortMode !== "string"
      || !SIDEBAR_SORT_MODES.has(raw.sortMode)
      || seen.has(raw.id)
    ) return null;
    seen.add(raw.id);
    sections.push({
      id: raw.id,
      name,
      emoji: typeof raw.emoji === "string" && raw.emoji.length > 0 ? raw.emoji : null,
      sortMode: raw.sortMode as serverService.SidebarCustomSection["sortMode"],
    });
  }
  return sections;
}

function normalizeSectionPlacements(value: unknown): serverService.SidebarSectionPlacement[] | null {
  if (!Array.isArray(value) || value.length > MAX_SIDEBAR_SECTION_PLACEMENTS) return null;
  const placements: serverService.SidebarSectionPlacement[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const raw = item as Record<string, unknown>;
    if (
      (raw.kind !== "channel" && raw.kind !== "agent")
      || typeof raw.id !== "string"
      || typeof raw.sectionId !== "string"
      || typeof raw.position !== "number"
      || !Number.isFinite(raw.position)
    ) return null;
    placements.push({ kind: raw.kind, id: raw.id, sectionId: raw.sectionId, position: raw.position });
  }
  return placements;
}

const SIDEBAR_SORT_MODES = new Set(["manual", "recent", "az"]);
const CHANNEL_PANEL_TAB_IDS = new Set(["chat", "tasks", "files"]);
const AGENT_PANEL_TAB_IDS = new Set(["profile", "chat", "dms", "reminders", "workspace", "integrations", "mcp", "activity", "usage", "screen"]);
type ServerMemberProfile = NonNullable<Awaited<ReturnType<typeof serverService.getServerMemberProfile>>>;
type ChannelScopedHumanProfile = Pick<ServerMemberProfile, "userId" | "name" | "displayName" | "description" | "avatarUrl"> & {
  serverId: string;
  serverName: string;
  serverSlug: string;
  email: null;
  gravatarHash: "";
  role: null;
  joinedAt: null;
  membershipStatus: "active";
  createdAgents: [];
  profileProjection: "channel_summary";
};

function normalizeSidebarSortMode(value: unknown): "manual" | "recent" | "az" | null {
  return typeof value === "string" && SIDEBAR_SORT_MODES.has(value)
    ? (value as "manual" | "recent" | "az")
    : null;
}

function arraysEqual(a: string[], b: string[]) {
  return a.length === b.length && a.every((value, idx) => value === b[idx]);
}

function toChannelScopedHumanProfile(profile: ServerMemberProfile | null): ChannelScopedHumanProfile | null {
  if (!profile) return profile;
  return {
    // Joint-channel human profile visibility is identity-only. Do not leak
    // peer-server private/member graph details such as role, email, join
    // date, or agents created outside the shared channel.
    userId: profile.userId,
    serverId: profile.serverId,
    serverName: profile.serverName,
    serverSlug: profile.serverSlug,
    name: profile.name,
    displayName: profile.displayName,
    description: profile.description,
    avatarUrl: profile.avatarUrl,
    email: null,
    gravatarHash: "",
    role: null,
    joinedAt: null,
    membershipStatus: "active",
    createdAgents: [],
    profileProjection: "channel_summary",
  };
}

function parseCreateScopeAttestationRequest(raw: unknown): CreateScopeAttestationRequest {
  if (!raw || typeof raw !== "object") {
    throw new Error("Request body must be a JSON object");
  }

  const body = raw as Record<string, unknown>;
  const scope = typeof body.scope === "string"
    ? body.scope.trim()
    : "";

  if (!scope) {
    throw new Error("scope is required");
  }

  return { scope };
}

function getAgreementRequestMetadata(req: { ip?: string; get: (name: string) => string | undefined }) {
  return {
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  };
}

async function canCreateScopeAttestation(serverId: string, userId: string, scope: string) {
  const role = await getActorServerRoleInServer(serverId, "user", userId);
  if (!role) {
    return null;
  }

  switch (scope) {
    case "web-trace-batch:create":
      return true;
    case "feedback-report:create":
      return actorRoleHasServerCapability(role, "editAgents");
    default:
      return null;
  }
}

function scopeAttestationAudience(scope: string): string | null {
  switch (scope) {
    case "web-trace-batch:create":
      return "trace-ingest-worker";
    case "feedback-report:create":
      return "feedback-worker";
    default:
      return null;
  }
}

function scopeAttestationResource(scope: string, serverId: string): string | null {
  switch (scope) {
    case "web-trace-batch:create":
      return `servers/${serverId}/web-traces`;
    case "feedback-report:create":
      return `servers/${serverId}/feedback-reports`;
    default:
      return null;
  }
}

function filterOrderIds(ids: string[], allowedIds: Set<string>): string[] {
  const next: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!allowedIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    next.push(id);
  }
  return next;
}

/**
 * The agent lounges `userId` may pin or close in the sidebar
 * (#proj-chat:30a58e4d). Lounges are not in the channel list, so `readable`
 * offers them by the channel read rule (filterUserAccessibleChannelIds: any
 * non-guest member reads a lounge, Guests do not), only while
 * agent_lounge_v0 is on and while the lounge is live (channel and agent not
 * gone). `all`: every lounge of the Server, so a stored id of one that is
 * not readable can be told apart and dropped. A sidebar preference never
 * joins the lounge.
 */
async function listSidebarLoungeIds(serverId: string, userId: string): Promise<{ all: Set<string>; readable: Set<string> }> {
  const lounges = await listServerLounges(serverId);
  const all = new Set(lounges.map((lounge) => lounge.channelId));
  const live = lounges.filter((lounge) => lounge.live).map((lounge) => lounge.channelId);
  if (live.length === 0) return { all, readable: new Set() };
  const flag = await evaluateFeatureFlag({ key: AGENT_LOUNGE_FEATURE_FLAG_KEY, serverId, userId });
  if (!flag.enabled) return { all, readable: new Set() };
  return { all, readable: await channelService.filterUserAccessibleChannelIds(live, userId, asServerId(serverId)) };
}

async function getAllowedSidebarIds(serverId: string, userId: string, opts: { traceQuery?: DbQueryTracer } = {}) {
  const [channels, agents, dms, removedPeerDmIds, durableDmPinTargets, memberIds, lounges] = await Promise.all([
    channelService.listChannels(serverId, userId, { traceQuery: opts.traceQuery }),
    agentService.listAgents(serverId, false, { traceQuery: opts.traceQuery }),
    channelService.listDMChannels(serverId, userId, { traceQuery: opts.traceQuery }),
    channelService.listUserDMChannelIdsIncludingRemoved(serverId, userId, { traceQuery: opts.traceQuery }),
    channelService.listUserDMPinTargetsIncludingRemoved(serverId, userId, { traceQuery: opts.traceQuery }),
    serverService.listServerMemberIds(serverId),
    listSidebarLoungeIds(serverId, userId),
  ]);
  const dmIds = new Set([...dms.map((dm) => dm.id), ...removedPeerDmIds]);
  const dmPeerByChannelId = new Map<string, serverService.SidebarPinnedRef>();
  const dmChannelIdByPeerRef = new Map<string, string>();
  for (const dm of dms) {
    const kind = dm.peerType === "agent" ? "agent" : "human";
    const ref: serverService.SidebarPinnedRef = { kind, id: dm.peerId };
    const key = sidebarPinnedRefKey(ref);
    dmPeerByChannelId.set(dm.id, ref);
    if (!dmChannelIdByPeerRef.has(key)) {
      dmChannelIdByPeerRef.set(key, dm.id);
    }
  }
  for (const target of durableDmPinTargets) {
    const ref: serverService.SidebarPinnedRef = { kind: target.peerType, id: target.peerId };
    const key = sidebarPinnedRefKey(ref);
    if (!dmPeerByChannelId.has(target.channelId)) {
      dmPeerByChannelId.set(target.channelId, ref);
    }
    if (!dmChannelIdByPeerRef.has(key)) {
      dmChannelIdByPeerRef.set(key, target.channelId);
    }
  }

  return {
    channelIds: new Set(channels.map((channel) => channel.id)),
    // Lounges the user may pin (kind "channel") or close (hiddenDmIds); not
    // channel order or sections.
    loungeIds: lounges.readable,
    allLoungeIds: lounges.all,
    agentIds: new Set(agents.map((agent) => agent.id)),
    humanIds: new Set(memberIds),
    dmIds,
    dmPeerByChannelId,
    dmChannelIdByPeerRef,
    channelsCount: channels.length,
    agentsCount: agents.length,
    dmsCount: dms.length,
    removedPeerDmIdsCount: removedPeerDmIds.length,
    durableDmPinTargetsCount: durableDmPinTargets.length,
  };
}

type SidebarPinContext = Awaited<ReturnType<typeof getAllowedSidebarIds>>;

function canonicalizeSidebarSections(
  customSections: serverService.SidebarCustomSection[],
  sectionOrder: string[],
  placements: serverService.SidebarSectionPlacement[],
  context: SidebarPinContext,
  previousPlacements?: serverService.SidebarSectionPlacement[],
): Pick<serverService.SidebarOrderPreferences, "customSections" | "sectionOrder" | "sectionPlacements"> {
  const customIds = new Set(customSections.map((section) => section.id));
  const systemIds = ["system:pinned", "system:joint", "system:channels", "system:dms"];
  const allowedSectionIds = new Set([...systemIds, ...customIds]);
  const orderedSectionIds: string[] = [];
  const seenSections = new Set<string>();
  for (const sectionId of [...sectionOrder, ...systemIds, ...customSections.map((section) => section.id)]) {
    if (!allowedSectionIds.has(sectionId) || seenSections.has(sectionId)) continue;
    seenSections.add(sectionId);
    orderedSectionIds.push(sectionId);
  }

  // One sidebar item per conversation. Clients write two keys for an agent DM's section placement:
  // `channel:<dmId>` (the web's section dialog, row menu, drag from Direct Messages and channel
  // settings) and `agent:<agentId>` (the mobile apps, and the web when the agent is pinned or already
  // placed by its agent key). When the agent is placed in a custom section, every DM channel with
  // that agent counts as the same row: clients resolve `agent:` to one of the agent's DMs, but not
  // all to the same one (an agent can have more than one), and returning both keys made clients
  // that key rows by conversation (the mobile Home list) crash on the duplicate key at every launch.
  // So one key is kept: on a write ([previousPlacements] given), the key this request newly placed
  // when only that one is new (the user's latest intent, e.g. the web dialog adding `channel:` while
  // `agent:` sits in another section); otherwise the `agent:` key. DM channels of an agent that is
  // not placed itself are each kept. Converging the clients on one key is the web sidebar's follow-up.
  const isLive = (placement: serverService.SidebarSectionPlacement): boolean => {
    if (!customIds.has(placement.sectionId)) return false;
    return placement.kind === "agent"
      ? context.agentIds.has(placement.id)
      : context.channelIds.has(placement.id) || context.dmIds.has(placement.id);
  };
  const live = [...placements].sort((a, b) => a.position - b.position).filter(isLive);
  const previousKeys = previousPlacements
    ? new Set(previousPlacements.map((placement) => `${placement.kind}:${placement.id}:${placement.sectionId}`))
    : null;
  const isNew = (placement: serverService.SidebarSectionPlacement): boolean =>
    previousKeys !== null && !previousKeys.has(`${placement.kind}:${placement.id}:${placement.sectionId}`);
  const agentPlacements = new Map<string, serverService.SidebarSectionPlacement[]>();
  for (const placement of live) {
    if (placement.kind === "agent") agentPlacements.set(placement.id, [...(agentPlacements.get(placement.id) ?? []), placement]);
  }
  const aliasPlacements = new Map<string, serverService.SidebarSectionPlacement[]>();
  for (const placement of live) {
    if (placement.kind !== "channel") continue;
    const peer = context.dmPeerByChannelId.get(placement.id);
    if (peer?.kind !== "agent" || !agentPlacements.has(peer.id)) continue;
    aliasPlacements.set(peer.id, [...(aliasPlacements.get(peer.id) ?? []), placement]);
  }
  const dropped = new Set<serverService.SidebarSectionPlacement>();
  for (const [agentId, aliases] of aliasPlacements) {
    const agents = agentPlacements.get(agentId) ?? [];
    const keepAlias = aliases.some(isNew) && !agents.some(isNew);
    for (const placement of keepAlias ? agents : aliases) dropped.add(placement);
  }

  const seenItems = new Set<string>();
  const nextPlacements: serverService.SidebarSectionPlacement[] = [];
  const positions = new Map<string, number>();
  for (const placement of live) {
    if (dropped.has(placement)) continue;
    const itemKey = `${placement.kind}:${placement.id}`;
    if (seenItems.has(itemKey)) continue;
    seenItems.add(itemKey);
    const position = positions.get(placement.sectionId) ?? 0;
    positions.set(placement.sectionId, position + 1);
    nextPlacements.push({ ...placement, position });
  }
  return { customSections, sectionOrder: orderedSectionIds, sectionPlacements: nextPlacements };
}

function sidebarPinnedRefKey(ref: serverService.SidebarPinnedRef): string {
  return `${ref.kind}:${ref.id}`;
}

function refFromLegacyPinnedId(id: string, context: SidebarPinContext): serverService.SidebarPinnedRef | null {
  if (context.channelIds.has(id) || context.loungeIds.has(id)) return { kind: "channel", id };
  const dmPeer = context.dmPeerByChannelId.get(id);
  if (dmPeer) return dmPeer;
  if (context.agentIds.has(id)) return { kind: "agent", id };
  return null;
}

function canonicalizePinnedRefs(
  refs: serverService.SidebarPinnedRef[],
  context: SidebarPinContext,
): serverService.SidebarPinnedRef[] {
  const pinned: serverService.SidebarPinnedRef[] = [];
  const seen = new Set<string>();
  for (const rawRef of refs) {
    const ref = rawRef.kind === "channel"
      ? (context.dmPeerByChannelId.get(rawRef.id) ?? rawRef)
      : rawRef;
    if (ref.kind === "channel" && !context.channelIds.has(ref.id) && !context.loungeIds.has(ref.id)) continue;
    const key = sidebarPinnedRefKey(ref);
    if (
      ref.kind === "agent"
      && !context.agentIds.has(ref.id)
      && !context.dmChannelIdByPeerRef.has(key)
    ) continue;
    if (
      ref.kind === "human"
      && !context.humanIds.has(ref.id)
      && !context.dmChannelIdByPeerRef.has(key)
    ) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    pinned.push(ref);
  }
  return pinned;
}

function synthesizePinnedRefsFromLegacy(
  order: Pick<serverService.SidebarOrderPreferences, "pinnedChannelIds" | "pinnedAgentIds" | "pinnedOrder">,
  context: SidebarPinContext,
): serverService.SidebarPinnedRef[] {
  const pinned: serverService.SidebarPinnedRef[] = [];
  const seen = new Set<string>();
  const addRef = (ref: serverService.SidebarPinnedRef | null) => {
    if (!ref) return;
    const key = sidebarPinnedRefKey(ref);
    if (seen.has(key)) return;
    seen.add(key);
    pinned.push(ref);
  };

  for (const id of order.pinnedOrder) {
    addRef(refFromLegacyPinnedId(id, context));
  }
  for (const id of order.pinnedChannelIds) {
    addRef(refFromLegacyPinnedId(id, context));
  }
  for (const id of order.pinnedAgentIds) {
    if (context.agentIds.has(id)) addRef({ kind: "agent", id });
  }

  return pinned;
}

function projectLegacyPinnedFields(
  pinned: serverService.SidebarPinnedRef[],
  context: SidebarPinContext,
): Pick<serverService.SidebarOrderPreferences, "pinnedChannelIds" | "pinnedAgentIds" | "pinnedOrder"> {
  const pinnedChannelIds: string[] = [];
  const pinnedAgentIds: string[] = [];
  const pinnedOrder: string[] = [];
  const seenChannelIds = new Set<string>();
  const seenAgentIds = new Set<string>();
  const addChannelId = (id: string) => {
    if (seenChannelIds.has(id)) return;
    seenChannelIds.add(id);
    pinnedChannelIds.push(id);
    pinnedOrder.push(id);
  };
  const addAgentId = (id: string) => {
    if (seenAgentIds.has(id)) return;
    seenAgentIds.add(id);
    pinnedAgentIds.push(id);
    pinnedOrder.push(id);
  };

  for (const ref of pinned) {
    if (ref.kind === "channel") {
      addChannelId(ref.id);
    } else if (ref.kind === "agent") {
      addAgentId(ref.id);
    } else {
      const dmChannelId = context.dmChannelIdByPeerRef.get(sidebarPinnedRefKey(ref));
      if (dmChannelId) addChannelId(dmChannelId);
    }
  }

  return { pinnedChannelIds, pinnedAgentIds, pinnedOrder };
}

function mergeLegacyPinnedFields(
  projected: Pick<serverService.SidebarOrderPreferences, "pinnedChannelIds" | "pinnedAgentIds" | "pinnedOrder">,
  legacy: Pick<serverService.SidebarOrderPreferences, "pinnedChannelIds" | "pinnedAgentIds" | "pinnedOrder">,
  context: SidebarPinContext,
): Pick<serverService.SidebarOrderPreferences, "pinnedChannelIds" | "pinnedAgentIds" | "pinnedOrder"> {
  const appendMissing = (base: string[], extra: string[]) => {
    const seen = new Set(base);
    const merged = [...base];
    for (const id of extra) {
      if (seen.has(id)) continue;
      seen.add(id);
      merged.push(id);
    }
    return merged;
  };

  const refForOrderId = (id: string): serverService.SidebarPinnedRef | null => {
    const legacyRef = refFromLegacyPinnedId(id, context);
    if (legacyRef) return legacyRef;
    const agentRef: serverService.SidebarPinnedRef = { kind: "agent", id };
    if (context.dmChannelIdByPeerRef.has(sidebarPinnedRefKey(agentRef))) return agentRef;
    const humanRef: serverService.SidebarPinnedRef = { kind: "human", id };
    return context.dmChannelIdByPeerRef.has(sidebarPinnedRefKey(humanRef)) ? humanRef : null;
  };
  const legacyOrderRefKeys = new Set(
    legacy.pinnedOrder
      .map(refForOrderId)
      .filter((ref): ref is serverService.SidebarPinnedRef => ref !== null)
      .map(sidebarPinnedRefKey),
  );
  const newOnlyProjectedOrder = projected.pinnedOrder.filter((id) => {
    const ref = refForOrderId(id);
    return !ref || !legacyOrderRefKeys.has(sidebarPinnedRefKey(ref));
  });

  return {
    pinnedChannelIds: appendMissing(projected.pinnedChannelIds, legacy.pinnedChannelIds),
    pinnedAgentIds: appendMissing(projected.pinnedAgentIds, legacy.pinnedAgentIds),
    // Preserve an older client's exact order IDs (notably a deleted-agent DM
    // channel id) when the typed projection names the same logical pin by peer
    // entity id. Append only typed pins that legacy storage cannot express.
    pinnedOrder: appendMissing(legacy.pinnedOrder, newOnlyProjectedOrder),
  };
}

function isLegacyExpressiblePinnedRef(ref: serverService.SidebarPinnedRef, context: SidebarPinContext): boolean {
  return ref.kind !== "human" || context.dmChannelIdByPeerRef.has(sidebarPinnedRefKey(ref));
}

function hydrateSidebarPinnedResponse(
  order: serverService.SidebarOrderPreferences,
  context: SidebarPinContext,
): serverService.SidebarOrderPreferences & { pinned: serverService.SidebarPinnedRef[] } {
  const sections = canonicalizeSidebarSections(order.customSections, order.sectionOrder, order.sectionPlacements, context);
  // The stored projection keeps a lounge id while its channel lasts (it is a
  // public channel row); only a lounge the user may still read stays closed
  // or pinned (a Guest's, a flag-off or a gone-agent one is dropped).
  const keepId = (id: string) => !context.allLoungeIds.has(id) || context.loungeIds.has(id);
  const hiddenDmIds = order.hiddenDmIds.filter(keepId);
  if (order.pinned == null) {
    return {
      ...order,
      ...sections,
      hiddenDmIds,
      pinnedChannelIds: order.pinnedChannelIds.filter(keepId),
      pinnedOrder: order.pinnedOrder.filter(keepId),
      pinned: synthesizePinnedRefsFromLegacy(order, context),
    };
  }
  const pinned = canonicalizePinnedRefs(order.pinned, context);
  const legacyProjection = mergeLegacyPinnedFields(projectLegacyPinnedFields(pinned, context), order, context);
  return {
    ...order,
    ...sections,
    hiddenDmIds,
    pinned,
    ...legacyProjection,
    pinnedChannelIds: legacyProjection.pinnedChannelIds.filter(keepId),
    pinnedOrder: legacyProjection.pinnedOrder.filter(keepId),
  };
}

// List user's servers
serverRouter.get("/", async (req, res) => {
  try {
    const servers = await serverService.getOrderedUserServers(req.userId!);
    // Members see whether the server's public page is live, so the app can
    // mark it (cindyz, #wg-rbac:cbca4ee7). Live = the owner made it public AND
    // the rollout gate is on for it, evaluated exactly as the anonymous public
    // route does (server + web, no user), so the mark can never disagree with
    // what a logged-out visitor gets. One batch evaluation for all public
    // servers (fixed query count). The owner-only `publiclyVisible` itself is
    // not sent. (Ark, #wg-rbac:cbca4ee7.)
    const publicIds = servers.filter((server) => server.publiclyVisible).map((server) => server.id);
    const gates = publicIds.length > 0
      ? await evaluateFeatureFlags(publicIds.map((serverId) => ({ key: PUBLIC_SERVER_FEATURE_FLAG_KEY, serverId, platform: "web" as const })))
      : [];
    const live = new Set(publicIds.filter((_, index) => gates[index]?.enabled === true));
    res.json(servers.map(({ publiclyVisible: _publiclyVisible, ...server }) => ({
      ...server,
      publicPageLive: live.has(server.id),
    })));
  } catch {
    res.status(500).json({ error: "Failed to list servers" });
  }
});

// Get current user's persisted switcher order across joined servers.
serverRouter.get("/order", async (req, res) => {
  try {
    const order = await serverService.getServerSwitcherOrder(req.userId!);
    res.json(order);
  } catch {
    res.status(500).json({ error: "Failed to get server order" });
  }
});

// Persist current user's server switcher order across joined servers.
serverRouter.patch("/order", async (req, res) => {
  try {
    const rawServerOrder = req.body?.serverOrder;
    const normalizedServerOrder = normalizeOrderIds(rawServerOrder);
    if (!normalizedServerOrder) {
      refuse(res, 400, { code: "server_order_invalid", error: "Raft couldn't read the new order of your servers. Reload the page and try again." });
      return;
    }

    const previousOrder = await serverService.getServerSwitcherOrder(req.userId!);
    const order = await serverService.updateServerSwitcherOrder(req.userId!, normalizedServerOrder);
    if (order.serverOrderVersion !== previousOrder.serverOrderVersion) {
      emitServerOrderUpdated(req, order);
    }
    res.json(order);
  } catch {
    res.status(500).json({ error: "Failed to update server order" });
  }
});

// Aggregate unread counts by server for the current user.
// Used by the web sidebar to show "other servers have unread" indicators.
serverRouter.get("/unread-summary", async (req, res) => {
  try {
    addTraceEvent("unread_summary.load.started");
    const { value: remembered, stale, staleReason, staleAgeSeconds, traceAttrs: staleTraceAttrs } = await readWithStaleOnOverload({
      clientMaxAge: req.get("X-Raft-Stale-Max-Age"),
      surface: "servers_unread_summary",
      userId: req.userId!,
      scope: "all",
      softTimeoutMs: resolveSoftTimeoutMs(),
      load: async () => {
        const memberships = await tracePhase(
          () => serverService.getUserServers(req.userId!, {
            traceQuery: createTraceDbQueryTracer("server_memberships.loaded"),
          }),
          (_durationMs, result) => ({
            name: "server_memberships.loaded",
            attrs: {
              servers_count: result.length,
            },
          }),
        );
        const summaryInputs = memberships.map((membership) => {
          const historyCutoff = getHistoryCutoff((membership.plan ?? "free") as ServerPlan);
          return {
            serverId: membership.id,
            historyCutoff,
          };
        });
        const unreadCounts = await tracePhase(
          () => channelService.getSidebarUnreadSummaryCounts(memberships.map((membership) => membership.id), req.userId!, {
            traceQuery: createTraceDbQueryTracer("unread_summary.loaded"),
          }),
          (_durationMs, result) => {
            const counts = Object.values(result);
            return {
              name: "unread_summary.loaded",
              attrs: {
                servers_count: memberships.length,
                servers_with_unread_count: counts.filter((count) => count > 0).length,
                total_unread_count: counts.reduce((sum, count) => sum + count, 0),
              },
            };
          },
        );
        // task #235: per-server Activity unread — see activityUnreadSummaryService
        // for the authority/fail-closed contract. The batch loader gets this
        // phase's db tracer so the ONE set-based statement stays visible in the
        // request trace like the other summary queries.
        const activityUnreadByServer = await tracePhase(
          () => computeActivityUnreadCounts(summaryInputs, req.userId!, (inputs, userId) =>
            channelService.getActivityUnreadTotalsBatch(inputs, userId, {
              traceQuery: createTraceDbQueryTracer("activity_unread_summary.loaded"),
            })),
          (_durationMs, counts) => ({
            name: "activity_unread_summary.loaded",
            attrs: {
              servers_count: summaryInputs.length,
              computed_count: counts.size,
              failed_count: summaryInputs.length - counts.size,
            },
          }),
        );
        // Object Activity rows (S6): their own count, never added into activityUnreadCount
        // (older Apps badge it directly). Only for servers with an object app on, inside
        // the plan's history window as the list; a failed read is unknown (absent), as
        // activityUnreadCount's.
        const objectUnreadByServer = await tracePhase(
          () => objectActivityUnreadBatch(summaryInputs, req.userId!).catch((err: unknown) => {
            console.error("[unread-summary] object Activity unread failed", err instanceof Error ? err.message : err);
            return new Map<string, number>();
          }),
          (_durationMs, counts) => ({
            name: "activity_object_unread_summary.loaded",
            attrs: { servers_count: counts.size },
          }),
        );
        const summary = memberships.map((membership) => {
          const activityUnreadCount = activityUnreadByServer.get(membership.id);
          const activityObjectUnreadCount = objectUnreadByServer.get(membership.id);
          return {
            serverId: membership.id,
            unreadCount: unreadCounts[membership.id] ?? 0,
            serverPushMuted: !!membership.serverPushMuted,
            // Attached only when known — the wire distinguishes 0 from absent.
            ...(activityUnreadCount !== undefined ? { activityUnreadCount } : {}),
            ...(activityObjectUnreadCount !== undefined ? { activityObjectUnreadCount } : {}),
          };
        });
        return summary;
      },
    });
    let summary = remembered;
    if (stale) {
      const currentServers = new Set((await serverService.getUserServers(req.userId!)).map(row => String(row.id)));
      summary = remembered.filter(row => currentServers.has(row.serverId));
      res.setHeader(STALE_RESPONSE_HEADER, staleReason ?? "rw_overloaded");
      if (staleAgeSeconds !== undefined) res.setHeader(STALE_AGE_HEADER, staleAgeSeconds);
    }
    addTraceEvent("response.ready", {
      ...staleTraceAttrs,
      stale_served: stale,
      servers_count: summary.length,
      servers_with_unread_count: summary.filter((item) => item.unreadCount > 0).length,
      total_unread_count: summary.reduce((sum, item) => sum + item.unreadCount, 0),
    });
    res.json(summary);
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to get unread summary",
      logPrefix: "Failed to get unread summary:",
      err,
      risingWaveUnconfiguredAs503: true,
    });
  }
});

// Create server
serverRouter.post("/", async (req, res) => {
  try {
    const server = await createServerAsOwner(req.body, req.userId!);
    recordServerCreated(req, server, req.userId!);
    res.json(server);
  } catch (err) {
    if (err instanceof ServerCreateInputError) {
      if (err.code) refuse(res, err.status, { code: err.code, error: err.message });
      else res.status(err.status).json({ error: err.message });
    } else if (err instanceof RefusalError) {
      refuse(res, err.status, err.refusal);
    } else {
      res.status(500).json({ error: "Failed to create server" });
    }
  }
});

// Join the canonical community server. User-scoped (no `:id` path), so any
// authenticated user can join without providing X-Server-Id. Reuses the
// same `addMember` path as accept-invite but does not require an invite
// token — all registered users are allowed to join the community server.
// Registration order: must come BEFORE the `/:id` lockdown below so
// "community" is not treated as a server id.
serverRouter.post("/join-community", async (req, res) => {
  try {
    const agreementId = typeof req.body?.agreementId === "string" ? req.body.agreementId : null;
    const rawSlug = req.body?.slug;
    if (rawSlug !== undefined && !inviteService.isCommunityServerSlug(rawSlug)) {
      refuse(res, 400, { code: "community_server_slug_unsupported", error: "Unsupported community server slug" });
      return;
    }
    const result = await inviteService.joinCommunityServer(req.userId!, {
      agreementId,
      slug: rawSlug,
      ...getAgreementRequestMetadata(req),
    });
    // Committed: deliver the server.member_added App Notification now.
    kickAppNotificationDelivery();
    const io = req.app.get("io") as SocketServer | undefined;
    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    // A new server joins the person's badge (badge contract §6: a full snapshot).
    requestBadgeSnapshot(req.userId, "membership", io);
    if (io) {
      io.to(`server:${result.serverId}`).emit("server:member-added", {
        serverId: result.serverId,
        userId: req.userId!,
      });
      if (agentOrchestrator) {
        void onboardingService.triggerNewMemberOnboarding(io, agentOrchestrator, result.serverId, req.userId!).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[Onboarding] Failed to trigger member onboarding after community join for ${req.userId}: ${msg}`);
        });
      }
    }
    res.json(result);
  } catch (err: any) {
    const agreementResponse = serverAgreementService.agreementErrorResponse(err);
    if (agreementResponse) {
      res.status(agreementResponse.status).json(agreementResponse.body);
      return;
    }
    // The Raft License's user limit (source-available): 403 with its code.
    if (err instanceof DeploymentUserLimitError) {
      refuse(res, err.status, err.refusal);
      return;
    }
    const msg = err?.message || "";
    if (msg.includes("not available")) {
      refuse(res, 404, serviceMessageRefusal("community_server_unavailable", msg, "Community server is not available"));
    } else if (msg.includes("already")) {
      refuse(res, 400, serviceMessageRefusal("already_member", msg, "You are already a member of this server"));
    } else if (msg.includes("seat limit") || msg.includes("limit reached")) {
      // The code only: someone joining isn't a member yet, so no numbers.
      refuse(res, 403, serviceMessageRefusal(err instanceof HumanSeatLimitError ? err.code : "community_join_limit_reached", msg, "This server has reached its seat limit, so you can't join it right now."));
    } else {
      sendJsonServerError(req, res, {
        error: "Failed to join community server",
        logPrefix: "Join community error:",
        err,
      });
    }
  }
});

// Lockdown middleware for all `/:id/*` sub-routes: X-Server-Id header must
// match the URL `:id` and the caller must be a non-deleted member. The
// no-`:id` routes above (list, create, unread-summary, join-community) are
// intentionally not covered — they are user-scoped, not server-scoped.
// Registration order matters: this must come AFTER the no-`:id` handlers so
// they can match first (otherwise "/unread-summary" would be captured as `:id`).
// Introduced 2026-04-19 for #proj-security task #10 (msg=256c4eda).
// Labs has an exact 403 cross-server contract, so it performs its own scope
// check before the generic server router's legacy 400 mismatch response.
serverRouter.use("/:id/labs", serverLabsRouter);
// Data exports (routes/dataExports.ts): before the lockdown, which refuses
// closed servers, because an owner may export a closed server's full history
// until its purge. The router makes the lockdown's checks itself.
serverRouter.use("/:id/data-exports", serverDataExportsRouter);
serverRouter.use("/:id", requireServerMatchesParam);
// SSO settings (rfcs/083-server-sso.md); answered as an unknown route while server_sso_v1 is off.
serverRouter.use("/:id/sso", serverSsoRouter);
// View Context grants (#wg-ax:#15; answered as an unknown route while agent_context_view_v0 is off).
// Refuses Guests itself (owner/admin only, or a revoke by the grant's granter).
serverRouter.use("/:id/agent-context-view-grants", agentContextViewGrantRouter);
// Agent state-history read log (#wg-rbac:#142). Refuses Guests itself.
serverRouter.use("/:id/agent-state-history", agentStateHistoryRouter);
// The personal assistant was removed: its routes answer 410 `assistant_removed`
// (old apps and clients still call them), but for an owner retracting a message
// their assistant sent as them.
serverRouter.delete("/:id/assistant/delegated/:messageId", handleDelegatedMessageRetraction);
serverRouter.use("/:id/assistant", answerAssistantRemoved);

const guestHiddenServerSurfaces: string[] = [
  "/:id/settings",
  "/:id/onboarding-settings",
  "/:id/setup-projection",
  "/:id/usage",
  "/:id/invites",
  "/:id/join-links",
  "/:id/audit-events",
];

// Guests retain the minimal server identity needed to enter the workspace,
// but server-wide settings, directories, profiles, counts, Apps, Agents, and
// Computers stay hidden. Channel roster/read policy is resolved separately.
serverRouter.use(guestHiddenServerSurfaces, async (req, res, next) => {
  const callerRole = await getActorServerRoleInServer(String(req.params.id), "user", req.userId!);
  if (callerRole === "guest") {
    refuse(res, 403, SERVER_MANAGEMENT_GUEST_REFUSAL);
    return;
  }
  next();
});

serverRouter.get("/:id/agreement", async (req, res) => {
  try {
    const canManageServer = await serverService.userCanEditServerSettings(req.params.id, req.userId!);
    if (!canManageServer) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage the pre-join agreement" });
      return;
    }
    const active = await serverAgreementService.getActiveAgreement(req.params.id);
    res.json({
      enabled: !!active,
      agreement: active,
    });
  } catch {
    res.status(500).json({ error: "Failed to load pre-join agreement" });
  }
});


serverRouter.put("/:id/agreement", async (req, res) => {
  try {
    const canManageServer = await serverService.userCanEditServerSettings(req.params.id, req.userId!);
    if (!canManageServer) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can manage the pre-join agreement" });
      return;
    }
    const enabled = req.body?.enabled === true;
    const active = await serverAgreementService.configureAgreement(req.params.id, req.userId!, {
      enabled,
      title: typeof req.body?.title === "string" ? req.body.title : "",
      bodyMarkdown: typeof req.body?.bodyMarkdown === "string" ? req.body.bodyMarkdown : "",
    });
    res.json({
      enabled: !!active,
      agreement: active,
    });
  } catch (err: any) {
    const msg = err?.message || "";
    if (msg.includes("required") || msg.includes("characters")) {
      refuse(res, 400, serviceMessageRefusal("server_agreement_invalid", msg, "The pre-join agreement needs a title and a body within the length limit"));
      return;
    }
    sendJsonServerError(req, res, {
      error: "Failed to update pre-join agreement",
      logPrefix: "Update pre-join agreement error:",
      err,
    });
  }
});

// Archive (soft-delete) server — owner only
serverRouter.delete("/:id", async (req, res) => {
  try {
    const isOwner = await serverService.userIsServerOwnerIncludingDeleted(req.params.id, req.userId!);
    if (!isOwner) {
      refuse(res, 403, { code: "server_delete_owner_only", error: "Only the server owner can delete a server" });
      return;
    }
    const memberIds = await serverService.listServerMemberIds(req.params.id);
    const deletion = await serverService.deleteServer(req.params.id, { deletedByUserId: req.userId! });
    if (!deletion) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const io = req.app.get("io") as SocketServer | undefined;
    if (deletion.newlyDeleted) {
      // Non-authoritative domain event for clients already in the deleted server room.
      // The per-user membership removal below is the contract that clears stale server lists.
      io?.to(`server:${req.params.id}`).emit("server:deleted", {
        serverId: req.params.id,
      });
      for (const userId of memberIds) {
        io?.to(`user:${userId}`).emit("server:membership-removed", {
          serverId: req.params.id,
        });
      }
      // The server leaves each member's badge (a full snapshot without it).
      requestBadgeSnapshots(memberIds, "membership", io);
    }
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to delete server" });
  }
});

// Update server profile (name) — owner/admin
serverRouter.patch("/:id", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!actorRoleHasServerCapability(callerRole, "editServerSettings")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can edit the server profile" });
      return;
    }

    const { name, hideHumansFromMembers } = req.body ?? {};
    const updates: { name?: string; hideHumansFromMembers?: boolean } = {};

    if (name !== undefined) {
      if (typeof name !== "string") {
        refuse(res, 400, { code: "server_name_invalid", error: "The server's new name must be text." });
        return;
      }
      const trimmed = name.trim();
      if (!trimmed) {
        refuse(res, 400, { code: "server_name_invalid", error: "The server's new name can't be empty." });
        return;
      }
      if (trimmed.length > SERVER_NAME_MAX_LENGTH) {
        refuse(res, 400, { code: "server_name_invalid", error: `The server's new name can be at most ${SERVER_NAME_MAX_LENGTH} characters.` });
        return;
      }
      const notOneLine = await serverService.serverRenameOneLineRefusal(req.params.id, trimmed);
      if (notOneLine) {
        refuse(res, 400, { code: "server_name_invalid", error: notOneLine });
        return;
      }
      updates.name = trimmed;
    }

    if (hideHumansFromMembers !== undefined) {
      if (typeof hideHumansFromMembers !== "boolean") {
        refuse(res, 400, { code: "server_hide_humans_invalid", error: "Raft couldn't read whether to hide the human directory from members. Reload the page and try again." });
        return;
      }
      updates.hideHumansFromMembers = hideHumansFromMembers;
    }

    if (updates.name === undefined && updates.hideHumansFromMembers === undefined) {
      refuse(res, 400, { code: "server_update_empty", error: "This request changes nothing on the server. Give it a new name, or choose whether to hide the human directory from members." });
      return;
    }

    const updated = await serverService.updateServerProfile(req.params.id, updates, {
      audit: { actor: { type: "human", id: req.userId! }, source: "web", actorRole: callerRole },
    });
    if (!updated) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    res.json(updated);
  } catch {
    res.status(500).json({ error: "Failed to update server" });
  }
});

// Upload server avatar — owner/admin
serverRouter.post("/:id/avatar", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!actorRoleHasServerCapability(callerRole, "editServerSettings")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can edit the server profile" });
      return;
    }

    const server = await serverService.getServer(req.params.id);
    if (!server) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    const uploaded = await runSingleAvatarUpload(serverAvatarUpload, req);
    if (!uploaded) {
      refuse(res, 400, { code: "avatar_file_required", error: "No avatar file provided" });
      return;
    }

    const avatarUrl = await storeServerAvatar(server.id, server.avatarUrl, uploaded.buffer);
    const updated = await serverService.updateServerProfile(server.id, { avatarUrl }, {
      audit: { actor: { type: "human", id: req.userId! }, source: "web", actorRole: callerRole },
    });
    if (!updated) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    res.json(updated);
  } catch (err: any) {
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      // refusal-ok: top-level maxBytes states the limit (as the user and agent avatar uploads in auth.ts and agents.ts answer it); refuse() writes no top-level fields
      res.status(400).json({
        error: PROFILE_AVATAR_TOO_LARGE_MESSAGE,
        errorCode: "PROFILE_AVATAR_TOO_LARGE",
        maxBytes: MAX_PROFILE_AVATAR_BYTES,
      });
      return;
    }
    const formRefusal = imageUploadFormRefusal(err, AVATAR_UPLOAD_FIELD);
    if (formRefusal) {
      refuse(res, 400, formRefusal);
      return;
    }
    if (err.message?.includes(PROFILE_AVATAR_BAD_FORMAT_MESSAGE)) {
      refuse(res, 400, serviceMessageRefusal("PROFILE_AVATAR_BAD_FORMAT", err.message, PROFILE_AVATAR_BAD_FORMAT_MESSAGE));
      return;
    }
    sendJsonServerError(req, res, {
      error: "Failed to upload avatar",
      logPrefix: "Server avatar upload error:",
      err,
    });
  }
});

/**
 * A Guest's binding to `channelId` ended (left, removed, promoted), so the
 * channel's `hasExternalRelation` may have changed: an id-only
 * `channel:updated` makes each client in the channel re-read its own row.
 */
function emitGuestChannelRelationChanged(io: SocketServer | undefined, channelId: string | null): void {
  if (channelId) io?.to(`channel:${channelId}`).emit("channel:updated", { channelId });
}

// Leave server — any member can self-remove as long as at least one owner remains.
serverRouter.post("/:id/leave", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    if (callerRole === "owner") {
      const ownerCount = await serverService.countOwners(req.params.id);
      if (ownerCount <= 1) {
        refuse(res, 405, { code: "last_owner", error: "A server must have at least one owner. Add another owner before leaving." });
        return;
      }
    }

    const guestChannelId = callerRole === "guest" ? await channelService.getGuestChannelId(req.params.id, req.userId!) : null;
    const { releasedTaskIds, detachedComputers } = await serverService.removeMember(req.params.id, req.userId!, {
      reason: "left",
      actorUserId: req.userId!,
      actorRole: callerRole,
      // The Computers they are the Attached by of are handed over or deleted first (no opt-in here).
      computerGuard: { by: "self" },
    });

    const io = req.app.get("io") as SocketServer | undefined;
    // Tasks a legacy assistant archived with the member had claimed (until P5).
    // Not awaited (one read per released task; never throws): the response does not wait on it.
    void broadcastTasksUpdated(io, releasedTaskIds);
    // Not awaited (notices; never throws): the response does not wait on them.
    announceComputersRevokedWithMembershipAfterResponse(io, req.app.get("agentOrchestrator") as AgentOrchestrator | undefined, detachedComputers, req.userId!, "left");
    emitGuestChannelRelationChanged(io, guestChannelId);
    if (io) {
      io.to(`server:${req.params.id}`).emit("server:member:left", {
        serverId: req.params.id,
        userId: req.userId,
      });
    }
    // The server leaves the person's badge (a full snapshot without it).
    requestBadgeSnapshot(req.userId, "membership", io);

    res.json({ ok: true });
  } catch (err) {
    if (err instanceof serverService.MemberHasComputerError) {
      refuseMemberHasComputer(res, req.params.id, err);
      return;
    }
    res.status(500).json({ error: "Failed to leave server" });
  }
});

// Get the Server profile selected by the caller's disclosure permission.
serverRouter.get("/:id", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const server = await serverService.getServer(req.params.id);
    if (!server) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    res.json(
      actorRoleHasServerCapability(callerRole, "viewServerProfile")
        ? server
        : projectServerPublicProfile(server),
    );
  } catch {
    res.status(500).json({ error: "Failed to get server" });
  }
});

// Read-only Server settings grouped by product surface. Personal notification,
// translation and onboarding-preference routes remain separate self-state APIs.
serverRouter.get("/:id/settings", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!actorRoleHasServerCapability(callerRole, "viewServerSettings")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only a server owner or admin can see this server's settings." });
      return;
    }
    const payload = await getServerSettings(req.params.id, req.userId!);
    if (!payload) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    res.json(payload);
  } catch {
    res.status(500).json({ error: "Failed to get server settings" });
  }
});

// Server-wide audit trail (newest first; server-profile, membership, agent
// credential and computer events) for settings viewers. `?limit` defaults to
// 100 (max 200); `?cursor=` is the previous page's opaque `nextCursor`, valid
// only with the same filters. Filters: `category` (repeated or comma-separated
// server categories), `actorType` (+ `actorId` for human/agent), `since`
// (inclusive) and `until` (exclusive) ISO timestamps. The response's `people`
// names every human and agent the page refers to, keyed `${type}:${id}`.
serverRouter.get("/:id/audit-events", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!actorRoleHasServerCapability(callerRole, "viewServerSettings")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only a server owner or admin can see this server's audit log." });
      return;
    }
    let limit = SERVER_AUDIT_EVENTS_DEFAULT_LIMIT;
    if (req.query.limit !== undefined) {
      const parsed = Number(req.query.limit);
      if (typeof req.query.limit !== "string" || !Number.isInteger(parsed) || parsed < 1) {
        refuse(res, 400, { code: "audit_events_limit_invalid", error: "Raft couldn't read how many audit events to show." });
        return;
      }
      limit = Math.min(parsed, SERVER_AUDIT_EVENTS_MAX_LIMIT);
    }
    let cursor: ReturnType<typeof decodeServerAuditCursor> = null;
    if (req.query.cursor !== undefined) {
      cursor = typeof req.query.cursor === "string" ? decodeServerAuditCursor(req.query.cursor) : null;
      if (!cursor) {
        refuse(res, 400, { code: "audit_events_cursor_invalid", error: "Raft couldn't read where this page of the audit log starts. Start again from the first page." });
        return;
      }
    }
    const parsedFilters = parseServerAuditEventFilters(req.query as Record<string, unknown>);
    if (!parsedFilters.ok) {
      refuse(res, 400, serviceMessageRefusal("audit_events_filter_invalid", parsedFilters.error, "The audit event filters are not valid"));
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json(await listServerAuditEvents(req.params.id, { limit, cursor, filters: parsedFilters.filters }));
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to load server audit events",
      logPrefix: "[Servers] audit events error:",
      err,
    });
  }
});

// Backward-compatible projection for clients that still read the old endpoint.
serverRouter.get("/:id/onboarding-settings", async (req, res) => {
  try {
    const payload = await getServerSettings(req.params.id, req.userId!);
    if (!payload) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    res.json(payload.settings.onboardSettings);
  } catch {
    res.status(500).json({ error: "Failed to get onboarding settings" });
  }
});

serverRouter.get("/:id/setup-projection", async (req, res) => {
  const actor = { type: "user" as const, id: req.userId! };
  const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;
  // Backstop: a new server that committed without its hosted Cindy gets one when its
  // owner loads setup. Idempotent; a no-op unless antiproton_cindy is on and none exists.
  // Only while setup is unfinished: a finished server without an official Cindy (a
  // greeter-only server, say) never gets one created behind its owner's back.
  const ownerServer = await serverService.getServer(req.params.id);
  if (
    ownerServer
    && ownerServer.ownerId === req.userId
    && !ownerServer.officialOnboardingAgentId
    && !(await hasServerCompletedSetupForProjection(getDb(), ownerServer.id))
  ) {
    await ensureHostedCindy({ serverId: ownerServer.id, ownerUserId: ownerServer.ownerId, site: "setup_backstop" });
  }
  const projection = await routeServerSetupStateService(orchestrator).resolveServerSetup({
    serverId: req.params.id,
    actor,
  });
  // Staging only: show the setup footer's "Use cloud agent" link (POST /:id/hosted-cindy).
  const hostedCindyTestEntry = await isHostedCindyTestEntryAvailable({ serverId: req.params.id, userId: req.userId! });
  res.json({ ...projection, hostedCindyTestEntry });
});

// Staging-only test entry (tygg, #raft-antiproton:f5f3e410): the owner creates a hosted
// Cindy for a server that has no onboarding agent yet, without `antiproton_cindy`. The
// per-server budget and the daily cap still apply. On every other deployment it falls
// through (next()), answered exactly as a path no route takes.
serverRouter.post("/:id/hosted-cindy", async (req, res, next) => {
  try {
    const notFound = () => refuse(res, 404, { code: "hosted_cindy_test_entry_unavailable", error: "Not found" });
    if (!isHostedCindyTestEntryDeployment()) {
      // Off staging the route isn't there: fall through, answered as a path no route takes.
      next();
      return;
    }
    const server = await serverService.getServer(req.params.id);
    if (!server || server.ownerId !== req.userId) {
      notFound();
      return;
    }
    const agentExists = (onboardingAgentId: string | null | undefined) =>
      // refusal-ok: top-level onboardingAgentId names the agent that is already there (agentRuntimeProviders.api.test.ts pins the body); refuse() writes no top-level fields
      res.status(409).json({ error: "This server already has its onboarding agent.", code: "onboarding_agent_exists", onboardingAgentId: onboardingAgentId ?? null });
    if (server.officialOnboardingAgentId) {
      agentExists(server.officialOnboardingAgentId);
      return;
    }
    if (!await isHostedCindyTestEntryAvailable({ serverId: server.id, userId: req.userId! })) {
      notFound();
      return;
    }
    const result = await ensureHostedCindy({ serverId: server.id, ownerUserId: server.ownerId, site: "test_entry" });
    switch (result?.outcome) {
      case "created":
        res.status(201).json({ agentId: result.agentId });
        return;
      case "exists":
        agentExists((await serverService.getServer(server.id))?.officialOnboardingAgentId);
        return;
      case "cap_reached":
        refuse(res, 429, { code: "hosted_cindy_cap_reached", error: "Today's cloud Cindy limit is reached. Try again tomorrow." });
        return;
      case "name_taken":
        refuse(res, 409, { code: "hosted_cindy_name_taken", error: "An agent named Cindy already exists on this server." });
        return;
      case "disabled":
      case "unavailable":
        res.status(503).json({ error: "The cloud runtime is unavailable right now.", code: "hosted_runtime_unavailable" });
        return;
      default:
        res.status(500).json({ error: "Failed to create the cloud Cindy." });
    }
  } catch (err) {
    console.error("[servers] hosted-cindy test entry error:", err);
    res.status(500).json({ error: "Failed to create the cloud Cindy." });
  }
});

serverRouter.post("/:id/setup-transition", async (req, res) => {
  const action = req.body?.action;
  if (typeof action !== "string" || !SERVER_SETUP_ACTIONS.has(action as ServerSetupAction)) {
    refuse(res, 400, { code: "INVALID_SETUP_ACTION", error: "Raft doesn't know this setup step. Reload the page and try again." });
    return;
  }

  const actor = { type: "user" as const, id: req.userId! };
  const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;
  const service = routeServerSetupStateService(orchestrator);
  try {
    await service.transitionServerSetupState({
      serverId: req.params.id,
      userId: req.userId!,
      actor,
      action: action as ServerSetupAction,
    });
    res.json(await service.resolveServerSetup({ serverId: req.params.id, actor }));
  } catch (error) {
    if (error instanceof ServerSetupStateError) {
      // The service's code and sentence; 424 (LIVE_FACTS_UNAVAILABLE) is not a refusal status and keeps `{ error, code }`.
      refuseServiceError(res, { status: serverSetupErrorStatus(error), code: error.code, message: error.message });
      return;
    }
    res.status(500).json({ error: "SERVER_SETUP_TRANSITION_FAILED" });
  }
});

// "Start over": roll an unfinished server back to empty.
//
// The only exit from a setup that cannot be finished — an offline computer that is never
// coming back, a runtime stuck on "checking", a laptop that was sold. It is safe precisely
// because the server has never had an agent: there is nothing here to lose. The service
// re-checks that for itself before it destroys anything; the projection may offer the
// button, but it does not get to authorise the demolition.
serverRouter.post("/:id/setup-reset", async (req, res) => {
  const actor = { type: "user" as const, id: req.userId! };
  const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;
  const service = routeServerSetupStateService(orchestrator);
  try {
    const result = await resetServerSetup({ serverId: req.params.id, actor });
    // A revoked key is refused at the next handshake; close the open sockets now.
    for (const machineId of result.revokedMachineIds) {
      await dropMachineConnectionEverywhere(machineId, "credential_revoked");
    }
    res.json({
      ...(await service.resolveServerSetup({ serverId: req.params.id, actor })),
      // What we actually did, so the UI can tell the user their old machines will need
      // connecting again. Revoking a computer does not uninstall it — that daemon is still
      // sitting on their laptop with a key that will never work again.
      revokedComputers: result.revokedComputers,
    });
  } catch (error) {
    if (error instanceof ServerSetupStateError) {
      // The service's code and sentence; 424 (LIVE_FACTS_UNAVAILABLE) is not a refusal status and keeps `{ error, code }`.
      refuseServiceError(res, { status: serverSetupErrorStatus(error), code: error.code, message: error.message });
      return;
    }
    res.status(500).json({ error: "SERVER_SETUP_RESET_FAILED" });
  }
});

// "Let's Go": the owner takes the handoff.
//
// This is a COMMAND, not a side effect of something else. It used to ride on
// `PATCH /api/auth/me {signupSurveyServerId}`, which fired the briefing and let the
// briefing's delivery timestamp stand in for "the user pressed the button". Those are two
// different facts, and they came apart in both directions (a dropped briefing left an owner
// who HAD pressed it stuck on "Starting…"; an old server that never had a briefing read as
// still owing a handoff). So: stamp the acknowledgment first, synchronously, and only then
// fire the briefing best-effort. Idempotent — pressing twice changes nothing.
serverRouter.post("/:id/setup-handoff", async (req, res) => {
  try {
    const server = await serverService.getServer(req.params.id);
    if (!server) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    // The handoff belongs to the owner. An admin can help set a server up; they cannot
    // accept someone else's handoff.
    if (server.ownerId !== req.userId!) {
      refuse(res, 403, { code: "INSUFFICIENT_PERMISSION", error: "Only the server's owner can finish its setup." });
      return;
    }

    await serverService.markSetupHandoffAcknowledged(
      req.params.id,
      req.userId!,
      req.sessionFamilyId,
    );

    // Best-effort, and deliberately after the stamp: whether Cindy can be reached right now
    // has nothing to do with whether this person finished onboarding. If she is still
    // booting, the briefing is retried on her next activation (onboardingService owns that).
    const io = req.app.get("io") as SocketServer | undefined;
    const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    if (io && orchestrator && server.officialOnboardingAgentId) {
      void onboardingService
        .triggerOwnerOnboardingOnAgentActivation(io, orchestrator, req.params.id, server.officialOnboardingAgentId)
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[Onboarding] Failed to brief onboarding agent on handoff: ${msg}`);
        });
    }

    const actor = { type: "user" as const, id: req.userId! };
    const service = routeServerSetupStateService(req.app.get("agentOrchestrator") as AgentOrchestrator);
    res.json(await service.resolveServerSetup({ serverId: req.params.id, actor }));
  } catch {
    res.status(500).json({ error: "SERVER_SETUP_HANDOFF_FAILED" });
  }
});

// The owner answered the Pro step ("Upgrade" or "Not now"); either way it is not shown again.
// Owner-only, like the handoff it sits in front of. Idempotent.
serverRouter.post("/:id/setup-upgrade-prompt", async (req, res) => {
  try {
    const server = await serverService.getServer(req.params.id);
    if (!server) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    if (server.ownerId !== req.userId!) {
      refuse(res, 403, { code: "INSUFFICIENT_PERMISSION", error: "Only the server's owner can answer this setup step." });
      return;
    }

    await serverService.markSetupUpgradePromptSeen(req.params.id, req.userId!);

    const actor = { type: "user" as const, id: req.userId! };
    const service = routeServerSetupStateService(req.app.get("agentOrchestrator") as AgentOrchestrator);
    res.json(await service.resolveServerSetup({ serverId: req.params.id, actor }));
  } catch {
    res.status(500).json({ error: "SERVER_SETUP_UPGRADE_PROMPT_FAILED" });
  }
});

// Update onboarding settings:
// - owner/admin can set onboardingAgentId
// - any member can update their own setupModalReminderOptOut
serverRouter.patch("/:id/onboarding-settings", async (req, res) => {
  try {
    const member = await serverService.isMember(req.params.id, req.userId!);
    if (!member) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    const rawOnboardingAgentId = req.body?.onboardingAgentId;
    const rawAgentAllChannelGreetingEnabled = req.body?.agentAllChannelGreetingEnabled;
    // Accept both names during rollout; canonical key is setupModalReminderOptOut.
    const rawSetupModalReminderOptOut = req.body?.setupModalReminderOptOut ?? req.body?.onboardingReminderOptOut;
    const rawDismissedAddComputerStep = req.body?.dismissedAddComputerStep;
    const rawDismissedCreateAgentStep = req.body?.dismissedCreateAgentStep;
    const rawDismissedInviteStep = req.body?.dismissedInviteStep;
    const rawDismissedCommunityStep = req.body?.dismissedCommunityStep;
    const rawDismissedNotificationStep = req.body?.dismissedNotificationStep;
    const rawOnboardingWizardCurrentStep = req.body?.onboardingWizardCurrentStep;

    const updatesAgent =
      rawOnboardingAgentId === null || typeof rawOnboardingAgentId === "string";
    const updatesGreeting = typeof rawAgentAllChannelGreetingEnabled === "boolean";
    const updatesReminder = typeof rawSetupModalReminderOptOut === "boolean";
    const updatesAddComputerStep = typeof rawDismissedAddComputerStep === "boolean";
    const updatesCreateAgentStep = typeof rawDismissedCreateAgentStep === "boolean";
    const updatesInviteStep = typeof rawDismissedInviteStep === "boolean";
    const updatesCommunityStep = typeof rawDismissedCommunityStep === "boolean";
    const updatesNotificationStep = typeof rawDismissedNotificationStep === "boolean";
    const updatesWizardCurrentStep =
      rawOnboardingWizardCurrentStep === null ||
      (
        typeof rawOnboardingWizardCurrentStep === "string" &&
        ONBOARDING_WIZARD_STEPS.has(rawOnboardingWizardCurrentStep)
      );

    if (rawOnboardingAgentId !== undefined && !updatesAgent) {
      refuse(res, 400, { code: "onboarding_settings_invalid", error: "Raft couldn't read this onboarding setting. Reload the page and try again." });
      return;
    }
    if (rawSetupModalReminderOptOut !== undefined && !updatesReminder) {
      refuse(res, 400, { code: "onboarding_settings_invalid", error: "Raft couldn't read this onboarding setting. Reload the page and try again." });
      return;
    }
    if (rawAgentAllChannelGreetingEnabled !== undefined && !updatesGreeting) {
      refuse(res, 400, { code: "onboarding_settings_invalid", error: "Raft couldn't read this onboarding setting. Reload the page and try again." });
      return;
    }
    if (rawDismissedAddComputerStep !== undefined && !updatesAddComputerStep) {
      refuse(res, 400, { code: "onboarding_settings_invalid", error: "Raft couldn't read this onboarding setting. Reload the page and try again." });
      return;
    }
    if (rawDismissedCreateAgentStep !== undefined && !updatesCreateAgentStep) {
      refuse(res, 400, { code: "onboarding_settings_invalid", error: "Raft couldn't read this onboarding setting. Reload the page and try again." });
      return;
    }
    if (rawDismissedInviteStep !== undefined && !updatesInviteStep) {
      refuse(res, 400, { code: "onboarding_settings_invalid", error: "Raft couldn't read this onboarding setting. Reload the page and try again." });
      return;
    }
    if (rawDismissedCommunityStep !== undefined && !updatesCommunityStep) {
      refuse(res, 400, { code: "onboarding_settings_invalid", error: "Raft couldn't read this onboarding setting. Reload the page and try again." });
      return;
    }
    if (rawDismissedNotificationStep !== undefined && !updatesNotificationStep) {
      refuse(res, 400, { code: "onboarding_settings_invalid", error: "Raft couldn't read this onboarding setting. Reload the page and try again." });
      return;
    }
    if (rawOnboardingWizardCurrentStep !== undefined && !updatesWizardCurrentStep) {
      refuse(res, 400, { code: "onboarding_settings_invalid", error: "Raft couldn't read this onboarding setting. Reload the page and try again." });
      return;
    }
    if (
      rawOnboardingAgentId === undefined
      && rawSetupModalReminderOptOut === undefined
      && rawAgentAllChannelGreetingEnabled === undefined
      && rawDismissedAddComputerStep === undefined
      && rawDismissedCreateAgentStep === undefined
      && rawDismissedInviteStep === undefined
      && rawDismissedCommunityStep === undefined
      && rawDismissedNotificationStep === undefined
      && rawOnboardingWizardCurrentStep === undefined
    ) {
      refuse(res, 400, { code: "onboarding_settings_empty", error: "At least one field is required" });
      return;
    }

    if (rawOnboardingAgentId !== undefined || rawAgentAllChannelGreetingEnabled !== undefined) {
      const canManageServer = await serverService.userCanEditServerSettings(req.params.id, req.userId!);
      if (!canManageServer) {
        refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can update onboarding settings" });
        return;
      }

      if (rawOnboardingAgentId) {
        const agent = await agentService.getAgent(rawOnboardingAgentId);
        if (!agent || agent.serverId !== req.params.id) {
          refuse(res, 400, { code: "onboarding_agent_not_found", error: "Onboarding agent not found in this server" });
          return;
        }
      }

      await serverService.updateServerOnboardingSettings(req.params.id, {
        ...(rawOnboardingAgentId !== undefined ? { onboardingAgentId: rawOnboardingAgentId ?? null } : {}),
        ...(rawAgentAllChannelGreetingEnabled !== undefined ? { agentAllChannelGreetingEnabled: rawAgentAllChannelGreetingEnabled } : {}),
      });
    }

    if (
      updatesReminder
      || updatesAddComputerStep
      || updatesCreateAgentStep
      || updatesInviteStep
      || updatesCommunityStep
      || updatesNotificationStep
      || updatesWizardCurrentStep
    ) {
      const now = new Date();
      await serverService.updateMemberOnboardingPreferences(req.params.id, req.userId!, {
        ...(updatesReminder ? { setupModalReminderOptOut: rawSetupModalReminderOptOut } : {}),
        ...(updatesAddComputerStep ? { dismissedAddComputerStepAt: rawDismissedAddComputerStep ? now : null } : {}),
        ...(updatesCreateAgentStep ? { dismissedCreateAgentStepAt: rawDismissedCreateAgentStep ? now : null } : {}),
        ...(updatesInviteStep ? { dismissedInviteStepAt: rawDismissedInviteStep ? now : null } : {}),
        ...(updatesCommunityStep ? { dismissedCommunityStepAt: rawDismissedCommunityStep ? now : null } : {}),
        ...(updatesNotificationStep ? { dismissedNotificationStepAt: rawDismissedNotificationStep ? now : null } : {}),
        ...(updatesWizardCurrentStep ? { onboardingWizardCurrentStep: rawOnboardingWizardCurrentStep } : {}),
      });
    }

    const [settings, prefs] = await Promise.all([
      serverService.getServerOnboardingSettings(req.params.id),
      serverService.getMemberOnboardingPreferences(req.params.id, req.userId!),
    ]);
    if (!settings || !prefs) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    res.json({
      onboardingAgentId: settings.onboardingAgentId ?? null,
      agentAllChannelGreetingEnabled: settings.agentAllChannelGreetingEnabled,
      onboardingWizardEnabled: settings.onboardingWizardEnabled,
      setupModalReminderOptOut: prefs.setupModalReminderOptOut,
      // Backward-compatible alias for older clients.
      onboardingReminderOptOut: prefs.setupModalReminderOptOut,
      dismissedAddComputerStepAt: prefs.dismissedAddComputerStepAt,
      dismissedCreateAgentStepAt: prefs.dismissedCreateAgentStepAt,
      dismissedInviteStepAt: prefs.dismissedInviteStepAt,
      dismissedCommunityStepAt: prefs.dismissedCommunityStepAt,
      dismissedNotificationStepAt: prefs.dismissedNotificationStepAt,
      onboardingWizardCurrentStep: prefs.onboardingWizardCurrentStep,
      onboardingDmSentAt: prefs.onboardingDmSentAt,
      onboardingDmSentByAgentId: prefs.onboardingDmSentByAgentId,
    });
  } catch {
    res.status(500).json({ error: "Failed to update onboarding settings" });
  }
});

// RFC-067: the workspace-wide product analytics switch.
serverRouter.get("/:id/product-analytics-settings", async (req, res) => {
  try {
    const role = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    const enabled = role ? await serverService.getServerProductAnalyticsEnabled(req.params.id) : null;
    if (!role || enabled === null) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    res.json({
      productAnalyticsEnabled: enabled,
      canManageProductAnalytics: actorRoleHasServerCapability(role, "editServerSettings"),
    });
  } catch {
    res.status(500).json({ error: "Failed to get product analytics settings" });
  }
});

serverRouter.patch("/:id/product-analytics-settings", async (req, res) => {
  try {
    const role = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!role) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    if (!actorRoleHasServerCapability(role, "editServerSettings")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can update product analytics settings" });
      return;
    }
    const raw = req.body?.productAnalyticsEnabled;
    if (typeof raw !== "boolean") {
      refuse(res, 400, { code: "product_analytics_settings_invalid", error: "Raft couldn't read whether to turn product analytics on or off. Reload the page and try again." });
      return;
    }
    const enabled = await serverService.updateServerProductAnalyticsEnabled(req.params.id, raw);
    if (enabled === null) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    res.json({ productAnalyticsEnabled: enabled, canManageProductAnalytics: true });
  } catch {
    res.status(500).json({ error: "Failed to update product analytics settings" });
  }
});

// Data export (#triage:#512 design §4 "Owner 的开关", docs/development/data-export.md): the owner's
// switch "Allow members to export this server's context" (members' personal exports may include other
// people's messages here). Behind data_export_v0 for the caller and this server (404 while off, as
// /:id/data-exports); any member, guests included, reads it (on purpose: a boolean that also
// decides their own personal export), only an owner (exportServerData) changes it, on a web sign-in.
serverRouter.get("/:id/data-export-settings", async (req, res) => {
  try {
    const role = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    const enabled = role && await dataExportEnabledFor({ userId: req.userId!, serverId: req.params.id }) ? await getMemberContextExportEnabled(req.params.id) : null;
    if (!role || enabled === null) {
      refuse(res, 404, SERVER_NOT_FOUND);
      return;
    }
    res.json({ memberContextExportEnabled: enabled, canManage: actorRoleHasServerCapability(role, "exportServerData") } satisfies ServerDataExportSettings);
  } catch {
    res.status(500).json({ error: "Failed to get data export settings" });
  }
});

serverRouter.patch("/:id/data-export-settings", async (req, res) => {
  try {
    // A person's own web (`full`) sign-in only, as the export routes (routes/dataExports.ts): no agent key,
    // device login or assistant acting for its owner changes what members may copy out.
    if (!webSessionFamilyOf(req)) {
      refuse(res, 403, { code: "session_family_required", error: "Sign in on the web or in the Raft app to change data export settings." });
      return;
    }
    const role = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!role || !(await dataExportEnabledFor({ userId: req.userId!, serverId: req.params.id }))) {
      refuse(res, 404, SERVER_NOT_FOUND);
      return;
    }
    if (!actorRoleHasServerCapability(role, "exportServerData")) {
      refuse(res, 403, { code: "data_export_owner_only", error: "Only the server's owner can change data export settings." });
      return;
    }
    const raw = req.body?.memberContextExportEnabled;
    if (typeof raw !== "boolean") {
      refuse(res, 400, { code: "invalid_request", error: "Raft couldn't read whether members may export their context. Reload the page and try again." });
      return;
    }
    const enabled = await setMemberContextExportEnabled(req.params.id, raw);
    if (enabled === null) {
      refuse(res, 404, SERVER_NOT_FOUND);
      return;
    }
    res.json({ memberContextExportEnabled: enabled, canManage: true } satisfies ServerDataExportSettings);
  } catch {
    res.status(500).json({ error: "Failed to update data export settings" });
  }
});

// Get translation settings for the current server.
serverRouter.get("/:id/translation-settings", async (req, res) => {
  try {
    const role = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!role) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    const settings = await serverService.getServerTranslationSettings(req.params.id);
    if (!settings) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    res.json({
      translationEnabled: settings.translationEnabled,
      translationAvailable: isTranslationProviderConfigured(),
      canManageTranslation: actorRoleHasServerCapability(role, "editServerSettings"),
    });
  } catch {
    res.status(500).json({ error: "Failed to get translation settings" });
  }
});

// Update translation settings for the current server.
serverRouter.patch("/:id/translation-settings", async (req, res) => {
  try {
    const role = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!role) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    if (!actorRoleHasServerCapability(role, "editServerSettings")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can update translation settings" });
      return;
    }

    const rawTranslationEnabled = req.body?.translationEnabled;
    if (typeof rawTranslationEnabled !== "boolean") {
      refuse(res, 400, { code: "translation_settings_invalid", error: "Raft couldn't read whether to turn translation on or off. Reload the page and try again." });
      return;
    }

    const settings = await serverService.updateServerTranslationSettings(req.params.id, {
      translationEnabled: rawTranslationEnabled,
    });
    if (!settings) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    res.json({
      translationEnabled: settings.translationEnabled,
      translationAvailable: isTranslationProviderConfigured(),
      canManageTranslation: true,
    });
  } catch {
    res.status(500).json({ error: "Failed to update translation settings" });
  }
});

// Get notification settings for the current member in this server.
serverRouter.get("/:id/notification-settings", async (req, res) => {
  try {
    const member = await serverService.isMember(req.params.id, req.userId!);
    if (!member) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    const prefs = await serverService.getMemberNotificationPreferences(req.params.id, req.userId!);
    if (!prefs) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    res.json({
      ...serializeServerNotificationPrefs(prefs),
      prefsVersion: prefs.prefsVersion,
    });
  } catch {
    res.status(500).json({ error: "Failed to get notification settings" });
  }
});

// Update notification settings for the current member in this server.
serverRouter.patch("/:id/notification-settings", async (req, res) => {
  try {
    const member = await serverService.isMember(req.params.id, req.userId!);
    if (!member) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    const rawServerPushMode = req.body?.serverPushMode;
    const rawServerPushMuted = req.body?.serverPushMuted;
    const validMode = rawServerPushMode === "all" || rawServerPushMode === "mentions" || rawServerPushMode === "none";
    if (rawServerPushMode !== undefined && !validMode) {
      refuse(res, 400, { code: "notification_settings_invalid", error: "Choose which messages on this server notify you: all of them, mentions only, or none." });
      return;
    }
    if (rawServerPushMode === undefined && typeof rawServerPushMuted !== "boolean") {
      refuse(res, 400, { code: "notification_settings_empty", error: "This request changes no notification setting. Choose which messages notify you, or mute the server." });
      return;
    }

    const prefs = await serverService.updateMemberNotificationPreferences(req.params.id, req.userId!, {
      ...(validMode
        ? { serverPushMode: rawServerPushMode as serverService.ServerPushMode }
        : { serverPushMuted: rawServerPushMuted as boolean }),
    });
    if (!prefs) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    emitServerNotificationPrefsUpdated(req, prefs);
    res.json({
      ...serializeServerNotificationPrefs(prefs),
      prefsVersion: prefs.prefsVersion,
    });
  } catch {
    res.status(500).json({ error: "Failed to update notification settings" });
  }
});

// The current member's own look in this server: theme and decorations
// (design/foundations/themes.md). Only the member reads or writes it.
serverRouter.get("/:id/appearance-settings", async (req, res) => {
  try {
    const appearance = await serverService.getMemberAppearance(req.params.id, req.userId!);
    if (!appearance) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    res.json(appearance);
  } catch {
    res.status(500).json({ error: "Failed to get appearance settings" });
  }
});

serverRouter.patch("/:id/appearance-settings", async (req, res) => {
  try {
    const parsed = parseMemberAppearanceInput(req.body?.theme, req.body?.themeDecor);
    if (!parsed.ok) {
      refuse(res, 400, parsed.refusal);
      return;
    }
    if (Object.keys(parsed.input).length === 0) {
      refuse(res, 400, { code: "appearance_settings_empty", error: "This request changes no appearance setting. Choose a theme, or turn the frame's pixel art on or off." });
      return;
    }
    const appearance = await serverService.updateMemberAppearance(req.params.id, req.userId!, parsed.input);
    if (!appearance) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    emitMemberAppearanceUpdated(req.app.get("io") as SocketServer | undefined, req.userId!, req.params.id, appearance);
    res.json(appearance);
  } catch {
    res.status(500).json({ error: "Failed to update appearance settings" });
  }
});

// Create a short-lived server-scoped scope attestation
serverRouter.post("/:id/scope-attestation", async (req, res) => {
  try {
    const { scope } = parseCreateScopeAttestationRequest(req.body);
    const allowed = await canCreateScopeAttestation(req.params.id, req.userId!, scope);

    if (allowed == null) {
      refuse(res, 400, { code: "scope_attestation_scope_unsupported", error: sentenceQuoting([scope], `Unsupported scope: ${scope}`, "Unsupported scope") });
      return;
    }

    if (!allowed) {
      refuse(res, 403, { code: "insufficient_role", error: "You are not authorized for the requested scope" });
      return;
    }

    const [user, server, traceUserId] = await Promise.all([
      userService.getUser(req.userId!),
      serverService.getServer(req.params.id),
      userService.getTraceUserId(req.userId!),
    ]);

    if (!server) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + SCOPE_ATTESTATION_TTL_MS);
    const attestation = createScopeAttestation({
      v: 1,
      typ: "scope-attestation",
      scope,
      sub: req.userId!,
      actorType: "user",
      traceUserId,
      email: user?.email || null,
      serverId: server.id,
      serverSlug: server.slug,
      aud: scopeAttestationAudience(scope),
      resource: scopeAttestationResource(scope, server.id),
      nonce: randomUUID(),
      exp: Math.floor(expiresAt.getTime() / 1000),
    });

    res.json({
      attestation,
      scope,
      audience: scopeAttestationAudience(scope),
      resource: scopeAttestationResource(scope, server.id),
      expiresAt: expiresAt.toISOString(),
      serverTime: now.toISOString(),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to create scope attestation";
    if (message.includes("not configured")) {
      res.status(503).json({ error: message });
      return;
    }
    if (message === "Request body must be a JSON object" || message === "scope is required" || message.startsWith("Unsupported scope:")) {
      refuse(res, 400, serviceMessageRefusal("scope_attestation_request_invalid", message, "The scope attestation request is not valid"));
      return;
    }
    res.status(500).json({ error: "Failed to create scope attestation" });
  }
});

// Get server resource usage (agent + machine counts)
serverRouter.get("/:id/usage", async (req, res) => {
  try {
    const member = await serverService.isMember(req.params.id, req.userId!);
    if (!member) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const [agents, machines, channels] = await Promise.all([
      countAgents(req.params.id),
      countMachines(req.params.id),
      countChannels(req.params.id),
    ]);
    res.json({ agents, machines, channels });
  } catch {
    res.status(500).json({ error: "Failed to get usage" });
  }
});

// Get server members
serverRouter.get("/:id/members", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (callerRole === "guest") {
      refuse(res, 403, SERVER_MANAGEMENT_GUEST_REFUSAL);
      return;
    }
    const member = await serverService.isMember(req.params.id, req.userId!);
    if (!member) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    // Guests are listed to owners/admins only; each carries its bound channel
    // where the viewer may see that channel (Members page "Guests" group).
    const members = await serverService.listServerMemberDirectory(req.params.id, req.userId!);
    res.json(await channelService.withVisibleGuestChannels(req.params.id, req.userId!, members));
  } catch {
    res.status(500).json({ error: "Failed to get members" });
  }
});

/**
 * The GET /api/servers/:id/sidebar-order body for a member (the caller
 * checked membership); null when they have no member row. Also
 * GET /api/sync/changes' `sidebar_order` row. Carries the person's places
 * here (`desktopPlaces`, `places`, `placesVersion`, and the phone-and-tablet
 * list's `mobilePlaces`, `mobilePlacesVersion`; railPlacesService.ts).
 */
export async function loadSidebarOrderResponse(serverId: string, userId: string) {
  // The stored order and the ids it may reference are independent reads;
  // they run side by side.
  const [sidebarOrder, allowedIds, places] = await Promise.all([tracePhase(
    () => serverService.getSanitizedMemberSidebarOrder(serverId, userId, {
      traceQuery: createTraceDbQueryTracer("sidebar_order.loaded"),
    }),
    (_durationMs, order) => ({
      name: "sidebar_order.loaded",
      attrs: {
        sidebar_order_present: Boolean(order),
        channel_order_count: order?.channelOrder.length ?? 0,
        agent_order_count: order?.agentOrder.length ?? 0,
        dm_order_count: order?.dmOrder.length ?? 0,
        channel_sort_mode: order?.channelSortMode ?? "manual",
        joint_channel_sort_mode: order?.jointChannelSortMode ?? "manual",
        dm_sort_mode: order?.dmSortMode ?? "manual",
        pinned_channel_count: order?.pinnedChannelIds.length ?? 0,
        pinned_agent_count: order?.pinnedAgentIds.length ?? 0,
        pinned_order_count: order?.pinnedOrder.length ?? 0,
        hidden_dm_count: order?.hiddenDmIds.length ?? 0,
        channel_panel_tab_order_count: order?.channelPanelTabOrder.length ?? 0,
        agent_panel_tab_order_count: order?.agentPanelTabOrder.length ?? 0,
        channel_side_layout_present: Boolean(order?.channelSideLayout),
      },
    }),
  ), getAllowedSidebarIds(serverId, userId, {
    traceQuery: createTraceDbQueryTracer("sidebar_order.pinned_context_loaded"),
  }), loadMemberRailPlaces(serverId, userId)]);
  if (!sidebarOrder || !places) return null;
  return { ...hydrateSidebarPinnedResponse(sidebarOrder, allowedIds), ...places };
}

// Get current member's persisted sidebar order
serverRouter.get("/:id/sidebar-order", async (req, res) => {
  try {
    addTraceEvent("sidebar_order.load.started");
    const member = await tracePhase(
      () => serverService.isMember(req.params.id, req.userId!, {
        traceQuery: createTraceDbQueryTracer("server.membership.checked"),
      }),
      (_durationMs, isMember) => ({
        name: "server.membership.checked",
        attrs: { is_member: isMember },
      }),
    );
    if (!member) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const responseOrder = await loadSidebarOrderResponse(req.params.id, req.userId!);
    if (!responseOrder) {
      refuse(res, 404, MEMBER_NOT_FOUND_REFUSAL);
      return;
    }
    addTraceEvent("response.ready", {
      channel_order_count: responseOrder.channelOrder.length,
      agent_order_count: responseOrder.agentOrder.length,
      dm_order_count: responseOrder.dmOrder.length,
      channel_sort_mode: responseOrder.channelSortMode,
      joint_channel_sort_mode: responseOrder.jointChannelSortMode,
      dm_sort_mode: responseOrder.dmSortMode,
      pinned_count: responseOrder.pinned.length,
      pinned_channel_count: responseOrder.pinnedChannelIds.length,
      pinned_agent_count: responseOrder.pinnedAgentIds.length,
      pinned_order_count: responseOrder.pinnedOrder.length,
      hidden_dm_count: responseOrder.hiddenDmIds.length,
      channel_panel_tab_order_count: responseOrder.channelPanelTabOrder.length,
      agent_panel_tab_order_count: responseOrder.agentPanelTabOrder.length,
      channel_side_layout_present: responseOrder.channelSideLayout !== null,
    });
    res.json(responseOrder);
  } catch {
    res.status(500).json({ error: "Failed to get sidebar order" });
  }
});

// Persist current member's sidebar order
serverRouter.patch("/:id/sidebar-order", async (req, res) => {
  try {
    const member = await serverService.isMember(req.params.id, req.userId!);
    if (!member) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    const rawChannelOrder = req.body?.channelOrder;
    const rawAgentOrder = req.body?.agentOrder;
    const rawDmOrder = req.body?.dmOrder;
    const rawChannelSortMode = req.body?.channelSortMode;
    const rawJointChannelSortMode = req.body?.jointChannelSortMode;
    const rawDmSortMode = req.body?.dmSortMode;
    const rawPinnedSortMode = req.body?.pinnedSortMode;
    const rawPinnedChannelIds = req.body?.pinnedChannelIds;
    const rawPinnedAgentIds = req.body?.pinnedAgentIds;
    const rawPinnedOrder = req.body?.pinnedOrder;
    const rawPinned = req.body?.pinned;
    const rawHiddenDmIds = req.body?.hiddenDmIds;
    const rawChannelPanelTabOrder = req.body?.channelPanelTabOrder;
    const rawAgentPanelTabOrder = req.body?.agentPanelTabOrder;
    const rawCustomSections = req.body?.customSections;
    const rawSectionOrder = req.body?.sectionOrder;
    const rawSectionPlacements = req.body?.sectionPlacements;
    const rawSectionsVersion = req.body?.sectionsVersion;
    const rawChannelSideLayout = req.body?.channelSideLayout;
    const rawPlaces = req.body?.places;
    const rawPlacesVersion = req.body?.placesVersion;
    const rawMobilePlaces = req.body?.mobilePlaces;
    const rawMobilePlacesVersion = req.body?.mobilePlacesVersion;
    const rawMobileBarCount = req.body?.mobileBarCount;
    const normalizedChannelOrder = rawChannelOrder === undefined ? undefined : normalizeOrderIds(rawChannelOrder);
    const normalizedAgentOrder = rawAgentOrder === undefined ? undefined : normalizeOrderIds(rawAgentOrder);
    const normalizedDmOrder = rawDmOrder === undefined ? undefined : normalizeOrderIds(rawDmOrder);
    const normalizedChannelSortMode = rawChannelSortMode === undefined ? undefined : normalizeSidebarSortMode(rawChannelSortMode);
    const normalizedJointChannelSortMode = rawJointChannelSortMode === undefined ? undefined : normalizeSidebarSortMode(rawJointChannelSortMode);
    const normalizedDmSortMode = rawDmSortMode === undefined ? undefined : normalizeSidebarSortMode(rawDmSortMode);
    const normalizedPinnedSortMode = rawPinnedSortMode === undefined ? undefined : normalizeSidebarSortMode(rawPinnedSortMode);
    const normalizedPinnedChannelIds = rawPinnedChannelIds === undefined ? undefined : normalizeOrderIds(rawPinnedChannelIds);
    const normalizedPinnedAgentIds = rawPinnedAgentIds === undefined ? undefined : normalizeOrderIds(rawPinnedAgentIds);
    const normalizedPinnedOrder = rawPinnedOrder === undefined ? undefined : normalizeOrderIds(rawPinnedOrder);
    const normalizedPinned = rawPinned === undefined ? undefined : normalizePinnedRefs(rawPinned);
    const normalizedHiddenDmIds = rawHiddenDmIds === undefined ? undefined : normalizeOrderIds(rawHiddenDmIds);
    const normalizedChannelPanelTabOrder = rawChannelPanelTabOrder === undefined ? undefined : normalizeOrderIds(rawChannelPanelTabOrder);
    const normalizedAgentPanelTabOrder = rawAgentPanelTabOrder === undefined ? undefined : normalizeOrderIds(rawAgentPanelTabOrder);
    const normalizedCustomSections = rawCustomSections === undefined ? undefined : normalizeCustomSections(rawCustomSections);
    const normalizedSectionOrder = rawSectionOrder === undefined ? undefined : normalizeOrderIds(rawSectionOrder);
    const normalizedSectionPlacements = rawSectionPlacements === undefined ? undefined : normalizeSectionPlacements(rawSectionPlacements);
    // null clears it (back to the browser's own); anything else must be a whole, valid layout.
    const normalizedChannelSideLayout = rawChannelSideLayout === undefined || rawChannelSideLayout === null ? rawChannelSideLayout : parseChannelSideLayout(rawChannelSideLayout);

    if (
      (rawChannelOrder !== undefined && !normalizedChannelOrder) ||
      (rawAgentOrder !== undefined && !normalizedAgentOrder) ||
      (rawDmOrder !== undefined && !normalizedDmOrder) ||
      (rawChannelSortMode !== undefined && !normalizedChannelSortMode) ||
      (rawJointChannelSortMode !== undefined && !normalizedJointChannelSortMode) ||
      (rawDmSortMode !== undefined && !normalizedDmSortMode) ||
      (rawPinnedSortMode !== undefined && !normalizedPinnedSortMode) ||
      (rawPinnedChannelIds !== undefined && !normalizedPinnedChannelIds) ||
      (rawPinnedAgentIds !== undefined && !normalizedPinnedAgentIds) ||
      (rawPinnedOrder !== undefined && !normalizedPinnedOrder) ||
      (rawPinned !== undefined && !normalizedPinned) ||
      (rawHiddenDmIds !== undefined && !normalizedHiddenDmIds) ||
      (rawChannelPanelTabOrder !== undefined && !normalizedChannelPanelTabOrder) ||
      (rawAgentPanelTabOrder !== undefined && !normalizedAgentPanelTabOrder)
      || (rawCustomSections !== undefined && !normalizedCustomSections)
      || (rawSectionOrder !== undefined && !normalizedSectionOrder)
      || (rawSectionPlacements !== undefined && !normalizedSectionPlacements)
      || (rawSectionsVersion !== undefined && (!Number.isInteger(rawSectionsVersion) || rawSectionsVersion < 0))
      || (rawChannelSideLayout !== undefined && rawChannelSideLayout !== null && !normalizedChannelSideLayout)
    ) {
      refuse(res, 400, { code: "sidebar_order_invalid", error: "Raft couldn't read the new layout of your sidebar." });
      return;
    }

    // The person's places (railPlacesService.ts): the whole list and the version it was read at.
    const parsedPlaces = rawPlaces === undefined ? undefined : parseRailPlacesInput(rawPlaces);
    if (parsedPlaces && !parsedPlaces.ok) {
      const { code, error, key } = parsedPlaces.refusal;
      refuse(res, 400, { code, error: key === undefined ? error : sentenceQuoting([key], `${error}: "${key}"`, error) });
      return;
    }
    if (rawPlacesVersion !== undefined && (!Number.isInteger(rawPlacesVersion) || rawPlacesVersion < 0)) {
      refuse(res, 400, { code: "rail_places_invalid", error: "Raft couldn't read which version of your sidebar this change was made on." });
      return;
    }
    const placesKeys = parsedPlaces?.ok ? parsedPlaces.keys : undefined;
    // The phone-and-tablet list, on its own version (railPlacesService.ts).
    const parsedMobilePlaces = rawMobilePlaces === undefined ? undefined : parseMobileRailPlacesInput(rawMobilePlaces);
    if (parsedMobilePlaces && !parsedMobilePlaces.ok) {
      const { code, error, key } = parsedMobilePlaces.refusal;
      refuse(res, 400, { code, error: key === undefined ? error : sentenceQuoting([key], `${error}: "${key}"`, error) });
      return;
    }
    if (rawMobilePlacesVersion !== undefined && (!Number.isInteger(rawMobilePlacesVersion) || rawMobilePlacesVersion < 0)) {
      refuse(res, 400, { code: "rail_places_invalid", error: "Raft couldn't read which version of your phone and tablet places this change was made on." });
      return;
    }
    const mobilePlacesKeys = parsedMobilePlaces?.ok ? parsedMobilePlaces.keys : undefined;
    // How many of that list are in the phone's bottom bar: with it or alone, on the same version.
    const parsedMobileBarCount = rawMobileBarCount === undefined ? undefined : parseMobileBarCountInput(rawMobileBarCount);
    if (parsedMobileBarCount && !parsedMobileBarCount.ok) {
      refuse(res, 400, { code: parsedMobileBarCount.refusal.code, error: parsedMobileBarCount.refusal.error });
      return;
    }
    const mobileBarCount = parsedMobileBarCount?.ok ? parsedMobileBarCount.count : undefined;

    const hasLegacyPinnedFields = normalizedPinnedChannelIds !== undefined || normalizedPinnedAgentIds !== undefined || normalizedPinnedOrder !== undefined;
    if (normalizedPinned !== undefined && hasLegacyPinnedFields) {
      refuse(res, 400, { code: "sidebar_order_pinned_conflict", error: "This request saves pinned items in both the new and the old way, so nothing was saved. Reload the page and try again." });
      return;
    }

    if (normalizedChannelOrder === undefined && normalizedAgentOrder === undefined && normalizedDmOrder === undefined && normalizedChannelSortMode === undefined && normalizedJointChannelSortMode === undefined && normalizedDmSortMode === undefined && normalizedPinnedSortMode === undefined && normalizedPinnedChannelIds === undefined && normalizedPinnedAgentIds === undefined && normalizedPinnedOrder === undefined && normalizedPinned === undefined && normalizedHiddenDmIds === undefined && normalizedChannelPanelTabOrder === undefined && normalizedAgentPanelTabOrder === undefined && normalizedCustomSections === undefined && normalizedSectionOrder === undefined && normalizedSectionPlacements === undefined && normalizedChannelSideLayout === undefined && placesKeys === undefined && mobilePlacesKeys === undefined && mobileBarCount === undefined) {
      refuse(res, 400, { code: "sidebar_order_empty", error: "At least one field is required" });
      return;
    }

    const allowedIds = await getAllowedSidebarIds(req.params.id, req.userId!);
    const pinnableChannelIds = new Set([...allowedIds.channelIds, ...allowedIds.loungeIds, ...allowedIds.dmIds]);
    const pinnableIds = new Set([...pinnableChannelIds, ...allowedIds.agentIds]);
    const hasPinnedUpdateFields = normalizedPinnedSortMode !== undefined || normalizedPinned !== undefined || hasLegacyPinnedFields;
    const hasSectionUpdateFields = normalizedCustomSections !== undefined || normalizedSectionOrder !== undefined || normalizedSectionPlacements !== undefined;
    let currentPinnedOrder: serverService.SidebarOrderPreferences | null = null;
    if (hasPinnedUpdateFields || hasSectionUpdateFields) {
      currentPinnedOrder = await serverService.getMemberSidebarOrder(req.params.id, req.userId!);
      if (!currentPinnedOrder) {
        refuse(res, 404, MEMBER_NOT_FOUND_REFUSAL);
        return;
      }
    }
    if (hasSectionUpdateFields && rawSectionsVersion !== currentPinnedOrder!.sectionsVersion) {
      // refusal-ok: top-level sectionsVersion states the version the member's other client wrote; refuse() writes no top-level fields
      res.status(409).json({
        error: "Sidebar sections changed on another client",
        code: "SIDEBAR_SECTIONS_VERSION_CONFLICT",
        sectionsVersion: currentPinnedOrder!.sectionsVersion,
      });
      return;
    }
    let pinnedUpdate: Pick<serverService.SidebarOrderPreferences, "pinned" | "pinnedChannelIds" | "pinnedAgentIds" | "pinnedOrder"> | undefined;
    if (normalizedPinned !== undefined) {
      const pinned = canonicalizePinnedRefs(normalizedPinned ?? [], allowedIds);
      pinnedUpdate = { pinned, ...projectLegacyPinnedFields(pinned, allowedIds) };
    } else if (hasLegacyPinnedFields) {
      const currentOrder = currentPinnedOrder!;
      const legacyInput = {
        pinnedChannelIds: normalizedPinnedChannelIds ?? currentOrder.pinnedChannelIds,
        pinnedAgentIds: normalizedPinnedAgentIds ?? currentOrder.pinnedAgentIds,
        pinnedOrder: normalizedPinnedOrder ?? currentOrder.pinnedOrder,
      };
      const filteredLegacyInput = {
        pinnedChannelIds: filterOrderIds(legacyInput.pinnedChannelIds, pinnableChannelIds),
        pinnedAgentIds: filterOrderIds(legacyInput.pinnedAgentIds, allowedIds.agentIds),
        pinnedOrder: filterOrderIds(legacyInput.pinnedOrder, pinnableIds),
      };
      const nextExpressiblePinned = synthesizePinnedRefsFromLegacy(filteredLegacyInput, allowedIds);
      const preservedNewOnlyPinned = (currentOrder.pinned == null ? [] : canonicalizePinnedRefs(currentOrder.pinned, allowedIds))
        .filter((ref) => !isLegacyExpressiblePinnedRef(ref, allowedIds));
      const pinned = canonicalizePinnedRefs([...nextExpressiblePinned, ...preservedNewOnlyPinned], allowedIds);
      pinnedUpdate = { pinned, ...filteredLegacyInput };
    }
    // The Apps either list may hold (railPlaceApps), read once for both.
    let placeAppsRead: ReturnType<typeof railPlaceApps> | undefined;
    const placeApps = () => (placeAppsRead ??= railPlaceApps(req.params.id, req.userId!));
    let placesUpdate: { keys: RailPlaceKey[] | null; expectedVersion: number } | undefined;
    if (placesKeys !== undefined) {
      // Like sectionsVersion: a write that names no version can't be on the current one.
      if (rawPlacesVersion === undefined) {
        const currentPlaces = await loadMemberRailPlaces(req.params.id, req.userId!);
        if (!currentPlaces) {
          refuse(res, 404, MEMBER_NOT_FOUND_REFUSAL);
          return;
        }
        sendRailPlacesVersionConflict(res, currentPlaces);
        return;
      }
      const apps = await placeApps();
      const unavailable = placesKeys === null ? null : firstUnavailableRailApp(placesKeys, apps);
      if (unavailable) {
        const error = "places has an App you can't open from here: it isn't installed and enabled on this server with a homepage, or you are a guest";
        refuse(res, 400, { code: "rail_place_app_unavailable", error: sentenceQuoting([unavailable], `${error} ("${unavailable}")`, error) });
        return;
      }
      // Chat and Activity left out (an older client's save) and stored Apps
      // hidden only for now survive the save, merged against the list at the
      // version this request names (railPlacesService.ts).
      const keys = placesKeys === null ? null : await withKeptRailPlaces(req.params.id, req.userId!, placesKeys, apps, rawPlacesVersion);
      if (keys === "stale") {
        const latestPlaces = await loadMemberRailPlaces(req.params.id, req.userId!);
        if (!latestPlaces) {
          refuse(res, 404, MEMBER_NOT_FOUND_REFUSAL);
          return;
        }
        sendRailPlacesVersionConflict(res, latestPlaces);
        return;
      }
      placesUpdate = { keys, expectedVersion: rawPlacesVersion };
    }
    let mobilePlacesUpdate: MobileRailPlacesUpdate | undefined;
    if (mobilePlacesKeys !== undefined || mobileBarCount !== undefined) {
      if (rawMobilePlacesVersion === undefined) {
        const currentPlaces = await loadMemberRailPlaces(req.params.id, req.userId!);
        if (!currentPlaces) {
          refuse(res, 404, MEMBER_NOT_FOUND_REFUSAL);
          return;
        }
        sendMobilePlacesVersionConflict(res, currentPlaces);
        return;
      }
      if (mobilePlacesKeys) {
        const unavailable = firstUnavailableRailApp(mobilePlacesKeys, await placeApps());
        if (unavailable) {
          const error = "mobilePlaces has an App you can't open from here: it isn't installed and enabled on this server with a homepage, or you are a guest";
          refuse(res, 400, { code: "rail_place_app_unavailable", error: sentenceQuoting([unavailable], `${error} ("${unavailable}")`, error) });
          return;
        }
      }
      // One value holds the list and the bar count: what the request leaves
      // out is taken from what is stored at the version it names, and stored
      // Apps hidden only for now survive the save; a partial list stays partial.
      const stored = await mobileRailPlacesToStore(req.params.id, req.userId!, {
        ...(mobilePlacesKeys !== undefined ? { keys: mobilePlacesKeys } : {}),
        ...(mobileBarCount !== undefined ? { barCount: mobileBarCount } : {}),
      }, placeApps, rawMobilePlacesVersion);
      if (stored === "stale") {
        const latestPlaces = await loadMemberRailPlaces(req.params.id, req.userId!);
        if (!latestPlaces) {
          refuse(res, 404, MEMBER_NOT_FOUND_REFUSAL);
          return;
        }
        sendMobilePlacesVersionConflict(res, latestPlaces);
        return;
      }
      mobilePlacesUpdate = { stored, expectedVersion: rawMobilePlacesVersion };
    }
    const sectionUpdate = hasSectionUpdateFields
      ? canonicalizeSidebarSections(
          normalizedCustomSections ?? currentPinnedOrder!.customSections,
          normalizedSectionOrder ?? currentPinnedOrder!.sectionOrder,
          normalizedSectionPlacements ?? currentPinnedOrder!.sectionPlacements,
          allowedIds,
          currentPinnedOrder!.sectionPlacements,
        )
      : undefined;
    const sidebarOrder = await serverService.updateMemberSidebarOrder(req.params.id, req.userId!, {
      channelOrder: normalizedChannelOrder == null ? undefined : filterOrderIds(normalizedChannelOrder, allowedIds.channelIds),
      agentOrder: normalizedAgentOrder == null ? undefined : filterOrderIds(normalizedAgentOrder, allowedIds.agentIds),
      dmOrder: normalizedDmOrder == null ? undefined : filterOrderIds(normalizedDmOrder, allowedIds.dmIds),
      channelSortMode: normalizedChannelSortMode ?? undefined,
      jointChannelSortMode: normalizedJointChannelSortMode ?? undefined,
      dmSortMode: normalizedDmSortMode ?? undefined,
      pinnedSortMode: normalizedPinnedSortMode ?? undefined,
      pinned: pinnedUpdate?.pinned,
      pinnedChannelIds: pinnedUpdate?.pinnedChannelIds,
      pinnedAgentIds: pinnedUpdate?.pinnedAgentIds,
      pinnedOrder: pinnedUpdate?.pinnedOrder,
      hiddenDmIds: normalizedHiddenDmIds == null ? undefined : filterOrderIds(normalizedHiddenDmIds, new Set([...allowedIds.dmIds, ...allowedIds.loungeIds])),
      channelPanelTabOrder: normalizedChannelPanelTabOrder == null ? undefined : filterOrderIds(normalizedChannelPanelTabOrder, CHANNEL_PANEL_TAB_IDS),
      agentPanelTabOrder: normalizedAgentPanelTabOrder == null ? undefined : filterOrderIds(normalizedAgentPanelTabOrder, AGENT_PANEL_TAB_IDS),
      customSections: sectionUpdate?.customSections,
      sectionOrder: sectionUpdate?.sectionOrder,
      sectionPlacements: sectionUpdate?.sectionPlacements,
      sectionsVersion: hasSectionUpdateFields ? rawSectionsVersion : undefined,
      channelSideLayout: normalizedChannelSideLayout,
    }, placesUpdate, mobilePlacesUpdate);
    if (!sidebarOrder) {
      if (placesUpdate || mobilePlacesUpdate) {
        const latestPlaces = await loadMemberRailPlaces(req.params.id, req.userId!);
        if (latestPlaces && placesUpdate && latestPlaces.placesVersion !== placesUpdate.expectedVersion) {
          sendRailPlacesVersionConflict(res, latestPlaces);
          return;
        }
        if (latestPlaces && mobilePlacesUpdate && latestPlaces.mobilePlacesVersion !== mobilePlacesUpdate.expectedVersion) {
          sendMobilePlacesVersionConflict(res, latestPlaces);
          return;
        }
      }
      if (hasSectionUpdateFields) {
        const latestOrder = await serverService.getMemberSidebarOrder(req.params.id, req.userId!);
        if (latestOrder) {
          // refusal-ok: top-level sectionsVersion states the version the member's other client wrote; refuse() writes no top-level fields
          res.status(409).json({
            error: "Sidebar sections changed on another client",
            code: "SIDEBAR_SECTIONS_VERSION_CONFLICT",
            sectionsVersion: latestOrder.sectionsVersion,
          });
          return;
        }
      }
      refuse(res, 404, MEMBER_NOT_FOUND_REFUSAL);
      return;
    }
    // PATCH is authoritative to the Web store in the same way GET is. Re-read
    // through the sanitized projection so ids deleted since they were stored
    // cannot be reintroduced by a sparse update response.
    const [sanitizedSidebarOrder, places] = await Promise.all([
      serverService.getSanitizedMemberSidebarOrder(req.params.id, req.userId!),
      loadMemberRailPlaces(req.params.id, req.userId!),
    ]);
    if (!sanitizedSidebarOrder || !places) {
      refuse(res, 404, MEMBER_NOT_FOUND_REFUSAL);
      return;
    }
    const responseOrder = hydrateSidebarPinnedResponse(sanitizedSidebarOrder, allowedIds);
    if (currentPinnedOrder && responseOrder.pinnedVersion !== currentPinnedOrder.pinnedVersion) {
      emitPinnedUpdated(req, responseOrder);
    }
    if (placesUpdate) emitRailPlacesUpdated(req, req.params.id, places);
    if (mobilePlacesUpdate) emitMobilePlacesUpdated(req, req.params.id, places);
    res.json({ ...responseOrder, ...places });
  } catch {
    res.status(500).json({ error: "Failed to update sidebar order" });
  }
});

// Update a human member's role (owner/admin with role transition limits)
serverRouter.patch("/:id/members/:memberId", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!actorRoleHasServerCapability(callerRole, "changeMemberRoles")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can change member roles" });
      return;
    }

    const { role } = req.body as { role?: ServerRole };
    if (!role || !(["owner", "admin", "member", "guest"] as const).includes(role)) {
      refuse(res, 400, { code: "server_member_role_invalid", error: "Role must be owner, admin, member, or guest" });
      return;
    }
    // A Guest leaving the role drops their channel binding (transitionMemberRole).
    const guestChannelId = await channelService.getGuestChannelId(req.params.id, req.params.memberId);
    const result = await serverService.transitionMemberRole({
      serverId: req.params.id,
      actorUserId: req.userId!,
      targetUserId: req.params.memberId,
      nextRole: role,
    });
    if (result.changed) {
      const io = req.app.get("io") as SocketServer | undefined;
      if (result.previousRole === "guest") emitGuestChannelRelationChanged(io, guestChannelId);
      if (result.nextRole === "guest") {
        // Reconnect under the new role so the socket cannot retain server or
        // hidden-channel rooms admitted while it was a regular member.
        io?.in(`user:${req.params.memberId}`).disconnectSockets();
      }
      for (const channelId of result.removedAllChannelIds) {
        io?.in(`user:${req.params.memberId}`).socketsLeave(`channel:${channelId}`);
      }
      io?.to(`server:${req.params.id}`).emit("server:member-updated", {
        serverId: req.params.id,
        userId: req.params.memberId,
        previousRole: result.previousRole,
        role: result.nextRole,
      });
    }
    res.json({ ok: true, changed: result.changed });
  } catch (err) {
    if (err instanceof serverService.ServerMemberRoleTransitionError) {
      if (err.code === "target_not_member") {
        refuse(res, 404, MEMBER_NOT_FOUND_REFUSAL);
        return;
      }
      if (err.code === "last_owner") {
        refuse(res, 400, { code: "last_owner", error: "A server must have at least one owner" });
        return;
      }
      // The same sentence and code as the agent's role change (agents.ts; docs/contracts/agent-api-refusals.md).
      refuse(res, 403, { code: "insufficient_role", error: "You are not allowed to make that role change" });
      return;
    }
    if (err instanceof HumanSeatLimitError) {
      notePaywallHit(req, "seat_limit_invite");
      // refusal-ok: top-level capacityLimit carries the seat numbers HumanDetailPanel opens Add seats with; refuse() writes no top-level fields
      res.status(409).json({ error: err.message, code: err.code, capacityLimit: err.detail });
      return;
    }
    // A Guest made a member when the Raft License's user limit is reached (source-available).
    if (err instanceof DeploymentUserLimitError) {
      refuse(res, err.status, err.refusal);
      return;
    }
    res.status(500).json({ error: "Failed to update member role" });
  }
});

/**
 * The servers `memberId` is from in `channelId`, as the viewer's roster of that
 * channel names them (`buildChannelMembersView`, the GET /api/channels/:id/members
 * row narrowed to this one person): `[]` when that roster does not list them.
 * null when the viewer cannot see the channel (the members route's
 * canUserAccessChannel; a Guest's is its bound channel) or it is no channel of
 * this server: the profile route answers that with its unknown-user 404, so a
 * channel id probes nothing.
 */
async function resolveProfileChannelServers(
  req: Request,
  channelId: unknown,
  memberId: string,
): Promise<channelService.ChannelMemberServer[] | null> {
  if (typeof channelId !== "string" || !UUID_RE.test(channelId)) return null;
  const serverId = asServerId(req.params.id as string);
  const channel = await channelService.getChannel(channelId);
  if (!channel || channel.serverId !== serverId) return null;
  if (!await channelService.canUserAccessChannel(channel.id, req.userId!, serverId)) return null;
  const view = await buildChannelMembersView(
    channel,
    { serverId, userId: req.userId! },
    req.app.get("agentOrchestrator") as AgentOrchestrator,
    { userIds: [memberId], agentIds: [] },
  );
  const row = view.humans.find((human) => human.id === memberId);
  if (!row) return [];
  return "servers" in row && row.servers ? row.servers.map(({ id, name, slug, avatarUrl }) => ({ id, name, slug, avatarUrl: avatarUrl ?? null })) : [];
}

// Get a human profile in the context of this server, even if they were removed.
//
// `?channelId=` (the hover card / profile opened from a channel, #wg-rbac:#58)
// names the person's servers in that channel: `servers` is the viewer's roster
// row's, and a person from another server gets serverId/serverName/serverSlug
// from its first (empty when that roster does not list them), never another
// channel's. A channel the viewer cannot see is the unknown user's 404.
// Without it (older clients) a person from another server keeps the first
// shared joint channel's server (getComputedJointVisibleHuman /
// getJointVisibleHumanServerId), which may not be the channel on screen.
serverRouter.get("/:id/members/:memberId/profile", async (req, res) => {
  try {
    const member = await serverService.isMember(req.params.id, req.userId!);
    if (!member) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const channelServers = req.query.channelId === undefined
      ? undefined
      : await resolveProfileChannelServers(req, req.query.channelId, req.params.memberId);
    if (channelServers === null) {
      refuse(res, 404, USER_NOT_FOUND_REFUSAL);
      return;
    }

    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    let profile: ServerMemberProfile | ChannelScopedHumanProfile | null = await serverService.getServerMemberProfile(req.params.id, req.params.memberId, req.userId!);
    // A Guest opens the profile of people in its own channel only, reduced to
    // identity (no email, role or directory; matrix §1, cindyz 2026-11-03).
    // Anyone else, in the server or not, is not found.
    if (callerRole === "guest") {
      profile = await channelService.canUserSeeHumanThroughLocalChannel(req.params.id, req.userId!, req.params.memberId)
        ? toChannelScopedHumanProfile(profile)
        : null;
    } else if (
      profile
      && await serverService.shouldHideHumanDirectoryFromRequester(req.params.id, req.userId!)
      && !serverService.shouldExposeHumanInHiddenDirectory(profile, req.userId!)
      && !await channelService.canUserSeeHumanThroughLocalChannel(req.params.id, req.userId!, req.params.memberId)
    ) {
      profile = null;
    }
    // Set when the profile shown is another server's person (the joint
    // branches below): only then do its server fields come from the channel.
    let fromAnotherServer = false;
    if (!profile || profile.membershipStatus !== "active") {
      const computed = (await channelService.getComputedJointVisibleHuman(req.params.id, req.userId!, [req.params.memberId])).get(req.params.memberId);
      if (computed) {
        profile = { userId: computed.id, serverId: computed.serverId, serverName: computed.serverName, serverSlug: computed.serverSlug,
          name: computed.name, displayName: computed.displayName, description: computed.description, avatarUrl: computed.avatarUrl,
          email: null, gravatarHash: "", role: null, joinedAt: null, membershipStatus: "active", createdAgents: [], profileProjection: "channel_summary" };
        fromAnotherServer = true;
      } else {
        const peerServerId = await channelService.getJointVisibleHumanServerId(req.params.id, req.userId!, req.params.memberId);
        if (peerServerId && peerServerId !== req.params.id) {
          const peerProfile = await serverService.getServerMemberProfile(peerServerId, req.params.memberId, req.userId!);
          if (peerProfile) {
            profile = toChannelScopedHumanProfile(peerProfile);
            fromAnotherServer = true;
          }
        }
      }
    }
    if (!profile) {
      refuse(res, 404, USER_NOT_FOUND_REFUSAL);
      return;
    }
    let body: (ServerMemberProfile | ChannelScopedHumanProfile) & { servers?: channelService.ChannelMemberServer[] } = profile;
    if (channelServers) {
      const first = channelServers[0];
      body = {
        ...profile,
        ...(fromAnotherServer ? { serverId: first?.id ?? "", serverName: first?.name ?? "", serverSlug: first?.slug ?? "" } : {}),
        servers: channelServers,
      };
    }
    // A Guest's profile names its channel ("Guest in #x") to viewers who may see it.
    if (body.role === "guest" && body.serverId === req.params.id) {
      const guestChannel = (await channelService.resolveVisibleGuestChannels(req.params.id, req.userId!, [body.userId])).get(body.userId) ?? null;
      res.json({ ...body, guestChannel });
      return;
    }

    res.json(body);
  } catch {
    res.status(500).json({ error: "Failed to get member profile" });
  }
});

/**
 * Whether the caller may remove this member, and if not, the refusal the
 * remove route answers: shared with the removal-impact read, so it tells
 * nobody more than an attempt to remove would.
 */
async function checkMemberRemoval(
  serverId: string,
  callerUserId: string,
  callerRole: ServerRole | null,
  memberId: string,
): Promise<{ ok: true; targetRole: ServerRole } | { ok: false; status: 400 | 403 | 404; error: string }> {
  if (!actorRoleHasServerCapability(callerRole, "removeMembers")) {
    return { ok: false, status: 403, error: "Only server owners and admins can remove members" };
  }
  if (memberId === callerUserId) return { ok: false, status: 400, error: "You cannot remove yourself" };
  // The row, a deleted account's kept membership included: whether there is
  // someone to remove, not what authority they hold.
  const targetRole = await serverService.getMemberRoleIncludingRetired(serverId, memberId);
  if (!targetRole) return { ok: false, status: 404, error: "Member not found" };
  if (targetRole === "owner") {
    if (callerRole !== "owner") return { ok: false, status: 403, error: "Only server owners can remove owners" };
    // The live owners left once this row is gone: a deleted account's kept
    // owner row counts for none, so removing it never trips this.
    if (await serverService.countOwners(serverId, { excludingUserId: memberId }) < 1) return { ok: false, status: 400, error: "A server must have at least one owner" };
  } else if (callerRole !== "owner" && targetRole !== "member" && targetRole !== "guest") {
    // An admin removes members and Guests (design D1); only an owner removes admins.
    return { ok: false, status: 403, error: "Only an owner can remove admins" };
  }
  return { ok: true, targetRole };
}

/**
 * The remove route's opt-in to disconnect the member's Computers with the
 * removal (their keys revoked, as revoke-computer-key does; agents stay bound
 * and offline): `{ revokeComputers: true, computerIds: [...] }`, the ids the
 * caller was shown (removal-impact `attachedComputers`). Undefined without
 * it; invalid for any other shape.
 */
function parseRevokeComputersBody(body: unknown): readonly string[] | undefined | "invalid" {
  if (!body || typeof body !== "object") return undefined;
  const { revokeComputers, computerIds } = body as { revokeComputers?: unknown; computerIds?: unknown };
  if (revokeComputers === undefined && computerIds === undefined) return undefined;
  if (revokeComputers !== true || !Array.isArray(computerIds) || computerIds.length === 0 || computerIds.length > 200
    || !computerIds.every((id): id is string => typeof id === "string" && UUID_PATTERN.test(id))) return "invalid";
  return computerIds;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 409 `member_has_computer`: the person leaving, or being removed, is still
 * the Attached by of live Computers here; `computers` lists them, as the
 * removal impact's `attachedComputers` does. Recorded as
 * `member_removal.refused`.
 */
function refuseMemberHasComputer(res: Response, serverId: string, err: serverService.MemberHasComputerError): void {
  addTraceEvent("member_removal.refused", { server_id: serverId, reason: err.code, computer_count: err.computers.length, by: err.by });
  setRequestTraceErrorCode(res, err.code);
  // refusal-ok: top-level computers lists the Computers in the way (the leave and remove dialogs read the same list from removal-impact); refuse() writes no top-level fields
  res.status(409).json({ error: err.message, code: err.code, computers: err.computers });
}

// What removing this member (or, asked about oneself, leaving) takes offline:
// the remove-member and leave dialogs say it beforehand. Anyone the remove
// route would refuse gets that same refusal; a Guest asking about itself too
// (it holds no removeMembers, and attaches no Computers).
serverRouter.get("/:id/members/:memberId/removal-impact", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    const leaving = req.params.memberId === req.userId && callerRole !== null && callerRole !== "guest";
    if (!leaving) {
      const check = await checkMemberRemoval(req.params.id, req.userId!, callerRole, req.params.memberId);
      if (!check.ok) {
        res.status(check.status).json({ error: check.error });
        return;
      }
    }
    const impact: MemberRemovalImpact = await serverService.getMemberRemovalImpact(req.params.id, req.params.memberId);
    res.setHeader("Cache-Control", "no-store");
    res.json(impact);
  } catch {
    res.status(500).json({ error: "Failed to get member removal impact" });
  }
});

// Remove a human member from the server.
serverRouter.delete("/:id/members/:memberId", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    const check = await checkMemberRemoval(req.params.id, req.userId!, callerRole, req.params.memberId);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    const { targetRole } = check;
    const revokeComputerIds = parseRevokeComputersBody(req.body);
    if (revokeComputerIds === "invalid") {
      refuse(res, 400, { code: "member_removal_revoke_computers_invalid", error: "Raft couldn't read which of this member's Computers to disconnect, so nobody was removed. Reload the page and try again." });
      return;
    }

    const guestChannelId = targetRole === "guest" ? await channelService.getGuestChannelId(req.params.id, req.params.memberId) : null;
    const { releasedTaskIds, detachedComputers, disconnectedComputers } = await serverService.removeMember(req.params.id, req.params.memberId, {
      reason: "removed",
      actorUserId: req.userId!,
      actorRole: callerRole,
      computerGuard: { by: "admin", ...(revokeComputerIds ? { revokeComputerIds } : {}) },
    });
    const io = req.app.get("io") as SocketServer | undefined;
    emitGuestChannelRelationChanged(io, guestChannelId);
    // Tasks a legacy assistant archived with the member had claimed (until P5).
    // Not awaited (one read per released task; never throws): the response does not wait on it.
    void broadcastTasksUpdated(io, releasedTaskIds);
    // Not awaited (notices and emails, one per Computer and per owner or admin; never throw): the response does not wait on them.
    announceComputersRevokedWithMembershipAfterResponse(io, req.app.get("agentOrchestrator") as AgentOrchestrator | undefined, detachedComputers, req.params.memberId, "removed");
    // Only the Computers this removal disconnected because the remover named them: every owner and admin hears which, and who removed whom.
    announceComputersRevokedWithMembershipAfterResponse(io, req.app.get("agentOrchestrator") as AgentOrchestrator | undefined, disconnectedComputers, req.params.memberId, "removed",
      { removedByUserId: req.userId! });
    io?.to(`server:${req.params.id}`).emit("server:member-removed", {
      serverId: req.params.id,
      userId: req.params.memberId,
    });
    io?.to(`user:${req.params.memberId}`).emit("server:membership-removed", {
      serverId: req.params.id,
    });
    // The server leaves the removed person's badge (a full snapshot without it).
    requestBadgeSnapshot(req.params.memberId, "membership", io);
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof serverService.MemberHasComputerError) {
      refuseMemberHasComputer(res, req.params.id, err);
      return;
    }
    // The remover's role, re-read under the locks, may no longer disconnect the named Computers: nothing changed.
    if (err instanceof serverService.MemberRemovalComputerRevokeDeniedError) {
      refuse(res, 403, { code: "insufficient_role", error: "Only a server owner or admin can disconnect a member's Computers, so nobody was removed." });
      return;
    }
    // The remover's own membership ended before the locks.
    if (err instanceof ServerMembershipRevokedError) {
      refuse(res, 403, { code: err.code, error: err.message });
      return;
    }
    res.status(500).json({ error: "Failed to remove member" });
  }
});

// ── Invites ──

// Create invite (admin/owner only)
serverRouter.post("/:id/invites", async (req, res) => {
  try {
    const rawEmail = typeof req.body.email === "string" ? req.body.email.trim() : "";
    if (!rawEmail) {
      refuse(res, 400, { code: "invite_email_required", error: "Email is required" });
      return;
    }
    const emailError = validateEmailAddress(rawEmail);
    if (emailError) {
      refuse(res, 400, { code: "invite_email_invalid", error: emailError });
      return;
    }

    // Only owner and admin can invite. Members do not hold inviteMembers, so
    // this gate already restricts who may pick a role below — no second check.
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!actorRoleHasServerCapability(callerRole, "inviteMembers")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can send invites" });
      return;
    }

    const rawRole = req.body.role;
    if (rawRole !== undefined && rawRole !== "member" && rawRole !== "guest") {
      refuse(res, 400, { code: "invite_role_invalid", error: "An invite is for a member or a guest. Choose one." });
      return;
    }
    if (rawRole === "guest") {
      // Refused, not silently downgraded (an inviter who picked Guest must not
      // hand out Member access unawares). A Guest belongs to one channel and
      // is invited to that channel, never to the server (#wg-rbac:#15).
      refuse(res, 400, { code: "invite_guest_channel_only", error: "Guests are invited to one channel, not to the server" });
      return;
    }

    const invite = await inviteService.createInvite(req.params.id, rawEmail, req.userId!, "member");
    res.json(invite);
  } catch (err: any) {
    const msg = err?.message || "";
    if (err instanceof RefusalError) {
      // The daily invite email budget (serverInviteEmailLimits.ts).
      refuse(res, err.status, err.refusal);
    } else if (err instanceof HumanSeatLimitError) {
      notePaywallHit(req, "seat_limit_invite");
      // refusal-ok: top-level capacityLimit carries the seat numbers (servers.api.test.ts pins them); refuse() writes no top-level fields
      res.status(400).json({ error: msg, code: err.code, capacityLimit: err.detail });
    } else if (msg === INVALID_EMAIL_MESSAGE || msg.includes("seat limit") || msg.includes("limit reached")) {
      refuse(res, 400, msg === INVALID_EMAIL_MESSAGE ? { code: "invite_email_invalid", error: msg } : serviceMessageRefusal("invite_limit_reached", msg, "This server has reached its seat limit, so you can't invite anyone right now."));
    } else if (msg.includes("already")) {
      refuse(res, 409, serviceMessageRefusal(msg.includes("already a member") ? "already_member" : "invite_already_sent", msg, "This person is already a member of this server or already has an invite"));
    } else {
      sendJsonServerError(req, res, {
        error: "Failed to create invite",
        logPrefix: "Create invite error:",
        err,
      });
    }
  }
});

// List pending invites (admin/owner only)
serverRouter.get("/:id/invites", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!actorRoleHasServerCapability(callerRole, "inviteMembers")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can view invites" });
      return;
    }

    const invites = await inviteService.listPendingInvites(req.params.id);
    res.json(invites);
  } catch {
    res.status(500).json({ error: "Failed to list invites" });
  }
});

// Revoke invite (admin/owner only)
serverRouter.delete("/:id/invites/:inviteId", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!actorRoleHasServerCapability(callerRole, "inviteMembers")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can revoke invites" });
      return;
    }

    await inviteService.revokeInvite(req.params.inviteId, req.params.id);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to revoke invite" });
  }
});

// Create multi-use join link (admin/owner only)
serverRouter.post("/:id/join-links", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!actorRoleHasServerCapability(callerRole, "inviteMembers")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can create join links" });
      return;
    }

    const { expiresAt, maxUses } = req.body ?? {};
    const parsedExpiresAt = expiresAt ? new Date(expiresAt) : null;
    const parsedMaxUses = maxUses === undefined || maxUses === null || maxUses === "" ? null : Number(maxUses);

    if (parsedExpiresAt && Number.isNaN(parsedExpiresAt.getTime())) {
      refuse(res, 400, { code: "join_link_expires_at_invalid", error: "Choose a valid expiry date for the join link." });
      return;
    }
    if (parsedMaxUses != null && (!Number.isInteger(parsedMaxUses) || parsedMaxUses < 1)) {
      refuse(res, 400, { code: "join_link_max_uses_invalid", error: "A join link's number of uses must be a whole number of 1 or more." });
      return;
    }

    const { token, link } = await inviteService.createJoinLink(req.params.id, req.userId!, {
      expiresAt: parsedExpiresAt,
      maxUses: parsedMaxUses,
    });

    res.json({ token, link });
  } catch (err: any) {
    const msg = err?.message || "";
    if (msg.includes("Max uses") || msg.includes("Expires at") || msg.includes("seat limit") || msg.includes("limit reached")) {
      const code = msg.includes("Max uses") ? "join_link_max_uses_invalid" : msg.includes("Expires at") ? "join_link_expires_at_invalid" : err instanceof HumanSeatLimitError ? err.code : "join_link_limit_reached";
      refuse(res, 400, serviceMessageRefusal(code, msg, "A join link can't be created with these settings right now"));
      return;
    }
    sendJsonServerError(req, res, {
      error: "Failed to create join link",
      logPrefix: "Create join link error:",
      err,
    });
  }
});

// List active join links (admin/owner only)
serverRouter.get("/:id/join-links", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!actorRoleHasServerCapability(callerRole, "inviteMembers")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can view join links" });
      return;
    }

    const links = await inviteService.listJoinLinks(req.params.id);
    res.json(links);
  } catch {
    res.status(500).json({ error: "Failed to list join links" });
  }
});

// Revoke join link (admin/owner only)
serverRouter.delete("/:id/join-links/:linkId", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!actorRoleHasServerCapability(callerRole, "inviteMembers")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only server owners and admins can revoke join links" });
      return;
    }

    await inviteService.revokeJoinLink(req.params.linkId, req.params.id);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to revoke join link" });
  }
});

// Canonical active system-notification snapshot for this receiver + server.
//
// Phase 1 has no read receipt and intentionally keeps dismiss receipts
// client-local. The stable notification id is the dismiss key; a later response
// omitting an id resolves that condition. Receiver authority is evaluated on
// every request through the current action-specific `viewMachines` capability;
// a future role/capability change therefore replaces stale rows immediately.
serverRouter.get("/:id/system-notifications", async (req, res) => {
  const generatedAt = currentDate();
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    res.set("Cache-Control", "private, no-store");
    if (!actorRoleHasServerCapability(callerRole, "viewMachines")) {
      res.json(buildServerSystemNotificationsResponse(generatedAt, []));
      return;
    }

    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;
    const [machineRows, activeAgentCountByMachine, computerLinkedMachineIds] = await Promise.all([
      machineService.listMachines(req.params.id, {
        traceQuery: createTraceDbQueryTracer("system_notifications.machines.loaded"),
      }),
      machineService.countRunningAgentsByMachine(req.params.id, { userId: req.userId! }, {
        traceQuery: createTraceDbQueryTracer("system_notifications.active_agents.loaded"),
      }),
      getComputerLinkedMachineIds(req.params.id),
    ]);
    const runtimeFlags = createMachineRuntimeFlagReader();
    const machineReadModels = await Promise.all(
      machineRows.map((machine) => buildMachineReadModel(machine, agentOrchestrator, {
        isComputer: computerLinkedMachineIds.has(machine.id),
        runtimeFlags,
      })),
    );
    const notifications = projectMachineSystemNotifications({
      machines: machineReadModels,
      activeAgentCountByMachine,
      evaluatedAt: generatedAt,
    });
    addTraceEvent("system_notifications.snapshot.ready", {
      contract_version: SERVER_SYSTEM_NOTIFICATIONS_CONTRACT_VERSION,
      receiver_role: callerRole,
      machine_count: machineReadModels.length,
      managed_computer_count: machineReadModels.filter((machine) => machine.isComputer).length,
      notification_count: notifications.length,
      notification_types: notifications.map((notification) => notification.type).join(","),
    });
    res.json(buildServerSystemNotificationsResponse(generatedAt, notifications));
  } catch {
    res.status(500).json({ error: "Failed to list system notifications" });
  }
});

// Durable account-level attention. Unlike the legacy machine feed above,
// seen/dismiss receipts are receiver-scoped on the server and therefore sync
// across devices. The service returns an empty replace-snapshot when the gate
// is off or the current member is not an owner/admin.
serverRouter.get("/:id/system-notifications-v2", async (req, res) => {
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await usageLimitAttentionService.listForReceiver(req.params.id, req.userId!));
  } catch {
    res.status(500).json({ error: "Failed to list system attention" });
  }
});

serverRouter.post("/:id/system-notifications-v2/:incidentId/seen", async (req, res) => {
  const parsed = systemAttentionReceiptInputSchema.safeParse({ incidentId: req.params.incidentId });
  if (!parsed.success) {
    refuse(res, 400, { code: "system_attention_incident_invalid", error: "Invalid system attention incident" });
    return;
  }
  try {
    const updated = await usageLimitAttentionService.markSeen(
      req.params.id,
      req.userId!,
      parsed.data.incidentId,
    );
    if (!updated) {
      refuse(res, 404, SYSTEM_ATTENTION_INCIDENT_NOT_FOUND_REFUSAL);
      return;
    }
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to mark system attention seen" });
  }
});

serverRouter.post("/:id/system-notifications-v2/:incidentId/dismiss", async (req, res) => {
  const parsed = systemAttentionReceiptInputSchema.safeParse({ incidentId: req.params.incidentId });
  if (!parsed.success) {
    refuse(res, 400, { code: "system_attention_incident_invalid", error: "Invalid system attention incident" });
    return;
  }
  try {
    const updated = await usageLimitAttentionService.dismiss(
      req.params.id,
      req.userId!,
      parsed.data.incidentId,
    );
    if (!updated) {
      refuse(res, 404, SYSTEM_ATTENTION_INCIDENT_NOT_FOUND_REFUSAL);
      return;
    }
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to dismiss system attention" });
  }
});

// Who a full invite or join link turned away (task #10, behind pro_seat_add),
// for the notification center: owners and admins see everyone, anyone else
// the people their own link turned away; empty once there's a seat. Reads
// only. seatJoinBlockService.ts.
serverRouter.get("/:id/seat-join-blocks", async (req, res) => {
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await seatJoinBlockService.listSeatJoinBlocks(req.params.id, req.userId!));
  } catch {
    res.status(500).json({ error: "Failed to list seat join blocks" });
  }
});

/**
 * The GET /api/servers/:id/machines body for a viewer the caller checked holds
 * `viewMachines`, and the route's `response.ready` trace attributes.
 * `machineIds` (GET /api/sync/changes rebuilding changed rows) keeps only
 * those machines, before the per-machine work; each is the item the full
 * list shows, live orchestrator state included.
 */
export async function buildMachineList(input: {
  serverId: string;
  userId: string;
  agentOrchestrator: AgentOrchestrator;
  app: { get(name: string): unknown };
  machineIds?: readonly string[];
  /** Caller's role on `serverId` when the route already checked it (avoids re-reading `server_members`). */
  callerRole?: ServerRole | null;
}) {
  const { serverId, userId, agentOrchestrator, app, machineIds, callerRole } = input;
  const allMachines = await tracePhase(
    () => machineService.listMachines(serverId, {
      traceQuery: createTraceDbQueryTracer("machines.loaded"),
    }),
    (_durationMs, result) => ({
      name: "machines.loaded",
      attrs: {
        machines_count: result.length,
      },
    }),
  );
  // Only these machines (GET /api/sync/changes); the same-machine labels
  // still follow the whole list's order.
  const onlyIds = machineIds ? new Set(machineIds) : null;
  const machines = onlyIds ? allMachines.filter((m) => onlyIds.has(m.id)) : allMachines;
  const viewerRolePromise = callerRole !== undefined
    ? Promise.resolve(callerRole)
    : getActorServerRoleInServer(serverId, "user", userId);
  const [computerLinkedMachineAttachers, computerLinkedMachineCreators, computerOwners, revocations, viewerRole] = await Promise.all([
    getComputerLinkedMachineAttachers(serverId),
    getComputerLinkedMachineCreators(serverId),
    getComputerOwners(serverId),
    // #603: why each machine with no live Computer had its last one revoked,
    // named as this viewer may see. Additive: a failure leaves it out.
    viewerRolePromise
      .then((viewerRole) => loadMachineRevocations({ serverId, machineIds: machines.map((m) => m.id), viewerRole }))
      .catch((error: unknown) => {
        addTraceEvent("machines.revocations.failed", { error_class: errorClassOf(error) });
        return new Map<string, ComputerRevocation>();
      }),
    // Worker v1 step 2: who may change which runtimes Workers may use (decideWorkerRuntimesChange). A failure reads as no one.
    viewerRolePromise.catch(() => null),
  ]);
  const agentCountsByMachine = await machineService.countActiveAgentsByMachine(serverId, { userId }, {
    traceQuery: createTraceDbQueryTracer("machines.agent_counts.loaded"),
  });
  // Same-machine grouping for everyone who may list these Computers
  // (viewMachines); null while computer_host_identity_v0 is off, and then
  // the field is left out entirely.
  const sameMachineGroups = await sameMachineGroupsForServer(serverId, allMachines.map((m) => m.id)).catch(() => null);
  const refusedNowMs = currentDate().getTime();
  // #432: a machine stopped at the handshake keeps its reinstall notice
  // (listedVersionRefusedAt). The flag is read only when some row is stopped,
  // as at the handshake, so ordinary lists never read it.
  const stopRefusedAfterMs = readStopRefusedAfterMs();
  const stopRefused = {
    enabled: machines.some((m) => stoppedRefusedMachine(m, refusedNowMs, stopRefusedAfterMs)) && await isComputerVersionStopRefusedEnabled(),
    afterMs: stopRefusedAfterMs,
  };
  // #oar-raft:#97: experimental Codex Realtime WebRTC voice calls (off: no machine says `codexRealtimeVoice`).
  const codexRealtimeOn = (await evaluateFeatureFlag({ key: CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY, serverId, userId })).enabled === true;
  // The Cursor-over-OAR runtime flag (resolveEffectiveMachineRuntimes), read once for the list rather than per machine (#proj-deploy:#64).
  const runtimeFlags = createMachineRuntimeFlagReader();
  const enriched = await tracePhase(
    () => Promise.all(
      machines.map(async (m) => {
        const readModel = await buildMachineReadModel(m, agentOrchestrator, {
          isComputer: computerLinkedMachineAttachers.has(m.id),
          computerAttachedByCurrentUser: computerLinkedMachineAttachers.get(m.id) === userId,
          agentCount: agentCountsByMachine.get(m.id) ?? 0,
          viewerUserId: userId,
          runtimeFlags,
        });
        const versionRefusedAt = listedVersionRefusedAt(readModel.status, m, refusedNowMs, stopRefused);
        return {
          ...readModel,
          // Stored, or now while the machine is stopped at the handshake (#432).
          versionRefusedAt,
          creator: computerLinkedMachineCreators.get(m.id) ?? null,
          // Whether the viewer is the machine's controller, as the routes decide it
          // (computerControllerUserId): the person its live Computer is attached by,
          // else no one (revoked, a raw daemon, or a live record naming no one).
          controlledByCurrentUser: controllerUserIdFromAttachers(computerLinkedMachineAttachers, m) === userId,
          // Computer owner v1: who Raft records as its owner; null = Public.
          owner: computerOwners.get(m.id) ?? null,
          // Worker v1 step 2 (computerSettingsService): the runtimes turned on for Workers here, whether
          // this viewer may change them (the route's own decision, server-computed), and who can:
          // `owner_or_admin` on an owned Computer (its `owner`, or an owner or admin), `any_member` on a Public one.
          workerRuntimesTurnedOn: readComputerSettings(m.computerSettings).workerRuntimes ?? [],
          canChangeWorkerRuntimes: decideWorkerRuntimesChange({ actorType: "user", actorUserId: userId, actorRole: viewerRole, ownerUserId: computerOwners.get(m.id)?.id ?? null }) === "allowed",
          workerRuntimesChangeBy: computerOwners.has(m.id) ? "owner_or_admin" as const : "any_member" as const,
          // #wg-live:#68: holt-live voice calls retired; keep the wire field as false for older clients.
          voiceWorker: false,
          // #oar-raft:#97: experimental Codex Realtime WebRTC voice calls on this Computer (MachineCodexRealtimeVoiceFields).
          codexRealtimeVoice: codexRealtimeOn && readModel.status === "online" && await agentOrchestrator.codexRealtimeCapable(m.id),
          // #603: set only for a machine whose Computers are all revoked.
          revocation: revocations.get(m.id) ?? null,
          ...(sameMachineGroups ? { sameMachineGroup: sameMachineGroups.get(m.id) ?? null } : {}),
          // The reinstall notice's version for an offline machine refused at
          // ready recently, or stopped (computerVersion stays null offline). Additive.
          refusedComputerVersion: refusedComputerVersionOf(readModel.status, { computerVersion: m.computerVersion, versionRefusedAt }, refusedNowMs) satisfies MachineListRefusalFields["refusedComputerVersion"],
        };
      }),
    ),
    (_durationMs, result) => ({
      name: "machines.read_models.built",
      attrs: {
        machines_count: result.length,
        online_machines_count: result.filter((machine) => machine.status === "online").length,
        daemon_version_present_count: result.filter((machine) => Boolean(machine.daemonVersion)).length,
      },
    }),
  );
  const latestComputerVersion = await tracePhase(
    () => getLatestComputerVersion(),
    (_durationMs, result) => ({
      name: "latest_computer_version.loaded",
      attrs: {
        computer_version_present: Boolean(result),
      },
    }),
  );
  // Hold flags are read once per server and platform for the whole list.
  // The Hands release may come from the list-only last-good cache (display
  // only: sending an upgrade always reads Hands fresh).
  const evaluatePolicy = computerBroadcastPolicyEvaluator(
    app,
    createBatchBroadcastPolicyEvaluator({ releaseCache: machineListReleaseCache }),
  );
  const policyDecisions: ComputerBroadcastPolicyDecision[] = [];
  let policyNow: Date | null = null;
  const machinesWithComputerUpgradeState = await tracePhase(async () => {
    const versionFloorNowMs = currentDate().getTime();
    const [latestUpgradeRequests, versionFloorPolicy] = await Promise.all([
      listLatestComputerUpgradeRequests(
        enriched.filter((machine) => machine.isComputer).map((machine) => machine.id),
      ),
      // Version floor: one policy read for the list (the built-in floor applies with no env configured).
      computerVersionFloor.policy(versionFloorNowMs, serverId).catch(() => null),
    ]);
    return Promise.all(enriched.map(async (machine) => {
      const {
        computerVersionObservedAt,
        computerVersionProvenance,
        // Policy input only (Raft Desktop's bundled Computer is not web-upgraded);
        // the response carries the decision's reason instead.
        installKind,
        ...publicMachineFields
      } = machine;
      const publicMachine = {
        ...publicMachineFields,
        versionGate: machineListVersionGate(machine, versionFloorPolicy, versionFloorNowMs),
      };
      if (!machine.isComputer) {
        return {
          ...publicMachine,
          computerUpgradeAvailable: null,
          computerBroadcastPolicy: null,
          remoteUpgradeSupported: null,
        };
      }
      policyNow ??= new Date(agentOrchestrator.getCurrentTimeMs());
      const decision = await evaluatePolicy({
        source: {
          version: machine.computerVersion,
          observedAt: computerVersionObservedAt,
          provenance: computerVersionProvenance,
        },
        platform: normalizeComputerPlatform(machine.os),
        now: policyNow,
        serverId: serverId,
        serviceUnreachable: reportsServiceUnreachable(agentOrchestrator, machine.id),
        installKind: isDaemonInstallKind(installKind) ? installKind : null,
      });
      policyDecisions.push(decision);
      const upgradeRequestRow = latestUpgradeRequests.get(machine.id);
      return {
        ...publicMachine,
        computerUpgradeAvailable: decision.eligibility === "eligible",
        computerBroadcastPolicy: projectComputerBroadcastPolicyDecision(decision),
        // Advisory (#proj-raft-computer task #34): the web recommends the
        // install command next to Upgrade; it does not change eligibility.
        installerRepairHint: await readInstallerRepairHint(agentOrchestrator, machine.id),
        // The web hides Upgrade for an explicit refusal (null: as before).
        upgradeScope: await readUpgradeScope(agentOrchestrator, machine.id),
        upgradeRequest: upgradeRequestRow ? projectComputerUpgradeRequest(upgradeRequestRow, await agentOrchestrator.getComputerUpgradeDrain(machine.id)) : null,
        remoteUpgradeSupported: isRemoteUpgradeSupported(machine.computerVersion),
      };
    }));
  }, (_durationMs, result) => {
    const countOf = (predicate: (decision: ComputerBroadcastPolicyDecision) => boolean) =>
      policyDecisions.filter(predicate).length;
    return {
      // Duration covers upgrade requests, version floor, and each Computer's
      // upgrade state, of which the Hands release read (up to its fetch
      // deadline) is the slow part.
      name: "machines.upgrade_policy.evaluated",
      attrs: {
        machines_count: result.length,
        evaluated_count: policyDecisions.length,
        eligible_count: countOf((d) => d.reasonCode === "eligible"),
        hands_unavailable_count: countOf((d) => d.reasonCode === "hands_unavailable"),
        hands_response_invalid_count: countOf((d) => d.reasonCode === "hands_response_invalid"),
        release_fetched_count: countOf((d) => d.handsReleaseSource === "fetched"),
        release_list_cache_count: countOf((d) => d.handsReleaseSource === "list_cache"),
        release_list_cache_stale_count: countOf((d) => d.handsReleaseSource === "list_cache_stale"),
      },
    };
  });
  // #proj-raft-computer:#68: each Computer's readiness and its runtimes,
  // trimmed for this viewer (its owners and server admins see the reasons).
  // Readiness is additive: a failure here leaves the list as it was, never a 500.
  type MachineWithReadiness = (typeof machinesWithComputerUpgradeState)[number] & {
    readiness?: ReturnType<typeof computerReadinessForViewer>;
    attention?: ReturnType<typeof computerAttentionForViewer>;
  };
  const readinessResult = await tracePhase(
    async (): Promise<{
      machines: MachineWithReadiness[];
      readinessCount: number;
      attentionLoaded: boolean;
      skipped: boolean;
      errorClass?: string;
    }> => {
      try {
        const readinessInputs = await loadComputerReadinessInputs(
          machinesWithComputerUpgradeState.map((machine) => machine.id),
          agentOrchestrator,
          new Set(machinesWithComputerUpgradeState.filter((machine) => machine.versionGate?.enforced === true).map((machine) => machine.id)),
        );
        const readinessViewer = readinessViewerForRole(userId, viewerRole);
        const readinessNowMs = agentOrchestrator.getCurrentTimeMs();
        // "Needs attention" per Computer (composeReadinessAttention): what a person
        // must act on, each with who fixes it by name. A failure leaves it out.
        const readinessAgents = readinessInputs.size > 0
          ? await loadReadinessAgentsByMachine([...readinessInputs.keys()], { userId }).catch(() => null)
          : null;
        const readinessOwnerNames = readinessAgents
          ? await loadMemberDisplayNames(serverId, [...readinessAgents.values()].flat().map(readinessAgentOwnerUserId)).catch(() => new Map<string, string>())
          : new Map<string, string>();
        // #proj-runtime:#121 / #150 (Tenny #4): an agent with a live warm session stays advisory
        // (not counted as blocked attention) until the session stops. Only probe activity
        // for agents on closed-catalog runtimes or Built-in agents whose model is missing from
        // the Computer's catalog so other machines pay zero extra reads.
        const liveClosedCatalogAgentIds = new Set<string>();
        if (readinessAgents) {
          const catalogCandidateIds: string[] = [];
          for (const [machineId, machineAgents] of readinessAgents.entries()) {
            const inputs = readinessInputs.get(machineId);
            for (const agent of machineAgents) {
              if (
                runtimeHasClosedModelCatalog(agent.runtime) ||
                (inputs && agent.runtime === "builtin" && agentComputerFeatureTooOldFact(agent, inputs.server, readinessNowMs, { hasLiveSession: false })?.behaviour === "blocked")
              ) {
                catalogCandidateIds.push(agent.id);
              }
            }
          }
          if (catalogCandidateIds.length > 0) {
            await mapWithConcurrency(catalogCandidateIds, 8, async (id) => {
              const resolved = await agentOrchestrator.getActivity(id).catch(() => null);
              if (resolved && isLiveSessionActivity(resolved.activity)) liveClosedCatalogAgentIds.add(id);
            });
          }
        }
        const machinesWithReadiness: MachineWithReadiness[] = machinesWithComputerUpgradeState.map((machine) => {
          const inputs = readinessInputs.get(machine.id);
          if (!inputs) return machine;
          const update = machine.versionGate ? "required" as const : machine.computerUpgradeAvailable === true ? "available" as const : null;
          return {
            ...machine,
            readiness: computerReadinessForViewer(machine.runtimes, inputs, readinessViewer, readinessNowMs),
            ...(readinessAgents
              ? { attention: computerAttentionForViewer(inputs, readinessAgents.get(machine.id) ?? ([] as ReadinessOwnedAgent[]), update, readinessViewer, readinessNowMs, readinessOwnerNames, liveClosedCatalogAgentIds) }
              : {}),
          };
        });
        return {
          machines: machinesWithReadiness,
          readinessCount: readinessInputs.size,
          attentionLoaded: readinessAgents !== null,
          skipped: false,
        };
      } catch (error) {
        console.warn("[Slock] machine list readiness skipped:", error instanceof Error ? error.message : String(error));
        return {
          machines: machinesWithComputerUpgradeState,
          readinessCount: 0,
          attentionLoaded: false,
          skipped: true,
          errorClass: errorClassOf(error),
        };
      }
    },
    (_durationMs, result) => ({
      name: "machines.readiness.loaded",
      attrs: {
        machines_count: result.machines.length,
        readiness_count: result.readinessCount,
        attention_loaded: result.attentionLoaded,
        skipped: result.skipped,
        ...(result.errorClass ? { error_class: result.errorClass } : {}),
      },
    }),
  );
  const machinesWithReadiness = readinessResult.machines;
  const responseReady = {
    machines_count: machinesWithComputerUpgradeState.length,
    online_machines_count: machinesWithComputerUpgradeState.filter((machine) => machine.status === "online").length,
    daemon_version_present_count: machinesWithComputerUpgradeState.filter((machine) => Boolean(machine.daemonVersion)).length,
    latest_computer_version_present: Boolean(latestComputerVersion),
  };
  const body = {
    machines: machinesWithReadiness,
    // Retired: the daemon is no longer published as its own release, so
    // there is no separate "latest daemon" target. The key stays for older
    // web clients, which treat null as "never outdated".
    latestDaemonVersion: null,
    // Artifact availability hint only. Per-machine policy decisions are the
    // sole authority for display target/copy and dispatch admission.
    latestComputerVersion,
    // Display-only notes for exactly `latestComputerVersion` (null when
    // unknown). Additive: older web clients ignore it.
    latestComputerReleaseNotes: getLatestComputerReleaseNotes(),
  };
  return { body, responseReady };
}

// List machines for server
serverRouter.get("/:id/machines", async (req, res) => {
  try {
    addTraceEvent("machines.list.started");
    const callerRole = await tracePhase(
      () => getActorServerRoleInServer(req.params.id, "user", req.userId!),
      (_durationMs, result) => ({
        name: "server.machine_list_authority.checked",
        attrs: {
          caller_role: result,
          allowed: actorRoleHasServerCapability(result, "viewMachines"),
        },
      }),
    );
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    if (!actorRoleHasServerCapability(callerRole, "viewMachines")) {
      refuse(res, 403, { code: "insufficient_role", error: "Your role on this server can't see its Computers. Ask a server owner or admin to change your role." });
      return;
    }
    const { body, responseReady } = await buildMachineList({
      serverId: req.params.id,
      userId: req.userId!,
      agentOrchestrator: req.app.get("agentOrchestrator") as AgentOrchestrator,
      app: req.app,
      callerRole,
    });
    addTraceEvent("response.ready", responseReady);
    res.json({
      ...body,
      // Display-only: OAR's suggested CLI versions for the model field's "newer
      // version" hint, the live copy merged over the bundled one
      // (suggestedRuntimeVersionsService.ts). Null while the flag is off or no
      // live copy was read yet; the web then uses its bundled copy. Additive.
      // Here, not in buildMachineList, so its other callers (sync pull, the
      // owner and worker-runtimes routes) neither read the flag nor refresh.
      suggestedRuntimeVersions: await getServedSuggestedRuntimeVersions(),
    });
  } catch {
    res.status(500).json({ error: "Failed to list machines" });
  }
});

// Register a new machine (admin/owner only)
serverRouter.post("/:id/machines", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    if (!actorRoleHasServerCapability(callerRole, "registerMachines")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only a server owner or admin can add a Computer to this server." });
      return;
    }
    // The name rule (computerName.ts): one line of visible text, refused rather than changed.
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const nameRefusal = computerNameRefusal(name);
    if (nameRefusal) {
      refuse(res, 400, { code: "machine_name_invalid", error: nameRefusal });
      return;
    }
    // Issues a machine key: with two-step verification on, this web sign-in
    // passed the second factor in the last 10 minutes (stepUpGate.ts).
    if (await refuseWithoutRecentSecondFactor(res, req.userId!, webSessionFamilyOf(req), "machine_key_register")) return;
    // Task #93 line G: the registration re-checks `registerMachines` under a share lock on the caller's own member row
    // inside the machines advisory lock, so a removal or demotion that commits after the check above registers nothing.
    // The person's web session is recorded on the key and fenced live: a
    // security revoke of it discards the key (webSessionIssuedKeys.ts).
    const result = await machineService.registerMachine(req.params.id, req.userId!, name, {
      capability: "registerMachines",
      webSessionFamilyId: webSessionFamilyOf(req),
    });
    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;
    const machine = await buildMachineReadModel(result.machine, agentOrchestrator);
    const io = req.app.get("io") as SocketServer | undefined;
    io?.to(`server:${req.params.id}`).emit("machine:updated", {
      serverId: req.params.id,
      machineId: machine.id,
    });
    // Return the API key only once — it cannot be retrieved again
    res.json({ machine, apiKey: result.apiKey });
  } catch (err: any) {
    if (err instanceof ServerMembershipRevokedError) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    if (err instanceof FencedAuthorizationDeniedError) {
      refuse(res, 403, { code: "insufficient_role", error: "Only a server owner or admin can add a Computer to this server." });
      return;
    }
    if (err instanceof DeviceSessionRevokedError) {
      respondInvalidOrExpiredToken(res);
      return;
    }
    const msg = err?.message || "";
    if (msg.includes("limit reached")) {
      // The service's own sentence (machineService: "Machine limit reached (n/m on X plan). Upgrade for more.").
      refuse(res, 400, serviceMessageRefusal("machine_limit_reached", msg, "Machine limit reached for this server's plan: upgrade the plan to add more."));
    } else {
      res.status(500).json({ error: "Failed to register machine" });
    }
  }
});

// Update a machine (admin/owner only)
serverRouter.patch("/:id/machines/:machineId", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      return;
    }
    if (!await canManageComputer(getDb(), { userId: req.userId!, role: callerRole }, req.params.id, machine, "edit")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can change it." });
      return;
    }
    const { name, description } = req.body ?? {};
    const updates: { name?: string; description?: string | null } = {};
    if (name !== undefined) {
      const trimmed = typeof name === "string" ? name.trim() : "";
      // The name it already has is not checked again: a client that saves the description sends the name too, and a
      // name stored before the rule (computerName.ts) must not make that save fail. It is left as it is.
      if (trimmed !== machine.name) {
        const nameRefusal = computerNameRefusal(trimmed);
        if (nameRefusal) {
          refuse(res, 400, { code: "machine_name_invalid", error: nameRefusal });
          return;
        }
        updates.name = trimmed;
      }
    }
    if (description !== undefined) {
      if (description !== null && typeof description !== "string") {
        refuse(res, 400, { code: "machine_description_invalid", error: "Description must be a string" });
        return;
      }
      const nextDescription = typeof description === "string" ? description.trim() : null;
      if (nextDescription && nextDescription.length > 500) {
        refuse(res, 400, { code: "machine_description_invalid", error: "Description must be 500 characters or less" });
        return;
      }
      updates.description = nextDescription || null;
    }
    if (updates.name === undefined && updates.description === undefined) {
      refuse(res, 400, { code: "machine_update_empty", error: "Name or description is required" });
      return;
    }
    // Task #91: re-authorize inside the write transaction under a share lock on the caller's membership row,
    // so a concurrent removal or demotion either waits for this write or makes it fail. Member row first,
    // machine row second.
    const updated = await withActorMembershipFence(req.params.id, req.userId!, async (tx, lockedRole) => {
      const [lockedMachine] = await tx
        .select({ id: machinesTable.id, serverId: machinesTable.serverId, userId: machinesTable.userId })
        .from(machinesTable)
        .where(eq(machinesTable.id, req.params.machineId))
        .for("update");
      if (!lockedMachine || lockedMachine.serverId !== req.params.id) throw new FencedAuthorizationDeniedError("not_found");
      if (!await canManageComputer(tx, { userId: req.userId!, role: lockedRole }, req.params.id, lockedMachine, "edit")) {
        throw new FencedAuthorizationDeniedError("forbidden");
      }
      return machineService.updateMachine(req.params.machineId, updates, { executor: tx });
    });
    const io = req.app.get("io") as SocketServer | undefined;
    io?.to(`server:${req.params.id}`).emit("machine:updated", {
      serverId: req.params.id,
      machineId: req.params.machineId,
    });
    res.json(withoutMachineKeySecrets(updated));
  } catch (error) {
    if (error instanceof ServerMembershipRevokedError) {
      refuse(res, 403, { code: error.code, error: error.message });
      return;
    }
    if (error instanceof FencedAuthorizationDeniedError) {
      if (error.reason === "not_found") {
        refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      } else {
        refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can change it." });
      }
      return;
    }
    res.status(500).json({ error: "Failed to update machine" });
  }
});

// Delete a machine (admin/owner only)
serverRouter.delete("/:id/machines/:machineId", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      return;
    }
    if (!await canManageComputer(getDb(), { userId: req.userId!, role: callerRole }, req.params.id, machine, "remove")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can remove it." });
      return;
    }
    const linkedComputerIds = await getComputerLinkedMachineIds(req.params.id);
    const isComputerMachine = linkedComputerIds.has(req.params.machineId);
    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;
    if (isComputerMachine) {
      const routing = await handleMachineLocalRouting(
        req,
        res,
        req.params.machineId,
        () => agentOrchestrator.hasMachineLocally(req.params.machineId),
      );
      if (routing === "handled") return;
    }
    // Task #91: the delete is re-authorized inside the write transaction (member row first, machine row second). The machine
    // row is taken FOR UPDATE here because deleteMachine locks it FOR UPDATE again inside; a shared lock would need an upgrade.
    // Disconnecting the Computer below is a runtime effect (task #93).
    let revokedCredentialAgentIds: string[] = [];
    await withActorMembershipFence(req.params.id, req.userId!, async (tx, lockedRole) => {
      const [lockedMachine] = await tx
        .select({ id: machinesTable.id, serverId: machinesTable.serverId, userId: machinesTable.userId, name: machinesTable.name })
        .from(machinesTable)
        .where(eq(machinesTable.id, req.params.machineId))
        .for("update");
      if (!lockedMachine || lockedMachine.serverId !== req.params.id) throw new FencedAuthorizationDeniedError("not_found");
      // Read before the delete takes the attach records with it: after an adoption, the adopter, not the row's owner.
      const controllerUserId = await computerControllerUserId(tx, req.params.id, lockedMachine);
      if (!computerActorAllowed({ userId: req.userId!, role: lockedRole }, controllerUserId, "remove")) {
        throw new FencedAuthorizationDeniedError("forbidden");
      }
      ({ revokedCredentialAgentIds } = await machineService.deleteMachine(req.params.machineId, { executor: tx }));
      await recordIntegrationAuditEvent({
        serverId: req.params.id,
        eventType: "computer.removed",
        outcome: "success",
        source: "web",
        actor: { type: "human", id: req.userId! },
        // The person it is attached by (computerControllerUserId) authorized its access, as on revoke-computer-key;
        // none once its key is revoked or for a raw daemon.
        requester: controllerUserId ? { type: "human", id: controllerUserId } : null,
        target: { type: "machine", id: lockedMachine.id },
        metadata: { machineId: lockedMachine.id, machineName: lockedMachine.name, ...serverAuditContextMetadata({ actorRole: lockedRole }) },
      }, tx);
    });
    if (isComputerMachine) {
      await agentOrchestrator.disconnectMachineForUnlink(req.params.machineId);
    }
    for (const agentId of revokedCredentialAgentIds) await broadcastAgentCredentialRevocation(agentId);
    const io = req.app.get("io") as SocketServer | undefined;
    io?.to(`server:${req.params.id}`).emit("machine:updated", {
      serverId: req.params.id,
      machineId: req.params.machineId,
    });
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof ServerMembershipRevokedError) {
      refuse(res, 403, { code: err.code, error: err.message });
      return;
    }
    if (err instanceof FencedAuthorizationDeniedError) {
      if (err.reason === "not_found") {
        refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      } else {
        refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can remove it." });
      }
      return;
    }
    if (err instanceof machineService.MachineDeleteConflictError) {
      refuse(res, 409, { code: err.code, error: err.message });
      return;
    }
    sendJsonServerError(req, res, {
      error: "Failed to delete machine",
      code: "machine_delete_failed",
      logPrefix: "[Servers] Failed to delete machine",
      err,
    });
  }
});

// Revoke a Computer's key, keeping its machine (device-auth design v2 §3.1
// step 6): the live Computer key on this machine, every runner credential the
// machine minted, and their connections (computerKeyRevocation.ts). The
// machine, its agents and their history stay; the Computer reconnects only
// with a new attach. Unlike DELETE above it does not wait for the agents to be
// moved off: it is the "cut this machine off now" action, for whoever may
// remove the machine (`removeMachines`, or the person who connected it). The
// person's other Computers are untouched.
//
// Except someone else's agents, when the caller is the person who attached it
// (artin/Tenny 2026-11-04, Tenny/Warden later, #triage:d10ace06; the same rule
// as asking to delete one's account, accountDeletion/requests.ts). An admin
// removing someone else's Computer is not gated: everything on it goes
// offline and stays bound, and the owners get the `computer_detached` notice.
// For the attacher, a live agent on the machine that is not their own (they did not
// create it and it is not their personal assistant) refuses the revoke, 409
// `others_agents_on_computer` listing { id, name, owner, personalAssistant,
// ownerNotifiedAt, ownerNextNotifyAt }, until it is moved, or until the body's
// `forceAgentIds` names every one of them. Then they are unbound and stopped
// (not deleted) in the revoke's transaction, with one audit record
// (`computer.revoke_unbound_others_agents`), and each owner gets a
// `computer_detached` notice after commit. The list is read under the machine
// row lock (FOR UPDATE) the revoke holds until it commits, and a bind takes
// that row FOR SHARE first (computerAgents.ts lockMachineTakingAgents), so no
// agent lands on it in between. POST .../notify-agent-owners asks the owners
// to move them. Only this person-initiated revoke and the Computer's own
// detach (`raft-computer detach`, routes/internalComputer.ts, the same gate as
// computerAgents.ts unbindForcedOthersAgents) are gated: the device-login
// retire and revoke, the revoke link and the security cascades revoke regardless.
//
// `{ delete: true }` also removes the machine, in the same request and the
// same transaction (Delete Computer on one's own Computer, DeleteComputerDialog):
// authorized once, while its attach record is still live, so its attacher can
// finish what a separate DELETE would refuse them once the key is revoked
// (the controller is the live attacher only). Under the same locks (membership
// fence, then the machine row FOR UPDATE): the revoke, deleteMachine (409 with
// its own code, e.g. MACHINE_HAS_ASSIGNED_AGENTS, and nothing changed, while
// an agent is still on it), `computer.key_revoked`, then `computer.removed`
// naming the controller read before the revoke. Like DELETE, it runs on the
// replica holding the machine's socket, and disconnects it after commit.
class NoLiveComputerKeyError extends Error {
  constructor() {
    super("no_live_computer_key");
  }
}

serverRouter.post("/:id/machines/:machineId/revoke-computer-key", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      return;
    }
    if (!await canManageComputer(getDb(), { userId: req.userId!, role: callerRole }, req.params.id, machine, "remove")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can revoke its key." });
      return;
    }
    const body = req.body && typeof req.body === "object" ? req.body as { forceAgentIds?: unknown; delete?: unknown } : {};
    const rawForce = body.forceAgentIds;
    const forceAgentIds = rawForce === undefined ? [] : parseAgentIdList(rawForce);
    if (!forceAgentIds) {
      refuse(res, 400, { code: "invalid_force_agent_ids", error: "Raft couldn't read which agents to take off this Computer (at most 200). Reload the page and try again." });
      return;
    }
    if (body.delete !== undefined && typeof body.delete !== "boolean") {
      refuse(res, 400, { code: "invalid_input", error: "Raft couldn't read whether to remove this Computer as well. Reload the page and try again." });
      return;
    }
    const alsoDelete = body.delete === true;
    const agentOrchestratorForDelete = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    if (alsoDelete && await isManagedComputerMachine(req.params.id, machine.id)) {
      // As DELETE: on the replica that holds the machine's socket, so its disconnect below reaches it.
      const routing = await handleMachineLocalRouting(
        req,
        res,
        req.params.machineId,
        () => agentOrchestratorForDelete?.hasMachineLocally(req.params.machineId) ?? false,
      );
      if (routing === "handled") return;
    }
    const now = currentDate();
    // Re-authorized inside the write under the caller's membership share lock (task #91), then the machine row
    // FOR UPDATE (what is bound to it is read under it), then the Computer rows.
    const revoked = await withActorMembershipFence(req.params.id, req.userId!, async (tx, lockedRole) => {
      const [current] = await tx
        .select({ id: machinesTable.id, serverId: machinesTable.serverId, userId: machinesTable.userId, name: machinesTable.name })
        .from(machinesTable)
        .where(eq(machinesTable.id, req.params.machineId))
        .for("update");
      if (!current || current.serverId !== req.params.id) throw new FencedAuthorizationDeniedError("not_found");
      // The person its live Computer is attached by (after an adoption, the adopter, not the machine row's owner).
      const controllerUserId = await computerControllerUserId(tx, req.params.id, current);
      if (!computerActorAllowed({ userId: req.userId!, role: lockedRole }, controllerUserId, "remove")) {
        throw new FencedAuthorizationDeniedError("forbidden");
      }
      const live = await tx
        .select({ id: computersTable.id })
        .from(computersTable)
        .where(and(eq(computersTable.machineId, current.id), eq(computersTable.serverId, req.params.id), isNull(computersTable.revokedAt)));
      if (live.length === 0) throw new NoLiveComputerKeyError();
      // Only the person who attached it is held to its other people's agents (Tenny, Warden): an admin
      // removing someone else's Computer takes it offline with every agent still bound, as before.
      const unbound = controllerUserId === req.userId
        ? await unbindForcedOthersAgents(tx, { machineId: current.id, attacherUserId: req.userId!, forceAgentIds, now })
        : [];
      const operationId = newAuditOperationId();
      if (unbound.length > 0) {
        await recordIntegrationAuditEvent({
          serverId: req.params.id,
          eventType: "computer.revoke_unbound_others_agents",
          outcome: "success",
          source: "web",
          actor: { type: "human", id: req.userId! },
          requester: { type: "human", id: controllerUserId },
          target: { type: "machine", id: current.id },
          metadata: { agentIds: unbound.map((agent) => agent.id), machineId: current.id, ...serverAuditContextMetadata({ actorRole: lockedRole, operationId }) },
        }, tx);
      }
      const reach = { agentIds: new Set<string>(), machineIds: new Set<string>() };
      const detached: DetachedComputer[] = [];
      for (const computer of live) {
        const result = await revokeComputerKeyInTransaction(tx, {
          computerId: computer.id,
          by: { via: "web", userId: req.userId!, actorRole: lockedRole },
          now,
          operationId,
        });
        for (const agentId of result?.reach.agentIds ?? []) reach.agentIds.add(agentId);
        for (const machineId of result?.reach.machineIds ?? []) reach.machineIds.add(machineId);
        if (result?.detached) detached.push(result.detached);
      }
      let revokedCredentialAgentIds: string[] = [];
      if (alsoDelete) {
        // Authorized above, while the attach record was live; a conflict throws and rolls the revoke back too.
        ({ revokedCredentialAgentIds } = await machineService.deleteMachine(current.id, { executor: tx }));
        await recordIntegrationAuditEvent({
          serverId: req.params.id,
          eventType: "computer.removed",
          outcome: "success",
          source: "web",
          actor: { type: "human", id: req.userId! },
          requester: controllerUserId ? { type: "human", id: controllerUserId } : null,
          target: { type: "machine", id: current.id },
          metadata: { machineId: current.id, machineName: current.name, ...serverAuditContextMetadata({ actorRole: lockedRole }) },
        }, tx);
      }
      return {
        deleted: alsoDelete,
        revokedCredentialAgentIds,
        computers: live.length,
        agentIds: [...reach.agentIds],
        machineIds: [...reach.machineIds],
        detached,
        unbound: unbound.map((agent) => ({ agentId: agent.id, ownerUserId: agent.owner?.id ?? null })),
        // The name the Computers page shows (the machine's; a rename changes only it), in every notice
        // from here and in notify-agent-owners below.
        computerName: current.name,
      };
    });
    // After commit: close the revoked credentials' streams and the Computer's connection on every replica.
    await closeDeviceSessionKeys({ agentIds: revoked.agentIds, machineIds: revoked.machineIds });
    const io = req.app.get("io") as SocketServer | undefined;
    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    for (const detached of revoked.detached) {
      await noticeOwnersOfDetachedComputer(io, agentOrchestrator, { ...detached, computerName: revoked.computerName }, { actorUserId: req.userId! });
    }
    // The agents unbound by force are no longer on the machine: their owners are told here, as a detach tells them.
    for (const agent of revoked.unbound) {
      agentOrchestrator?.evictCache(agent.agentId);
      if (!agent.ownerUserId || !io || !agentOrchestrator) continue;
      await postAgentActionRequiredNotice(io, agentOrchestrator, {
        agentId: agent.agentId,
        ownerUserId: agent.ownerUserId,
        notice: { kind: "computer_detached", computerName: revoked.computerName },
      }).catch((err) => console.warn("[Servers] unbound agent notice failed", { agentId: agent.agentId, err: serializeErrorForLog(err) }));
    }
    if (revoked.deleted) {
      // DELETE's effects, in its order.
      await agentOrchestratorForDelete?.disconnectMachineForUnlink(req.params.machineId);
      for (const agentId of revoked.revokedCredentialAgentIds) await broadcastAgentCredentialRevocation(agentId);
    }
    io?.to(`server:${req.params.id}`).emit("machine:updated", {
      serverId: req.params.id,
      machineId: req.params.machineId,
    });
    res.json({
      ok: true,
      revokedComputers: revoked.computers,
      unboundAgentIds: revoked.unbound.map((agent) => agent.agentId),
      ...(revoked.deleted ? { deleted: true } : {}),
    });
  } catch (err) {
    if (err instanceof NoLiveComputerKeyError) {
      refuse(res, 409, { code: "no_live_computer_key", error: "This machine has no live Computer key to revoke" });
      return;
    }
    if (err instanceof machineService.MachineDeleteConflictError) {
      // `delete: true` only, as DELETE answers it; the revoke was rolled back with it.
      refuse(res, 409, { code: err.code, error: err.message });
      return;
    }
    if (err instanceof OthersAgentsOnComputerError) {
      // refusal-ok: top-level agents lists whose agents are in the way (the web's othersAgentsOf in othersAgentsApi.ts reads it, as from the Computer's own detach in internalComputer.ts); refuse() writes no top-level fields
      res.status(409).json({
        error: "Other people's agents run on this computer. Ask their owners to move them first, or remove them from it.",
        code: "others_agents_on_computer",
        agents: await withOwnerNotifyTimes(req.userId!, err.agents, currentDate().getTime()),
      });
      return;
    }
    if (err instanceof ServerMembershipRevokedError) {
      refuse(res, 403, { code: err.code, error: err.message });
      return;
    }
    if (err instanceof FencedAuthorizationDeniedError) {
      if (err.reason === "not_found") {
        refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      } else {
        refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can revoke its key." });
      }
      return;
    }
    sendJsonServerError(req, res, {
      error: "Failed to revoke the Computer's key",
      code: "computer_key_revoke_failed",
      logPrefix: "[Servers] Failed to revoke a Computer's key",
      err,
    });
  }
});

// Ask the owners of other people's agents on this machine to move them, so its
// Computer's key can be revoked (the 409 `others_agents_on_computer` above):
// for whoever may revoke it. A fixed system notice to each owner
// (`computer_detach_requested`, naming the computer, not the caller), once per
// caller and agent per 24 hours, shared with the account deletion's ask
// (services/accountDeletion/ownerNotices.ts). Changes no agent or machine.
//   { agentIds: string[] (1-200) } -> { notified: [{ agentId, notifiedAt }],
//     skipped: [{ agentId, reason: "not_on_your_computer" | "no_owner" | "rate_limited" | "not_delivered", nextAllowedAt? }] }
serverRouter.post("/:id/machines/:machineId/notify-agent-owners", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      return;
    }
    if (!await canManageComputer(getDb(), { userId: req.userId!, role: callerRole }, req.params.id, machine, "remove")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can ask about the agents on it." });
      return;
    }
    const agentIds = parseNotifyAgentOwnersBody(req.body);
    if (!agentIds) {
      refuse(res, 400, { code: "invalid_agent_ids", error: "Raft couldn't read which agents this asks about (1 to 200). Reload the page and try again." });
      return;
    }
    const io = req.app.get("io") as SocketServer | undefined;
    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    const blocking = (await findOthersAgentsOnMachine(getDb(), machine.id, req.userId!))
      .map((agent) => ({ ...agent, computer: { name: machine.name } }));
    res.json(await notifyAgentOwners({
      requesterId: req.userId!,
      agentIds,
      blocking,
      now: currentDate(),
      // A system notice to the agent's owner, never written as the caller.
      post: async ({ agentId, ownerUserId, computerName }) => !!io && !!agentOrchestrator
        && postAgentActionRequiredNotice(io, agentOrchestrator, { agentId, ownerUserId, notice: { kind: "computer_detach_requested", computerName } }),
    }));
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to notify the agents' owners",
      code: "notify_agent_owners_failed",
      logPrefix: "[Servers] Failed to notify a Computer's agents' owners",
      err,
    });
  }
});

// Regenerate API key for a machine (admin/owner only)
class ComputerKeyRotationUnsupportedError extends Error {
  constructor() {
    super("computer_key_rotation_unsupported");
  }
}

/**
 * Any Computer row for the machine, revoked ones included: rotate-key never gives a Computer's machine a
 * fresh sk_machine_* key (it would mint runner credentials under the same issued_by_machine_id as the
 * revoked key, and a Computer authenticates with its own key anyway). Asked once before the role check
 * and again under the fence's lock.
 */
async function machineHasAnyComputer(executor: DatabaseExecutor, machineId: string): Promise<boolean> {
  const [row] = await executor.select({ id: computersTable.id }).from(computersTable).where(eq(computersTable.machineId, machineId)).limit(1);
  return Boolean(row);
}

function refuseComputerKeyRotation(res: Response): void {
  refuse(res, 409, {
    code: "computer_key_rotation_unsupported",
    error: "This is a Computer: rotating the machine key does not affect it. To cut it off, remove the machine.",
  });
}

serverRouter.post("/:id/machines/:machineId/rotate-key", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      return;
    }
    // A Computer's key is never rotated here, for anyone (the fenced check below): say so first to whoever
    // can already see the server's Computers (viewMachines), so no one is told an owner or admin could.
    // Before step-up on purpose: no second factor is asked for an action that is always refused.
    if (actorRoleHasServerCapability(callerRole, "viewMachines") && await machineHasAnyComputer(getDb(), machine.id)) {
      refuseComputerKeyRotation(res);
      return;
    }
    if (!await canManageComputer(getDb(), { userId: req.userId!, role: callerRole }, req.params.id, machine, "rotateKey")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only a server owner or admin can replace this Computer's key." });
      return;
    }
    // Task #91: rotate under the caller's membership share lock (member row first, machine row second). The new key is
    // returned only after commit, and the auth cache is evicted only after commit.
    const webSessionFamilyId = webSessionFamilyOf(req);
    // Hands this web sign-in a new machine key: with two-step verification on,
    // it passed the second factor in the last 10 minutes (stepUpGate.ts).
    if (await refuseWithoutRecentSecondFactor(res, req.userId!, webSessionFamilyId, "machine_key_rotate")) return;
    const apiKey = await withActorMembershipFence(req.params.id, req.userId!, async (tx, lockedRole) => {
      // The person's web session is recorded on the new key and fenced live:
      // a security revoke of it discards the key (webSessionIssuedKeys.ts).
      if (webSessionFamilyId) await lockLiveSessionFamily(tx, webSessionFamilyId, req.userId!);
      const [lockedMachine] = await tx
        .select({ id: machinesTable.id, serverId: machinesTable.serverId, userId: machinesTable.userId, name: machinesTable.name })
        .from(machinesTable)
        .where(eq(machinesTable.id, req.params.machineId))
        .for("update");
      if (!lockedMachine || lockedMachine.serverId !== req.params.id) throw new FencedAuthorizationDeniedError("not_found");
      const controllerUserId = await computerControllerUserId(tx, req.params.id, lockedMachine);
      if (!computerActorAllowed({ userId: req.userId!, role: lockedRole }, controllerUserId, "rotateKey")) {
        throw new FencedAuthorizationDeniedError("forbidden");
      }
      // B15 (#infra:358ea6d0): this rotates only the legacy sk_machine_* key. A
      // Computer authenticates with its own sk_computer_* key, which this route
      // never touched, so "rotated" was reported while the machine kept connecting.
      // Refuse instead of pretending; cutting a Computer off means removing it.
      // Any Computer row, revoked ones included: a revoked Computer's machine
      // must not get a fresh sk_machine_* key, which would mint runner
      // credentials under the same issued_by_machine_id as the revoked key
      // (and blur what a per-Computer revoke reaches).
      if (await machineHasAnyComputer(tx, lockedMachine.id)) throw new ComputerKeyRotationUnsupportedError();
      const rotatedKey = await machineService.regenerateApiKey(req.params.machineId, { executor: tx, webSessionFamilyId });
      // Never the key: the event names the machine only.
      await recordIntegrationAuditEvent({
        serverId: req.params.id,
        eventType: "computer.key_rotated",
        outcome: "success",
        source: "web",
        actor: { type: "human", id: req.userId! },
        // A machine with any attach record was refused above, so this is a raw daemon: it has no controller
        // (computerControllerUserId), and the person whose key it is, its registrant, stands as the requester.
        requester: { type: "human", id: lockedMachine.userId },
        target: { type: "machine", id: lockedMachine.id },
        metadata: { machineId: lockedMachine.id, machineName: lockedMachine.name, ...serverAuditContextMetadata({ actorRole: lockedRole }) },
      }, tx);
      return rotatedKey;
    });
    machineService.clearAuthCache(req.params.machineId);
    // The old key is refused at the next handshake; close the open socket so it
    // cannot keep working until it drops on its own.
    await dropMachineConnectionEverywhere(req.params.machineId, "credential_rotated");
    res.json({ apiKey });
  } catch (error) {
    if (error instanceof DeviceSessionRevokedError) {
      respondInvalidOrExpiredToken(res);
      return;
    }
    if (error instanceof ComputerKeyRotationUnsupportedError) {
      refuseComputerKeyRotation(res);
      return;
    }
    if (error instanceof ServerMembershipRevokedError) {
      refuse(res, 403, { code: error.code, error: error.message });
      return;
    }
    if (error instanceof FencedAuthorizationDeniedError) {
      if (error.reason === "not_found") {
        refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      } else {
        refuse(res, 403, { code: "insufficient_role", error: "Only a server owner or admin can replace this Computer's key." });
      }
      return;
    }
    res.status(500).json({ error: "Failed to regenerate API key" });
  }
});

// Telemetry only: a missing or failing lookup costs the attribute, never the
// upgrade request.
function traceOsVariant(agentOrchestrator: AgentOrchestrator, machineId: string): string {
  try {
    return agentOrchestrator.getMachineOsVariant?.(machineId) ?? "";
  } catch {
    return "";
  }
}

// Remote restart / upgrade of a managed Computer (admin/owner only).
// Relays a command over the machine's live WS to the Computer service IPC
// (restart → restart-service, upgrade → upgrade-start). Only valid for a
// machine presented by a managed Computer that is currently online.
serverRouter.post("/:id/machines/:machineId/computer/:action", async (req, res) => {
  try {
    const action = req.params.action;
    if (action !== "restart" && action !== "upgrade") {
      addTraceEvent("computer.control.rejected", {
        action,
        reason: "unknown_action",
        server_id: req.params.id,
        machine_id: req.params.machineId,
      });
      refuse(res, 400, { code: "unknown_action", error: "Unknown action" });
      return;
    }
    const requestedTargetVersion = req.body?.targetVersion;
    if (
      (action === "upgrade" && (
        typeof requestedTargetVersion !== "string"
        || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(requestedTargetVersion)
      ))
      || (action === "restart" && requestedTargetVersion !== undefined)
    ) {
      refuse(res, 400, {
        code: "invalid_target_version",
        error: "Raft couldn't read the version to install. Only an upgrade takes a version; a restart doesn't.",
      });
      return;
    }
    addTraceEvent("computer.control.requested", {
      action,
      server_id: req.params.id,
      machine_id: req.params.machineId,
    });
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      addTraceEvent("computer.control.rejected", {
        action,
        reason: "server_not_found",
        server_id: req.params.id,
        machine_id: req.params.machineId,
      });
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      addTraceEvent("computer.control.rejected", {
        action,
        reason: "machine_not_found",
        server_id: req.params.id,
        machine_id: req.params.machineId,
      });
      refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      return;
    }
    if (!await canManageComputer(getDb(), { userId: req.userId!, role: callerRole }, req.params.id, machine, "control")) {
      addTraceEvent("computer.control.rejected", {
        action,
        reason: "forbidden",
        server_id: req.params.id,
        machine_id: req.params.machineId,
      });
      refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can restart or upgrade it." });
      return;
    }
    if (!await isManagedComputerMachine(req.params.id, machine.id)) {
      addTraceEvent("computer.control.rejected", {
        action,
        reason: "not_a_computer",
        server_id: req.params.id,
        machine_id: machine.id,
      });
      refuse(res, 409, { code: "not_a_computer", error: "Restart/upgrade is only available for managed Computers" });
      return;
    }
    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;

    // The control command rides the machine's live WS, which is replica-local.
    // Replay to the owning replica when this machine isn't connected here
    // (mirrors the workspace-scan route). A machine with no owning replica
    // anywhere is genuinely offline.
    const routing = await handleMachineLocalRouting(
      req,
      res,
      req.params.machineId,
      () => agentOrchestrator.hasMachineLocally(req.params.machineId),
    );
    if (routing === "handled") return;
    if (routing !== "confirmed_local") {
      addTraceEvent("computer.control.rejected", {
        action,
        reason: "computer_offline",
        server_id: req.params.id,
        machine_id: machine.id,
      });
      refuse(res, 409, { code: "computer_offline", error: "Computer is not online" });
      return;
    }
    if (action === "upgrade") {
      // Remote upgrade v2 (task #873): resolve the exact target, record one
      // request row, send the command. The machine's next reconnect is the only
      // readback.
      // The Computer said on its ready that its systemd manager refuses the
      // scope the installer needs (a system unit run as a non-root user): it
      // would refuse this upgrade right before spawning the installer, so
      // refuse it here, with its code, before anything is recorded or sent.
      // Unknown (null) refuses nothing.
      const upgradeScope = await readUpgradeScope(agentOrchestrator, machine.id);
      if (upgradeScope) {
        addTraceEvent("computer.control.rejected", {
          action,
          reason: "scope_unavailable",
          server_id: req.params.id,
          machine_id: machine.id,
          scope_reason: upgradeScope.reason,
        });
        refuse(res, 409, {
          code: "scope_unavailable",
          error: "This Computer runs as a systemd service that won't let the upgrade move out of it, so it can't be upgraded from the web. Upgrade it on the machine itself.",
        });
        return;
      }
      const sourceFact = await readComputerSourceFact(agentOrchestrator, machine.id);
      // A Computer below the built-in floor is not driven from the web (it is
      // refused at connect; its page gives the install command to re-run);
      // refuse here too so the state cannot be bypassed by a direct request.
      if (isRemoteUpgradeSupported(sourceFact?.version) !== true) {
        addTraceEvent("computer.control.rejected", {
          action,
          reason: "computer_remote_upgrade_unsupported",
          server_id: req.params.id,
          machine_id: machine.id,
          computer_version: sourceFact?.version ?? "",
        });
        refuse(res, 409, {
          code: "computer_remote_upgrade_unsupported",
          error: "This Computer version cannot be upgraded from the web. Re-run the install command from its Computer page on the machine itself: it stays the same Computer, with its agents.",
        });
        return;
      }
      const platform = normalizeComputerPlatform(machine.os);
      const decision = await computerBroadcastPolicyEvaluator(req.app)({
        source: sourceFact,
        platform,
        requestedTargetVersion,
        now: new Date(agentOrchestrator.getCurrentTimeMs()),
        serverId: req.params.id,
        serviceUnreachable: reportsServiceUnreachable(agentOrchestrator, machine.id),
        installKind: isDaemonInstallKind(machine.installKind) ? machine.installKind : null,
      });
      if (decision.reasonCode === "managed_by_desktop") {
        // Raft Desktop's bundled Computer: Desktop updates it, and the
        // standalone installer this request would drive cannot replace it.
        addTraceEvent("computer.control.rejected", {
          action,
          reason: "computer_managed_by_desktop",
          server_id: req.params.id,
          machine_id: machine.id,
        });
        // refusal-ok: top-level policy carries the upgrade policy's decision (servers.api.test.ts reads policy.reasonCode, as the not-eligible answer below has it); refuse() writes no top-level fields
        res.status(409).json({
          error: "Raft Desktop keeps this Computer up to date; it can't be upgraded from the web.",
          code: "computer_managed_by_desktop",
          policy: projectComputerBroadcastPolicyDecision(decision),
        });
        return;
      }
      if (decision.reasonCode === "platform_held") {
        // An operator paused web upgrades for this OS
        // (remote_computer_upgrade_hold_<os>). The list already shows no
        // Upgrade for it; this answers a stale page or a direct request.
        addTraceEvent("computer.control.rejected", {
          action,
          reason: COMPUTER_UPGRADE_PAUSED_FOR_PLATFORM_CODE,
          server_id: req.params.id,
          machine_id: machine.id,
          policy_reason_code: decision.reasonCode,
          ...(platform ? { computer_platform: platform.os } : {}),
        });
        refuse(res, 409, {
          code: COMPUTER_UPGRADE_PAUSED_FOR_PLATFORM_CODE,
          error: "Upgrades for this operating system are paused while we investigate a problem. Your Computer keeps working on its current version.",
        });
        return;
      }
      if (decision.eligibility !== "eligible" || !decision.targetVersion) {
        // The policy's own reason and target, as the response body has them, so
        // a refused upgrade says why on its trace (#proj-o11y:#29).
        addTraceEvent("computer.control.rejected", {
          action,
          reason: "computer_broadcast_not_eligible",
          server_id: req.params.id,
          machine_id: machine.id,
          policy_reason_code: decision.reasonCode,
          policy_eligibility: decision.eligibility,
          ...(decision.targetVersion ? { policy_target_version: decision.targetVersion } : {}),
          ...(machine.computerVersion ? { computer_version: machine.computerVersion } : {}),
        });
        res.status(decision.reasonCode === "hands_unavailable" ? 503 : 409).json({
          error: "This Computer source is not eligible for an upgrade right now.",
          code: "computer_broadcast_not_eligible",
          policy: projectComputerBroadcastPolicyDecision(decision),
        });
        return;
      }
      // Reconciler step 13: a Computer that can drain waits for its agents
      // first; the request's deadline grows by that wait.
      const drainMs = await agentOrchestrator.computerUpgradeDrainMs(machine.id);
      const { row, created } = await createComputerUpgradeRequest({
        serverId: req.params.id,
        machineId: machine.id,
        targetVersion: decision.targetVersion,
        requestedByUserId: req.userId!,
        now: new Date(agentOrchestrator.getCurrentTimeMs()),
        deadlineMs: computerUpgradeRequestDeadlineMs(drainMs),
      });
      if (created) {
        const { sent } = await agentOrchestrator.sendComputerUpgrade(machine.id, row.targetVersion, row.id, { drainMs });
        if (!sent) {
          const failed = await failUndeliveredComputerUpgradeRequest(row.id, new Date(agentOrchestrator.getCurrentTimeMs()));
          recordTraceEvent("server.computer.upgrade_request.undelivered", {
            ...(failed ? computerUpgradeRequestTraceAttrs(failed) : { request_id: row.id, server_id: req.params.id, machine_id: machine.id, reason_code: "" }),
            source_version: sourceFact?.version ?? "",
          });
          refuse(res, 409, { code: "computer_offline", error: "Computer is not online" });
          return;
        }
      }
      addTraceEvent("upgrade_request.recorded", {
        request_id: row.id,
        server_id: req.params.id,
        machine_id: machine.id,
        target_version: row.targetVersion,
        source_version: sourceFact?.version ?? "",
        drain_ms: drainMs ?? 0,
        platform: platform ? `${platform.os}-${platform.architecture}` : "",
        os_variant: traceOsVariant(agentOrchestrator, machine.id),
        created,
      });
      res.status(created ? 201 : 200).json({ upgradeRequest: projectComputerUpgradeRequest(row) });
      return;
    }
    // Minimum supported Computer is the next release (xxchan 09-22): no
    // version floors or historical-ingress remaps remain here.
    const dispatchTargetVersion = (await readComputerSourceFact(agentOrchestrator, machine.id))?.version ?? null;
    if (!dispatchTargetVersion) {
      addTraceEvent("computer.control.rejected", {
        action,
        reason: "computer_control_unsupported",
        server_id: req.params.id,
        machine_id: machine.id,
      });
      refuse(res, 409, {
        code: "computer_control_unsupported",
        error: "Raft couldn't verify the Computer version. Reconnect the Computer, then try again.",
      });
      return;
    }
    const dispatchAction = action;
    const supervisorCapable = agentOrchestrator.hasMachineCapability(
      machine.id,
      COMPUTER_CAPABILITY_SUPERVISOR_MUTATIONS,
    );
    const dispatchAdapter = supervisorCapable ? "supervisor-v1" : "runner-first-hop-v1";
    // Task #91: the operation + dispatch admission is re-authorized inside the write transaction (member row first, machine
    // row second, FOR SHARE: admission never updates the machine row). Sending the command and marking it sent below are the
    // runtime effect and its bookkeeping (task #93).
    const connectionEpochBefore = agentOrchestrator.getMachineConnectionEpoch?.(machine.id) ?? null;
    const operation = await withActorMembershipFence(req.params.id, req.userId!, async (tx, lockedRole) => {
      const [lockedMachine] = await tx
        .select({ id: machinesTable.id, serverId: machinesTable.serverId, userId: machinesTable.userId })
        .from(machinesTable)
        .where(eq(machinesTable.id, machine.id))
        .for("share");
      if (!lockedMachine || lockedMachine.serverId !== req.params.id) throw new FencedAuthorizationDeniedError("not_found");
      if (!await canManageComputer(tx, { userId: req.userId!, role: lockedRole }, req.params.id, lockedMachine, "control")) {
        throw new FencedAuthorizationDeniedError("forbidden");
      }
      return createUserComputerLifecycleOperation({
        serverId: req.params.id,
        machineId: machine.id,
        actorUserId: req.userId!,
        action,
        dispatchMode: "server",
        connectionEpochBefore,
        targetVersion: dispatchTargetVersion,
        dispatch: {
          action: dispatchAction,
          targetVersion: dispatchTargetVersion,
          adapter: dispatchAdapter,
        },
      }, { executor: tx });
    });
    if (!operation?.dispatch) {
      refuse(res, 409, {
        code: "computer_operation_in_progress",
        error: "Another Computer lifecycle operation is already in progress for this machine",
      });
      return;
    }
    addTraceEvent("operation.intent.recorded", {
      operation_id: operation.operationId,
      dispatch_operation_id: operation.dispatch.operationId,
      action,
      server_id: req.params.id,
      machine_id: machine.id,
      dispatch_mode: "server",
    });
    const { sent, requestId } = await agentOrchestrator.sendComputerControl(
      machine.id,
      operation.dispatch.action,
      operation.dispatch.operationId,
    );
    if (!sent) {
      addTraceEvent("operation.command.deferred", {
        operation_id: operation.operationId,
        dispatch_operation_id: operation.dispatch.operationId,
        action: operation.dispatch.action,
        reason: "connection_changed_before_send",
        server_id: req.params.id,
        machine_id: machine.id,
        request_id: requestId,
      });
      res.status(202).json({ ok: true, action, requestId, queued: true });
      return;
    }
    await markComputerLifecycleCommandSent(operation.dispatch.operationId);
    addTraceEvent("computer.control.sent", {
      action: operation.dispatch.action,
      user_action: action,
      server_id: req.params.id,
      machine_id: machine.id,
      request_id: requestId,
      computer_version: dispatchTargetVersion,
    });
    addTraceEvent("operation.command.sent", {
      operation_id: operation.operationId,
      dispatch_operation_id: operation.dispatch.operationId,
      action: operation.dispatch.action,
      server_id: req.params.id,
      machine_id: machine.id,
      request_id: requestId,
      computer_version: dispatchTargetVersion,
    });
    res.json({ ok: true, action, requestId, operationId: operation.operationId });
  } catch (error) {
    if (error instanceof ServerMembershipRevokedError) {
      refuse(res, 403, { code: error.code, error: error.message });
      return;
    }
    if (error instanceof FencedAuthorizationDeniedError) {
      if (error.reason === "not_found") {
        refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      } else {
        refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can restart or upgrade it." });
      }
      return;
    }
    addTraceEvent("computer.control.failed", {
      action: req.params.action,
      server_id: req.params.id,
      machine_id: req.params.machineId,
      error_class: errorClassOf(error),
    });
    res.status(500).json({ error: "Failed to relay Computer control command" });
  }
});

serverRouter.post("/:id/machines/:machineId/computer-lifecycle-operations", async (req, res) => {
  const action = req.body?.action;
  const operationId = req.body?.operationId;
  const parentOperationId = req.body?.parentOperationId;
  let targetVersion = req.body?.targetVersion;
  const completionMode = req.body?.completionMode;
  if (typeof action !== "string" || !LOCAL_COMPUTER_LIFECYCLE_ACTIONS.has(action as "start" | "stop" | "restart" | "upgrade")) {
    refuse(res, 400, { code: "unknown_action", error: "Unknown Computer lifecycle action" });
    return;
  }
  if (typeof operationId !== "string" || !UUID_RE.test(operationId)) {
    refuse(res, 400, { code: "invalid_operation_id", error: "Raft couldn't tell which operation this request belongs to." });
    return;
  }
  if (typeof parentOperationId !== "string" || !UUID_RE.test(parentOperationId)) {
    refuse(res, 400, { code: "invalid_parent_operation_id", error: "Raft couldn't tell which operation this request belongs to." });
    return;
  }
  if ((action === "upgrade" && targetVersion !== undefined && (typeof targetVersion !== "string"
    || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(targetVersion)))
    || (action !== "upgrade" && targetVersion !== undefined)) {
    refuse(res, 400, { code: "invalid_target_version", error: "Only an upgrade takes a version to install, and it must be one Raft can read." });
    return;
  }
  if (completionMode !== undefined && (action !== "upgrade" || completionMode !== "legacy_k_promoted")) {
    refuse(res, 400, { code: "invalid_completion_mode", error: "Unknown Computer lifecycle completion mode" });
    return;
  }
  const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
  if (!callerRole) {
    refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
    return;
  }
  const machine = await machineService.getMachine(asMachineId(req.params.machineId));
  if (!machine || machine.serverId !== req.params.id) {
    refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
    return;
  }
  if (!await canManageComputer(getDb(), { userId: req.userId!, role: callerRole }, req.params.id, machine, "control")) {
    refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can start, stop, restart or upgrade it." });
    return;
  }
  const orchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;
  const routing = await handleMachineLocalRouting(
    req,
    res,
    machine.id,
    () => orchestrator.hasMachineLocally(machine.id),
  );
  if (routing === "handled") return;
  const connectionEpoch = routing === "confirmed_local"
    ? orchestrator.getMachineConnectionEpoch?.(machine.id) ?? null
    : null;
  if (action === "start" && connectionEpoch) {
    refuse(res, 409, { code: "computer_already_online", error: "Computer is already online" });
    return;
  }
  if (action !== "start" && !connectionEpoch) {
    refuse(res, 409, { code: "computer_offline", error: "Computer is not online" });
    return;
  }
  if (action === "upgrade" && targetVersion === undefined) {
    // An operation's recorded target is immutable. Replays must not depend on
    // today's alpha selection or Hands availability. Authenticate and route the
    // caller first, and do not adopt another actor's or parent's operation.
    const [existing] = await getDb().select().from(computerLifecycleOperations)
      .where(eq(computerLifecycleOperations.id, operationId)).limit(1);
    if (existing) {
      if (existing.serverId !== req.params.id || existing.machineId !== machine.id
        || existing.actorUserId !== req.userId || existing.parentOperationId !== parentOperationId
        || existing.action !== action || existing.dispatchMode !== "local" || !existing.targetVersion) {
        refuse(res, 409, { code: "computer_lifecycle_operation_conflict", error: "Operation identity does not match" });
        return;
      }
      targetVersion = existing.targetVersion;
    }
  }
  if (action === "upgrade" && targetVersion === undefined) {
    const decision = await computerBroadcastPolicyEvaluator(req.app)({
      source: await readComputerSourceFact(orchestrator, machine.id),
      platform: normalizeComputerPlatform(machine.os),
      now: new Date(orchestrator.getCurrentTimeMs()),
      serverId: req.params.id,
      serviceUnreachable: reportsServiceUnreachable(orchestrator, machine.id),
    });
    if (decision.eligibility !== "eligible" || !decision.targetVersion) {
      res.status(decision.reasonCode === "hands_unavailable" ? 503 : 409).json({
        error: "Hands could not select a newer alpha release for this Computer.",
        code: "computer_upgrade_unavailable",
        policy: projectComputerBroadcastPolicyDecision(decision),
      });
      return;
    }
    targetVersion = decision.targetVersion;
  }
  // `dispatchMode=local` is the established lifecycle name for an explicit,
  // user-authenticated per-machine operation; it is not a claim about network
  // locality. The machine's controller and roles with `controlComputers` may perform
  // this deliberate manual override. The Computer caller has already resolved
  // its exact target through Hands, or the Server resolved alpha above for
  // an older caller that omitted the target. The legacy completion path still needs a live
  // source readback because it is adopting an upgrade that K already completed.
  const source = completionMode === "legacy_k_promoted"
    ? await readComputerSourceFact(orchestrator, machine.id)
    : null;
  if (completionMode === "legacy_k_promoted") {
    if (!source) {
      refuse(res, 409, {
        code: "computer_lifecycle_completion_ready_pending",
        error: "The live Computer ready attestation is not visible yet.",
      });
      return;
    }
    if (typeof targetVersion !== "string"
      || source.version !== targetVersion
      || source.provenance !== "owner_connection"
      || typeof source.observedAt !== "string") {
      refuse(res, 409, {
        code: "computer_lifecycle_completion_target_mismatch",
        error: "The live Computer does not attest this completed target.",
      });
      return;
    }
  }
  const legacyCompletionIdentity = completionMode === "legacy_k_promoted"
    ? {
        completionMode,
        connectionEpoch,
        sourceVersion: source!.version,
        sourceObservedAt: source!.observedAt,
        sourceProvenance: source!.provenance,
      }
    : null;
  // Task #91: the operation admission is re-authorized inside the write transaction (member row first, machine row second,
  // FOR SHARE). This handler has no outer try/catch, so only fence denials are mapped here; anything else still propagates.
  let operation: Awaited<ReturnType<typeof createUserComputerLifecycleOperation>>;
  try {
    operation = await withActorMembershipFence(req.params.id, req.userId!, async (tx, lockedRole) => {
      const [lockedMachine] = await tx
        .select({ id: machinesTable.id, serverId: machinesTable.serverId, userId: machinesTable.userId })
        .from(machinesTable)
        .where(eq(machinesTable.id, machine.id))
        .for("share");
      if (!lockedMachine || lockedMachine.serverId !== req.params.id) throw new FencedAuthorizationDeniedError("not_found");
      if (!await canManageComputer(tx, { userId: req.userId!, role: lockedRole }, req.params.id, lockedMachine, "control")) {
        throw new FencedAuthorizationDeniedError("forbidden");
      }
      return createUserComputerLifecycleOperation({
    operationId,
    parentOperationId,
    serverId: req.params.id,
    machineId: machine.id,
    actorUserId: req.userId!,
    action: action as "start" | "stop" | "restart" | "upgrade",
    dispatchMode: "local",
    connectionEpochBefore: connectionEpoch,
    ...(action === "upgrade"
      ? {
          targetVersion: targetVersion as string,
          ...(legacyCompletionIdentity
            ? { broadcastPolicyDecision: legacyCompletionIdentity }
            : {}),
        }
      : {}),
      }, { executor: tx });
    });
  } catch (error) {
    if (error instanceof ServerMembershipRevokedError) {
      refuse(res, 403, { code: error.code, error: error.message });
      return;
    }
    if (error instanceof FencedAuthorizationDeniedError) {
      if (error.reason === "not_found") {
        refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      } else {
        refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can start, stop, restart or upgrade it." });
      }
      return;
    }
    throw error;
  }
  if (!operation) {
    refuse(res, 409, { code: "not_a_computer", error: "Lifecycle operations are only available for managed Computers" });
    return;
  }
  addTraceEvent("operation.intent.recorded", {
    operation_id: operation.operationId,
    action,
    server_id: req.params.id,
    machine_id: machine.id,
    dispatch_mode: "local",
  });
  res.status(201).json({
    ...operation,
    action,
    ...(action === "upgrade" ? { targetVersion } : {}),
  });
});

// Scan workspace directories on a machine (admin/owner only)
serverRouter.get("/:id/machines/:machineId/workspaces", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      return;
    }
    if (!await canManageComputer(getDb(), { userId: req.userId!, role: callerRole }, req.params.id, machine, "edit")) {
      refuse(res, 403, { code: "insufficient_role", error: "You do not have permission to view machine workspaces" });
      return;
    }

    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;

    const routing = await handleMachineLocalRouting(
      req,
      res,
      req.params.machineId,
      () => agentOrchestrator.hasMachineLocally(req.params.machineId),
    );
    if (routing === "handled") return;
    if (routing !== "confirmed_local") {
      sendMachineAffinityUnavailable(res, req.params.machineId, routing);
      return;
    }

    // `?refresh=1`: a person asked, so not the Computer's cached answer.
    const directories = await agentOrchestrator.scanMachineWorkspaces(req.params.machineId, { refresh: req.query.refresh === "1" });

    // The daemon lists every workspace under the Computer's shared data root, and a
    // Computer attached to several servers holds each server's agents there side by
    // side under one `machines` row per server. Directory names are agent ids, so
    // this server's own agent records -- live or soft-deleted -- are the only proof
    // of ownership available. Anything else is another tenant's workspace or one
    // this server cannot account for, and is not reported: labelling it "orphan"
    // invited exactly the cross-server deletion the delete route now refuses.
    // A personal assistant is found only by its owner (agentFindableBy), so its
    // workspace is not this caller's to see unless they own it.
    const ownAgents = (await agentService.listAgents(req.params.id, true))
      .filter((agent) => isAgentFindableBy({ userId: req.userId! }, agent));
    const agentMap = new Map(ownAgents.map((a) => [a.id, a]));

    const enriched = directories.flatMap((dir) => {
      const agent = agentMap.get(dir.directoryName);
      if (!agent) return [];
      const status: "active" | "stopped" | "deleted" = agent.deletedAt
        ? "deleted"
        : agent.status === "inactive" ? "stopped" : "active";
      return [{
        ...dir,
        status,
        agentName: agent.displayName || agent.name || null,
        agentStatus: agent.status,
      }];
    });

    res.json(enriched);
  } catch (err: any) {
    sendJsonServerError(req, res, {
      error: "Failed to scan workspaces",
      code: "machine_workspace_scan_failed",
      logPrefix: "[Servers] Failed to scan machine workspaces",
      err,
    });
  }
});

// The runtimes this server offers, for clients that must not bundle the catalog
// (docs/contracts/server-runtime-catalog.md). Any member may read it: it names
// runtimes, not anything about a Computer.
serverRouter.get("/:id/runtimes", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const policy = await resolveRuntimeAdmissionPolicy({ serverId: req.params.id, userId: req.userId! });
    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    const hostRoutes = typeof agentOrchestrator?.resolveServerDefaultHostRoutes === "function"
      ? await agentOrchestrator.resolveServerDefaultHostRoutes(req.params.id, RUNTIMES.map((runtime) => runtime.id))
      : undefined;
    res.json(projectServerRuntimeCatalog(policy, hostRoutes));
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to load runtimes",
      logPrefix: "[Servers] runtime catalog error:",
      err,
    });
  }
});

// Project raw Computer capabilities through this server's new-agent admission policy.
serverRouter.get("/:id/machines/:machineId/runtime-options", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, COMPUTER_NOT_FOUND_REFUSAL);
      return;
    }
    if (!await canManageComputer(getDb(), { userId: req.userId!, role: callerRole }, req.params.id, machine, "edit")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can see the runtimes on it." });
      return;
    }
    // The same function answers an agent's `raft server runtimes` (services/createAgentChoices.ts).
    res.json({
      context: "new_agent",
      machineId: machine.id,
      options: await newAgentRuntimeOptionsForMachine({
        serverId: req.params.id,
        machine,
        policy: await resolveRuntimeAdmissionPolicy({ serverId: req.params.id, userId: req.userId! }),
        projection: runtimeOptionProjectionFromHeaders(req.headers),
        agentOrchestrator: req.app.get("agentOrchestrator") as AgentOrchestrator | undefined,
      }),
    });
  } catch {
    res.status(500).json({ error: "Failed to load runtime options" });
  }
});

/**
 * A provider this Computer's daemon does not read (Antigravity on a Computer
 * without DAEMON_CAPABILITY_RUNTIME_ACCOUNT_USAGE_ANTIGRAVITY): the web shows
 * no usage for it there, never "needs attention". Offline: the cache answers.
 */
async function runtimeAccountUsageUnsupported(app: { get(name: string): unknown }, machineId: string, provider: RuntimeAccountUsageProvider): Promise<boolean> {
  if (runtimeAccountUsageReadableWith(provider, [])) return false;
  const agentOrchestrator = app.get("agentOrchestrator") as AgentOrchestrator | undefined;
  return await agentOrchestrator?.runtimeAccountUsageReadable(machineId, provider) === "unsupported";
}

/**
 * Whether a Computer's daemon refuses background `stale_or_missing` refreshes
 * for `provider` (Antigravity on 1.25.19 / 1.48.0 Computers that lack
 * `DAEMON_CAPABILITY_RUNTIME_ACCOUNT_USAGE_ANTIGRAVITY_AUTO`): skip before
 * acquiring cooldown so manual checks still succeed immediately (#oar-raft:#93).
 */
async function runtimeAccountUsageAutoRefreshUnsupported(app: { get(name: string): unknown }, machineId: string, provider: RuntimeAccountUsageProvider): Promise<boolean> {
  if (runtimeAccountUsageAutoRefreshableWith(provider, [])) return false;
  const agentOrchestrator = app.get("agentOrchestrator") as AgentOrchestrator | undefined;
  return await agentOrchestrator?.runtimeAccountUsageAutoRefreshable?.(machineId, provider) === "unsupported";
}

// Private runtime-account usage cache. The attaching human and current server
// admins may inspect the normalized summary; ordinary members remain excluded.
// Provider credentials and raw responses never enter this cache. Account
// identity may cross this boundary only as the schema-validated masked label.
serverRouter.get("/:id/machines/:machineId/runtime-account-usage/:provider", async (req, res) => {
  try {
    if (!isRuntimeAccountUsageProvider(req.params.provider)) {
      refuse(res, 404, { code: "provider_not_found", error: "Runtime account usage provider not found" });
      return;
    }
    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, COMPUTER_NOT_FOUND_REFUSAL);
      return;
    }
    if (!await canInspectRuntimeAccountUsage(req.params.id, machine.id, req.userId!)) {
      refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can see the usage of its runtime accounts." });
      return;
    }

    res.setHeader("Cache-Control", "private, no-store");
    if (await runtimeAccountUsageUnsupported(req.app, machine.id, req.params.provider)) {
      res.json({ state: "unsupported", snapshot: null });
      return;
    }
    const result = await runtimeAccountUsageCacheService.read(machine.id, req.params.provider);
    if (result.state === "missing") {
      res.json(result);
      return;
    }
    // Window scopes only to a client that declares it reads them
    // (RUNTIME_USAGE_WINDOW_SCOPE_CLIENT_CAPABILITY): older web bundles parse
    // snapshots strictly. No agent the viewer may not find (a personal
    // assistant's own account folder).
    res.json({ ...result, snapshot: await runtimeAccountUsageSnapshotForViewer(result.snapshot, req.header(RAFT_CLIENT_CAPABILITIES_HEADER), req.userId!) });
  } catch {
    res.status(500).json({ error: "Failed to load runtime account usage" });
  }
});

serverRouter.post("/:id/machines/:machineId/runtime-account-usage/:provider/refresh", async (req, res) => {
  // Set while this request holds the refresh cooldown and no data has come
  // back (cleared once a reply arrives or a background refresh is sent): a
  // refresh that fails before then gives it back so the caller's retry is not
  // a cooldown. Best effort: a failed release only leaves it to expire.
  let releaseHeldCooldown: (() => Promise<void>) | null = null;
  try {
    if (!isRuntimeAccountUsageProvider(req.params.provider)) {
      refuse(res, 404, { code: "provider_not_found", error: "Runtime account usage provider not found" });
      return;
    }
    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, COMPUTER_NOT_FOUND_REFUSAL);
      return;
    }
    if (!await canInspectRuntimeAccountUsage(req.params.id, machine.id, req.userId!)) {
      refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can refresh the usage of its runtime accounts." });
      return;
    }

    if (await runtimeAccountUsageUnsupported(req.app, machine.id, req.params.provider)) {
      res.status(202).json({ accepted: false, state: "unsupported" });
      return;
    }
    const reason = req.body?.reason === "stale_or_missing" ? "stale_or_missing" : "manual";
    if (reason !== "manual" && await runtimeAccountUsageAutoRefreshUnsupported(req.app, machine.id, req.params.provider)) {
      res.status(202).json({ accepted: false, state: "unsupported" });
      return;
    }
    const cooldownToken = await runtimeAccountUsageCacheService.tryAcquireRefresh(machine.id, req.params.provider);
    if (!cooldownToken) {
      res.status(202).json({ accepted: false, state: "cooldown" });
      return;
    }
    const releaseCooldown = () =>
      runtimeAccountUsageCacheService.releaseRefresh(machine.id, req.params.provider, cooldownToken).catch(() => {});
    releaseHeldCooldown = releaseCooldown;
    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;
    if (reason !== "manual") {
      // Background-triggered refreshes stay fire-and-forget: the snapshot
      // arrives through the normal push path and lands in the cache.
      const sent = await agentOrchestrator.requestRuntimeAccountUsageRefresh(
        machine.id,
        req.params.provider,
        reason,
      );
      if (sent) releaseHeldCooldown = null;
      else await releaseCooldown();
      res.status(202).json({
        accepted: sent,
        state: sent ? "requested" : "computer_offline",
      });
      return;
    }
    // Manual refreshes wait for the computer's correlated snapshot through the
    // machine response relay, so the caller renders the fresh value in place
    // instead of polling. The cache write happens once, in the orchestrator's
    // inbound switch, before the relay resolves this request.
    try {
      const reply = await agentOrchestrator.requestRuntimeAccountUsageRefreshAndAwait(
        machine.id,
        req.params.provider,
      );
      // A reply arrived (and is cached): the cooldown stays even if answering fails.
      releaseHeldCooldown = null;
      // The reply is the computer's own payload: return it only in the shape
      // the read path guarantees, so one malformed snapshot (e.g. `windows`
      // not an array) cannot reach clients that render it as-is.
      const parsed = safeParseRuntimeAccountUsageSnapshot(reply.snapshot);
      res.status(200).json({
        accepted: true,
        state: "fresh",
        snapshot: parsed.success ? await runtimeAccountUsageSnapshotForViewer(parsed.data, req.header(RAFT_CLIENT_CAPABILITIES_HEADER), req.userId!) : null,
      });
    } catch (error) {
      if (error instanceof RouteFailureError && error.subkind === "daemon_timeout") {
        await releaseCooldown();
        res.status(200).json({ accepted: true, state: "timeout" });
        return;
      }
      if (error instanceof RouteFailureError && error.subkind === "daemon_offline") {
        await releaseCooldown();
        res.status(202).json({ accepted: false, state: "computer_offline" });
        return;
      }
      throw error;
    }
  } catch {
    await releaseHeldCooldown?.();
    res.status(500).json({ error: "Failed to refresh runtime account usage" });
  }
});

// task #17: runtime account login / logout from the web.
mountRuntimeAuthRoutes(serverRouter);
// Computer owner v1 (#wg-rbac:#32): who Raft records as a Computer's owner.
mountComputerOwnerRoutes(serverRouter, { buildMachineList });
mountComputerWorkerRuntimesRoutes(serverRouter, { buildMachineList });
mountComputerHandoverRoutes(serverRouter);
// `raft proc` jobs on the Computer page and a person's Stop of one (docs/contracts/proc-jobs.md).
mountComputerProcJobsRoutes(serverRouter);
// "On this computer" checks: the last report and a refresh (docs/contracts/computer-checks.md).
mountComputerChecksRoutes(serverRouter);

// Runtime form v1 (`.../runtime-form-definitions/...`) is retired
// (#wg-runtime-form:#20, 2026-11-18): its routes stay registered so the old
// app builds that still call them get an update-the-app message instead of a
// generic 404. Same server-membership check as the v2 routes.
const handleRetiredRuntimeFormV1: RequestHandler<{ id: string }> = async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    refuse(res, 410, {
      code: "runtime_form_v1_retired",
      error: "This version of the app no longer supports creating or editing agents. Please update the app.",
    });
  } catch {
    res.status(500).json({ error: "Failed to load runtime form definition" });
  }
};
serverRouter.get("/:id/machines/:machineId/runtime-form-definitions/:runtimeId", handleRetiredRuntimeFormV1);
serverRouter.get(
  "/:id/machines/:machineId/runtime-form-definitions/:runtimeId/option-sources/:sourceId",
  handleRetiredRuntimeFormV1,
);

// Runtime form definitions (served at `/runtime-forms/v2/:runtimeId` for v3
// clients advertising `clientCapabilities=runtime_form.v3`; requests without
// `runtime_form.v3` are retired and answer 410 `runtime_form_v2_retired`,
// #wg-runtime-form:#20).
const handleRuntimeFormDefinition: RequestHandler<{ id: string; machineId: string; runtimeId: string }> = async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, COMPUTER_NOT_FOUND_REFUSAL);
      return;
    }
    if (!await canManageComputer(getDb(), { userId: req.userId!, role: callerRole }, req.params.id, machine, "edit")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can choose runtime settings on it." });
      return;
    }
    // Advertised client capabilities (`?clientCapabilities=`): protocol v2 wire
    // reads (without `runtime_form.v3`) are retired (#wg-runtime-form:#20).
    const clientCapabilities = parseRuntimeFormV2ClientCapabilities(req.query[RUNTIME_FORM_V2_CLIENT_CAPABILITIES_QUERY]);
    if (!isRuntimeFormV3Request(clientCapabilities)) {
      refuse(res, 410, RUNTIME_FORM_V2_RETIRED_REFUSAL);
      return;
    }
    const v2 = runtimeFormV2Entry(req.params.runtimeId);
    if (!v2) {
      // refusal-ok: top-level issues carries the reason (unknown_form_runtime at /runtimeId), the runtime form protocol's issue shape; refuse() writes no top-level fields
      res.status(404).json({
        error: "Runtime form definition not found",
        issues: [{ code: "unknown_form_runtime", pointer: "/runtimeId" }],
      });
      return;
    }
    const projectionIssues = v2.validateProjection();
    if (projectionIssues.length > 0) {
      res.status(500).json({ error: "Runtime form projection drift", issues: projectionIssues });
      return;
    }
    // Copy follows the request language.
    const locale = runtimeFormCopyLocale(req.get("accept-language"));
    setRuntimeFormCopyHeaders(res, locale);
    let definition = v2.buildForm();
    if (req.params.runtimeId === "builtin") {
      // task #10: the limit fields show for a preset provider only for a
      // client that renders its typed id AND on a Computer that runs one;
      // otherwise such a provider is served list-only and limit-free, as before.
      // Same probe and cache as the model source the client loads next.
      const typed = await builtInTypedModelProvidersFor({ req, res, machine, clientCapabilities });
      if (typed === "handled") return;
      definition = withBuiltInModelLimitVisibility(definition, typed.presets);
    }
    if (req.params.runtimeId === "codex") {
      const models = await codexSpeedModelsFor({ req, res, machine });
      if (models === "handled") return;
      definition = withCodexSpeedVisibility(definition, models);
      // #oar-raft:#117: the copy for levels Raft has none for, from the same live list.
      definition = withPassthroughReasoningEffortCopy(definition, "codex", models);
      // Task #113: the Access field only where codex_access_v0 is on for this server.
      definition = withCodexAccessVisibility(definition, await codexAccessEnabled(req.params.id, { cached: true }));
    }
    definition = await serveRuntimeFormV3(definition, {
      runtimeId: req.params.runtimeId,
      clientCapabilities,
    });
    res.json(localizeRuntimeFormV2(definition, locale));
  } catch {
    res.status(500).json({ error: "Failed to load runtime form definition" });
  }
};
serverRouter.get("/:id/machines/:machineId/runtime-forms/v2/:runtimeId", handleRuntimeFormDefinition);

const handleRuntimeFormOptionSource: RequestHandler<{ id: string; machineId: string; runtimeId: string; sourceId: string }> = async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, COMPUTER_NOT_FOUND_REFUSAL);
      return;
    }
    if (!await canManageComputer(getDb(), { userId: req.userId!, role: callerRole }, req.params.id, machine, "edit")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can choose runtime settings on it." });
      return;
    }
    setRequestTraceComputerTarget(res, {
      machineId: machine.id,
      computerVersion: machine.computerVersion,
      daemonVersion: machine.daemonVersion,
      runtime: req.params.runtimeId,
      sourceId: req.params.sourceId,
    });
    // Advertised client capabilities (`?clientCapabilities=`): protocol v2 wire
    // reads (without `runtime_form.v3`) are retired (#wg-runtime-form:#20).
    const clientCapabilities = parseRuntimeFormV2ClientCapabilities(req.query[RUNTIME_FORM_V2_CLIENT_CAPABILITIES_QUERY]);
    if (!isRuntimeFormV3Request(clientCapabilities)) {
      refuse(res, 410, RUNTIME_FORM_V2_RETIRED_REFUSAL);
      return;
    }
    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;
    // Definition.revision echoed back (`?formRevision=`): the form-consistency
    // gate in resolveCreateFormOptionSource.
    const formRevision = typeof req.query.formRevision === "string" && req.query.formRevision
      ? req.query.formRevision
      : undefined;
    // Bounded to the replay budget: the Computer's answer, its last good one
    // (stale) or a timeout; a failed replay answers from the shared cache.
    const computerProbe = createBoundedRuntimeFormProbe({
      machine,
      probes: computerProbeCacheFor(req.app),
      orchestrator: agentOrchestrator,
      route: () => handleMachineLocalProbeRouting(
        req,
        res,
        req.params.machineId,
        () => agentOrchestrator.hasMachineLocally(req.params.machineId),
      ),
    });
    // The same function answers an agent's `raft server runtimes` (services/createAgentChoices.ts).
    const result = await resolveCreateFormOptionSource({
      runtimeId: req.params.runtimeId,
      sourceId: req.params.sourceId,
      machine,
      formRevision,
      clientCapabilities,
      // A client's retry of a non-live source (`option_source.status`).
      refresh: req.query.refresh === "1",
      probe: computerProbe,
    });
    if (result.kind === "handled") return;
    if (result.kind === "unknown_runtime") {
      // refusal-ok: top-level issues carries the reason (unknown_form_runtime at /runtimeId, unknown_option_source at /sourceId), the runtime form protocol's issue shape; refuse() writes no top-level fields
      res.status(404).json({
        error: "Runtime form option source not found",
        issues: [{ code: "unknown_form_runtime", pointer: "/runtimeId" }],
      });
      return;
    }
    const replayFailure = computerProbe.replayFailure();
    // Still visible in traces although the answer is a 200.
    if (replayFailure) setRequestTraceErrorCode(res, machineLocalReplayFailureCode(replayFailure));
    const probeFreshness = computerProbe.freshness();
    if (probeFreshness) setRequestTraceComputerProbeState(res, probeFreshness.state);
    if (result.kind === "revision_stale") {
      // refusal-ok: the runtime form protocol's stale-revision answer (recovery: refetch_form), unchanged from before the move to createAgentChoices; refuse() writes no recovery field
      res.status(409).json({
        error: "Runtime form has changed; refetch it before loading options",
        code: "form_revision_stale",
        recovery: "refetch_form",
      });
      return;
    }
    if (result.kind === "reply") {
      res.status(result.status).json(result.body);
      return;
    }
    if (result.kind === "unknown_source") {
      // refusal-ok: top-level issues carries the reason (unknown_form_runtime at /runtimeId, unknown_option_source at /sourceId), the runtime form protocol's issue shape; refuse() writes no top-level fields
      res.status(404).json({
        error: "Runtime form option source not found",
        issues: [{ code: "unknown_option_source", pointer: "/sourceId" }],
      });
      return;
    }
    if (result.kind === "projection_drift") {
      res.status(500).json({ error: "Runtime form projection drift", issues: result.issues });
      return;
    }
    const locale = runtimeFormCopyLocale(req.get("accept-language"));
    setRuntimeFormCopyHeaders(res, locale);
    res.json(localizeRuntimeFormV2OptionSource(result.source, locale));
  } catch (err) {
    if (err instanceof MachineCatalogStaleError) {
      // refusal-ok: top-level recovery (retry) names the way out, as sendBuiltInCatalogError (agentMigrationStart.ts) answers the same stale catalog for the agent routes; refuse() writes no top-level fields
      res
        .status(409)
        .json({ error: err.message, code: err.code, recovery: "retry" });
      return;
    }
    if (err instanceof BuiltInModelCatalogError) {
      // refusal-ok: top-level requestedModel, the three versions and recovery say which catalog refused the model, as sendBuiltInCatalogError (agentMigrationStart.ts) answers the same error for the agent routes; refuse() writes no top-level fields
      res.status(409).json({
        error: err.message,
        code: err.code,
        requestedModel: err.requestedModel,
        daemonVersion: err.daemonVersion,
        computerVersion: err.computerVersion,
        catalogRuntimeVersion: err.catalogRuntimeVersion,
        recovery: err.recovery,
      });
      return;
    }
    res.status(500).json({ error: "Failed to load runtime form option source" });
  }
};
serverRouter.get(
  "/:id/machines/:machineId/runtime-forms/v2/:runtimeId/option-sources/:sourceId",
  handleRuntimeFormOptionSource,
);

// Detect runtime models on a machine on-demand (used by Create/Edit agent picker)
// Ask the computer to re-detect its installed runtimes. The fresh list arrives
// over the normal capabilities push, so this returns as soon as the request is
// away rather than pretending to wait for a result.
serverRouter.post("/:id/machines/:machineId/runtimes/rescan", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, COMPUTER_NOT_FOUND_REFUSAL);
      return;
    }
    if (!await canManageComputer(getDb(), { userId: req.userId!, role: callerRole }, req.params.id, machine, "edit")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can look for runtimes on it again." });
      return;
    }
    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator | undefined;
    const requested = await agentOrchestrator?.rescanMachineRuntimes(req.params.machineId);
    if (!requested) {
      refuse(res, 409, { code: "computer_offline", error: "Computer is offline" });
      return;
    }
    res.json({ requested: true });
  } catch {
    res.status(500).json({ error: "Failed to request a runtime rescan" });
  }
});

/**
 * Member-readable model-label catalog (task #700). One shared source every
 * display surface resolves model names from: the daemon reports each
 * runtime's model list, the server stores it per machine, and the
 * runtime-config dropdown, name rows, machine page, panel badge and profile
 * card all read this same copy. Deliberately only ids, labels and report
 * timestamps — nothing else from the computer.
 */
// Agent token usage per UTC day (#proj-o11y:42f2af5c); see routes/agentUsage.ts.
serverRouter.get("/:id/agent-usage", getAgentUsageRoute);

serverRouter.get("/:id/model-label-catalog", async (req, res) => {
  const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
  if (!callerRole) {
    refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
    return;
  }
  // Any member — guests included — renders agent name rows, so any member may
  // read the display catalog; the payload is only ids, labels and timestamps.
  // Built-in labels come from the bundled PI_BUILTIN_PROVIDER_MODELS table on
  // clients (~1.2k static entries / ~87 KB per Computer); omit `builtin` here
  // while keeping it in machineRuntimeModelCatalogService for server-side
  // readiness checks (#proj-runtime:#164).
  const machines = await machineService.listMachines(req.params.id);
  const response: ServerModelLabelCatalog = { machines: {} };
  for (const machine of machines) {
    const catalog = await machineRuntimeModelCatalogService.read(machine.id);
    const { builtin: _builtin, ...runtimes } = catalog.runtimes;
    if (Object.keys(runtimes).length > 0) {
      response.machines[machine.id] = { runtimes };
    }
  }
  res.json(response);
});

serverRouter.get("/:id/machines/:machineId/runtime-models/:runtime", async (req, res) => {
  let observedDaemonVersion: string | null = null;
  addTraceEvent("runtime_models.detect.started", {
    runtime: req.params.runtime,
  });
  try {
    const callerRole = await tracePhase(
      () => getActorServerRoleInServer(req.params.id, "user", req.userId!),
      (_durationMs, role) => ({
        name: "server.membership.checked",
        attrs: { is_member: Boolean(role) },
      }),
    );
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const machine = await tracePhase(
      () => machineService.getMachine(asMachineId(req.params.machineId)),
      (_durationMs, result) => ({
        name: "machine.loaded",
        attrs: {
          machine_found: Boolean(result),
          server_match: Boolean(result && result.serverId === req.params.id),
        },
      }),
    );
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      return;
    }
    if (!await canManageComputer(getDb(), { userId: req.userId!, role: callerRole }, req.params.id, machine, "edit")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can see the models its runtimes offer." });
      return;
    }
    observedDaemonVersion = machine.daemonVersion;
    setRequestTraceComputerTarget(res, {
      machineId: machine.id,
      computerVersion: machine.computerVersion,
      daemonVersion: machine.daemonVersion,
      runtime: req.params.runtime,
    });

    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;
    const probes = computerProbeCacheFor(req.app);

    const routing = await handleMachineLocalProbeRouting(
      req,
      res,
      req.params.machineId,
      () => agentOrchestrator.hasMachineLocally(req.params.machineId),
    );
    if (routing === "handled") return;
    if (isMachineLocalReplayFailure(routing)) {
      // The owner replica did not answer in time: the shared cache, never a 504.
      setRequestTraceErrorCode(res, machineLocalReplayFailureCode(routing));
      const cached = await probes.cachedModels(req.params.machineId, req.params.runtime);
      setRequestTraceComputerProbeState(res, cached.state);
      addTraceEvent("runtime_models.detect.skipped", {
        reason: routing,
        runtime: req.params.runtime,
        probe_state: cached.state,
      });
      res.json(runtimeModelsResponse(cached));
      return;
    }
    if (routing !== "confirmed_local") {
      addTraceEvent("machine.routing.checked", {
        machine_local: false,
        fly_instance_present: false,
      });
      addTraceEvent("runtime_models.detect.skipped", {
        reason: "machine_offline",
        runtime: req.params.runtime,
      });
      res.json({ kind: "error", retryable: true, code: "computer_offline", state: "ok" });
      return;
    }
    addTraceEvent("machine.routing.checked", {
      machine_local: true,
      fly_instance_present: false,
    });

    const answer = await tracePhase(
      () => probes.probeModels(
        req.params.machineId,
        req.params.runtime,
        () => agentOrchestrator.detectMachineRuntimeModels(req.params.machineId, req.params.runtime),
      ),
      (_durationMs, detectAnswer) => ({
        name: "runtime_models.detected",
        attrs: {
          runtime: req.params.runtime,
          daemon_version: observedDaemonVersion ?? "unknown",
          daemon_version_present: observedDaemonVersion != null,
          ...(!observedDaemonVersion ? { daemon_version_reason: "version_unknown_no_handshake" } : {}),
          probe_state: detectAnswer.state,
          ...runtimeModelsOutcomeTraceAttrs(detectAnswer),
        },
      }),
    );
    setRequestTraceComputerProbeState(res, answer.state);
    addTraceEvent("response.ready", {
      runtime: req.params.runtime,
      probe_state: answer.state,
      ...runtimeModelsOutcomeTraceAttrs(answer),
    });
    res.json(runtimeModelsResponse(answer));
  } catch (err: any) {
    traceRouteFailure("runtime_models.detect.failed", err, {
      runtime: req.params.runtime,
      daemon_version: observedDaemonVersion ?? "unknown",
      daemon_version_present: observedDaemonVersion != null,
      ...(!observedDaemonVersion ? { daemon_version_reason: "version_unknown_no_handshake" } : {}),
    });
    // The probe answers its own timeouts (computerProbeCacheService), so a
    // timeout here is rare; it still says the Computer did not answer in
    // time. An offline Computer is a known state. Any other failure is the
    // server's own (a DB error, a stale catalog authority): no `state`, since
    // it says nothing about whether the Computer answered, and the client
    // keeps its generic error copy.
    const subkind = err instanceof RouteFailureError ? err.subkind : null;
    res.json(subkind === "daemon_timeout"
      ? { kind: "error", retryable: true, code: "detect_timeout", state: "unavailable" }
      : subkind === "daemon_offline"
        ? { kind: "error", retryable: true, code: "computer_offline", state: "ok" }
        : { kind: "error", retryable: true });
  }
});

/**
 * The runtime-models body: the outcome (`kind`, plus the legacy top-level
 * `models`/`default` for a live list) and, additively, `state`, with
 * `fetchedAt` when stale. Unavailable keeps the shape older clients read as a
 * retryable detect timeout. (A server-side failure has no `state`; see the
 * route's catch.)
 */
function runtimeModelsResponse(answer: ComputerProbeAnswer<RuntimeModelSourceOutcome>): Record<string, unknown> {
  if (answer.state === "unavailable") {
    return { kind: "error", retryable: true, code: "detect_timeout", state: "unavailable" };
  }
  const outcome = answer.value;
  return {
    ...(outcome.kind === "live"
      ? {
          ...outcome,
          models: outcome.value.models,
          ...(outcome.value.default ? { default: outcome.value.default } : {}),
        }
      : outcome),
    ...computerProbeFreshness(answer),
  };
}

function runtimeModelsOutcomeTraceAttrs(answer: ComputerProbeAnswer<RuntimeModelSourceOutcome>) {
  const outcome = answer.state === "unavailable" ? null : answer.value;
  return {
    outcome: outcome?.kind ?? "unavailable",
    models_count: outcome?.kind === "live" ? outcome.value.models.length : 0,
    default_model_present: outcome?.kind === "live" && Boolean(outcome.value.default),
  };
}

async function authorizeMentionDeliveryDiagnostic(req: Request) {
  const serverId = req.params.id;
  const machineId = req.params.machineId;
  const agentId = req.params.agentId;
  if (typeof serverId !== "string" || typeof machineId !== "string" || typeof agentId !== "string") return null;
  const callerRole = await getActorServerRoleInServer(serverId, "user", req.userId!);
  if (!callerRole) return null;
  const machine = await machineService.getMachine(asMachineId(machineId));
  if (!machine || machine.serverId !== serverId) return null;
  const agent = await agentService.getAgent(agentId);
  if (!agent || agent.serverId !== serverId || agent.machineId !== machineId) return null;
  if (!await canInspectAgentPrivateSurfaces(serverId, req.userId!, agent)) return null;
  return agent;
}

serverRouter.get("/:id/machines/:machineId/agents/:agentId/diagnostic/mention-delivery/:messageId", async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.messageId)) {
      // refusal-ok: the mention delivery diagnostic's own answer, `{ status }` with no sentence, the shape its 200 answer has
      res.status(404).json({ status: "NOT_JOINABLE" });
      return;
    }
    if (!await authorizeMentionDeliveryDiagnostic(req)) {
      // refusal-ok: the mention delivery diagnostic's own answer, `{ status }` with no sentence, the shape its 200 answer has
      res.status(404).json({ status: "NOT_ACCESSIBLE" });
      return;
    }
    const result = await mentionDeliveryOccurrenceService.lookupMentionDeliveryOccurrence(
      req.params.messageId,
      req.params.agentId,
    );
    res.status(result.status === "NOT_JOINABLE" ? 404 : 200).json(result);
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to inspect mention delivery",
      code: "mention_delivery_lookup_failed",
      logPrefix: "[Servers] Failed to inspect mention delivery",
      err,
    });
  }
});

serverRouter.post("/:id/machines/:machineId/agents/:agentId/diagnostic/mention-delivery/:messageId/redrive", async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.messageId)) {
      // refusal-ok: the mention delivery diagnostic's own answer, `{ status }` with no sentence, the shape its 200 answer has
      res.status(404).json({ status: "NOT_JOINABLE" });
      return;
    }
    if (!await authorizeMentionDeliveryDiagnostic(req)) {
      // refusal-ok: the mention delivery diagnostic's own answer, `{ status }` with no sentence, the shape its 200 answer has
      res.status(404).json({ status: "NOT_ACCESSIBLE" });
      return;
    }
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? req.body as Record<string, unknown>
      : {};
    if (
      Object.keys(body).length !== 1
      || !Object.hasOwn(body, "expectedVersion")
      || !Number.isSafeInteger(body.expectedVersion)
      || (body.expectedVersion as number) < 0
    ) {
      // refusal-ok: the redrive diagnostic's own answer, `{ status }` with no sentence, the shape its 200 and computed-status answers have
      res.status(400).json({ status: "INVALID_REQUEST" });
      return;
    }
    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;
    const result = await agentOrchestrator.redriveMentionDelivery(
      req.params.messageId,
      req.params.agentId,
      body.expectedVersion as number,
    );
    // Mapping lives in planMentionRedriveHttpStatus so it is reachable without an HTTP app —
    // this path had zero arms across route, authorize fn and orchestrator method (@Kabi, 6700).
    res.status(planMentionRedriveHttpStatus(result.status)).json(result);
  } catch (err) {
    sendJsonServerError(req, res, {
      error: "Failed to redrive mention delivery",
      code: "mention_delivery_redrive_failed",
      logPrefix: "[Servers] Failed to redrive mention delivery",
      err,
    });
  }
});

// Get the runtime session transcript for an agent on a machine (creator/admin only).
// This diagnostic surface is intentionally scoped under the explicit server/machine/agent
// hierarchy so the caller proves ownership of all three resources; the daemon reads
// ONLY the sessionId currently bound to the agent row and refuses caller-supplied ids.
serverRouter.get("/:id/machines/:machineId/agents/:agentId/diagnostic/session-transcript", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      return;
    }

    const agent = await agentService.getAgent(req.params.agentId);
    if (!agent || agent.serverId !== req.params.id) {
      refuse(res, 404, { code: "agent_not_found", error: "Agent not found in this server" });
      return;
    }
    if (agent.machineId !== req.params.machineId) {
      refuse(res, 400, { code: "invalid_request", error: "Agent is not assigned to this machine" });
      return;
    }
    if (!await canInspectAgentPrivateSurfaces(req.params.id, req.userId!, agent)) {
      refuse(res, 403, { code: "insufficient_role", error: "Only this agent's creator or a server owner or admin can see its diagnostics." });
      return;
    }

    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;

    const routing = await handleMachineLocalRouting(
      req,
      res,
      req.params.machineId,
      () => agentOrchestrator.hasMachineLocally(req.params.machineId),
    );
    if (routing === "handled") return;
    if (routing !== "confirmed_local") {
      sendMachineAffinityUnavailable(res, req.params.machineId, routing);
      return;
    }

    const result = await agentOrchestrator.getAgentSessionTranscript(req.params.agentId);
    res.json(result);
  } catch (err: any) {
    sendJsonServerError(req, res, {
      error: "Failed to get session transcript",
      code: "session_transcript_failed",
      logPrefix: "[Servers] Failed to get session transcript",
      err,
    });
  }
});

// Request async collection of the agent's session transcript as a trace bundle
// linked to an existing feedback report. The caller must have already created the
// feedback report and obtained consent for transcript collection.
//
// The route answers 202 at once. When the agent's computer later answers with a
// typed outcome, what it said about the session record (attached |
// not_attached) is pushed to the reporter's own connections as
// `feedback_report:session_record`.
serverRouter.post("/:id/machines/:machineId/agents/:agentId/feedback/:reportId/transcript", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }

    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      return;
    }

    const agent = await agentService.getAgent(req.params.agentId);
    if (!agent || agent.serverId !== req.params.id) {
      refuse(res, 404, { code: "agent_not_found", error: "Agent not found in this server" });
      return;
    }
    if (agent.machineId !== req.params.machineId) {
      refuse(res, 400, { code: "invalid_request", error: "Agent is not assigned to this machine" });
      return;
    }
    if (!await canInspectAgentPrivateSurfaces(req.params.id, req.userId!, agent)) {
      refuse(res, 403, { code: "insufficient_role", error: "Only this agent's creator or a server owner or admin can collect its session transcript." });
      return;
    }

    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;

    const routing = await handleMachineLocalRouting(
      req,
      res,
      req.params.machineId,
      () => agentOrchestrator.hasMachineLocally(req.params.machineId),
    );
    if (routing === "handled") return;
    if (routing !== "confirmed_local") {
      sendMachineAffinityUnavailable(res, req.params.machineId, routing);
      return;
    }

    const feedbackReportId = req.params.reportId;
    const requestedReportGeneratedAt = req.body?.reportGeneratedAt;
    if (
      requestedReportGeneratedAt !== undefined
      && (
        typeof requestedReportGeneratedAt !== "string"
        || !/^\d{4}-\d{2}-\d{2}T/.test(requestedReportGeneratedAt)
        || !Number.isFinite(Date.parse(requestedReportGeneratedAt))
      )
    ) {
      refuse(res, 400, { code: "invalid_input", error: "Raft couldn't read when this report was made. Reload the page and try again." });
      return;
    }
    const reportGeneratedAt = typeof requestedReportGeneratedAt === "string"
      ? new Date(Date.parse(requestedReportGeneratedAt)).toISOString()
      : currentDate().toISOString();
    const reportTimeSource = typeof requestedReportGeneratedAt === "string"
      ? "web_report_bundle"
      : "server_request_received";
    // Tier 2 (task #272): the machine's runner log tail is free text about
    // every agent on that machine, so only someone who may read the machine's
    // other machine-wide private state (its workspaces, runtime sign-in
    // status, account usage: `edit`) may attach it: its controller (the live
    // attacher) or an owner/admin (canManageComputer). Only by explicit opt-in
    // per report. Checked here on the receiving side; hiding the checkbox in
    // the web UI is not the authorization.
    const requestedMachineLogTail = req.body?.includeMachineLogTail;
    if (requestedMachineLogTail !== undefined && typeof requestedMachineLogTail !== "boolean") {
      refuse(res, 400, { code: "invalid_input", error: "Raft couldn't read whether to include the Computer's recent logs. Reload the page and try again." });
      return;
    }
    const includeMachineLogTail = requestedMachineLogTail === true;
    if (includeMachineLogTail && !await canManageComputer(getDb(), { userId: req.userId!, role: callerRole }, req.params.id, machine, "edit")) {
      refuse(res, 403, {
        code: "machine_log_tail_owner_required",
        error: "Only the person this machine's Computer is attached by, or a server owner or admin, may include its runner log tail in a report",
      });
      return;
    }
    // #132: the Computer diagnostics bundle is machine-wide (service log,
    // installer records; the machine may serve other servers), so only the
    // machine's OWNER, the person its Computer is attached by now, may ask for
    // it. Server owners/admins and editMachines members who are not that
    // person keep the runner log tail above and nothing more (Tenny a5eb3049
    // point 5). The web sends a closed range preset; the server alone turns it
    // into the daemon's { scope, from, to } (never a path or directory).
    const requestedBundleRange = req.body?.diagnosticsBundleRange;
    if (requestedBundleRange !== undefined && !isFeedbackDiagnosticsBundleRange(requestedBundleRange)) {
      refuse(res, 400, { code: "invalid_input", error: "Choose how far back the diagnostics go: the hour before the report, the last 24 hours, or the last 7 days." });
      return;
    }
    let diagnosticsBundle: FeedbackDiagnosticsBundleRequest | undefined;
    let diagnosticsBundleStatus: "requested" | "unsupported" | "busy" | "rate_limited" | undefined;
    let releaseDiagnosticsBundle: (() => void) | undefined;
    if (requestedBundleRange !== undefined) {
      if (await computerControllerUserId(getDb(), req.params.id, machine) !== req.userId) {
        refuse(res, 403, {
          code: "diagnostics_bundle_owner_required",
          error: "Only the person this machine's Computer is attached by may include its diagnostics bundle in a report",
        });
        return;
      }
      if (!agentOrchestrator.hasMachineCapability(req.params.machineId, DAEMON_CAPABILITY_FEEDBACK_DIAGNOSTICS_BUNDLE)) {
        // An older Computer: the report goes ahead with the runner log tail.
        diagnosticsBundleStatus = "unsupported";
      } else {
        // Build the request before taking a slot: if building it throws, no
        // slot is held and the machine is not locked out for the window (Tenny 38d05854).
        const request = feedbackDiagnosticsBundleRequestFor(requestedBundleRange, reportGeneratedAt);
        const admission = feedbackDiagnosticsBundleLimiter.admit(req.params.machineId);
        if (admission.ok) {
          diagnosticsBundle = request;
          releaseDiagnosticsBundle = admission.release;
          diagnosticsBundleStatus = "requested";
        } else {
          diagnosticsBundleStatus = admission.reason;
        }
      }
    }
    const reporterUserId = req.userId!;
    const io = req.app.get("io") as SocketServer | undefined;
    // Fire-and-forget: do not await the daemon response so the HTTP call returns quickly.
    agentOrchestrator.collectFeedbackTranscript(req.params.agentId, feedbackReportId, {
      reportGeneratedAt,
      reportTimeSource,
    }, {
      // The owner asking for the bundle always qualifies for the tail, and it
      // always comes along: even a bundle this server admitted may still be
      // refused by the Computer (busy / rate_limited, counted across all its
      // runners), and the tail is small.
      includeMachineLogTail: includeMachineLogTail || diagnosticsBundleStatus !== undefined,
      // The slot is held until the bundle's final outcome (its own result
      // frame), not the transcript result, which no longer waits for it. The
      // orchestrator settles exactly once on every path (frame, quick refusal
      // in the transcript result, send failure, no machine, 10-minute timeout).
      ...(diagnosticsBundle ? { diagnosticsBundle, onDiagnosticsBundleSettled: () => releaseDiagnosticsBundle?.() } : {}),
    }).then(
      (outcome) => {
        console.info(`[FeedbackTranscript] collected for report=${feedbackReportId} agent=${req.params.agentId}`, {
          reachable: outcome.reachable,
          traceBundleId: outcome.traceBundleId,
          fallbackReason: outcome.fallbackReason,
          error: outcome.error,
          transcriptWindow: outcome.transcriptWindow,
          machineLogTail: outcome.machineLogTail,
          machineEvidence: outcome.machineEvidence,
          diagnosticsBundle: outcome.diagnosticsBundle,
          lookup: outcome.lookup,
          upload: outcome.upload,
          outcomeObject: outcome.outcomeObject,
        });
        // The request was answered 202 long ago, so what the agent's computer
        // said goes to the reporter's own connections. Only a typed answer: an
        // older computer's untyped one, like a failed collection below, says
        // nothing, and nothing is pushed.
        // A throw here would be an unhandled rejection (the handler below only
        // sees the collection's own failure), so a failed emit is logged.
        try {
          const sessionRecord = feedbackSessionRecordAnswer(outcome);
          if (sessionRecord) {
            const payload: FeedbackReportSessionRecordEvent = { feedbackReportId, sessionRecord };
            io?.to(`user:${reporterUserId}`).emit(FEEDBACK_REPORT_SESSION_RECORD_EVENT, payload);
          }
        } catch (err) {
          console.error(`[FeedbackTranscript] ${FEEDBACK_REPORT_SESSION_RECORD_EVENT} push failed for report=${feedbackReportId}`, err);
        }
      },
      (err: unknown) => {
        console.error(`[FeedbackTranscript] failed for report=${feedbackReportId} agent=${req.params.agentId}`, err);
      },
    );

    res.status(202).json({
      accepted: true,
      feedbackReportId,
      agentId: req.params.agentId,
      ...(diagnosticsBundleStatus ? { diagnosticsBundle: diagnosticsBundleStatus } : {}),
    });
  } catch (err: any) {
    sendJsonServerError(req, res, {
      error: "Failed to request feedback transcript collection",
      code: "feedback_transcript_collection_failed",
      logPrefix: "[Servers] Failed to request feedback transcript collection",
      err,
    });
  }
});

// Delete a workspace directory on a machine (admin/owner only)
serverRouter.delete("/:id/machines/:machineId/workspaces/:directoryName", async (req, res) => {
  try {
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (!callerRole) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const machine = await machineService.getMachine(asMachineId(req.params.machineId));
    if (!machine || machine.serverId !== req.params.id) {
      refuse(res, 404, MACHINE_NOT_IN_SERVER_REFUSAL);
      return;
    }
    if (!await canManageComputer(getDb(), { userId: req.userId!, role: callerRole }, req.params.id, machine, "control")) {
      refuse(res, 403, { code: "insufficient_role", error: "Only the person who attached this Computer, or a server owner or admin, can delete agent workspaces on it." });
      return;
    }

    // Same shared data root as the scan above: the directory must belong to one of
    // this server's own agents. A soft-deleted agent still qualifies, because its
    // leftover workspace is the legitimate cleanup this route exists for. Any other
    // name -- another server's agent on the same Computer, or nothing this server
    // knows -- is reported as absent rather than forbidden, so the response does not
    // confirm what lives on the host.
    const ownAgents = await agentService.listAgents(req.params.id, true);
    if (!ownAgents.some((agent) => agent.id === req.params.directoryName)) {
      refuse(res, 404, { code: "not_found", error: "Workspace not found in this server" });
      return;
    }

    const agentOrchestrator = req.app.get("agentOrchestrator") as AgentOrchestrator;

    const routing = await handleMachineLocalRouting(
      req,
      res,
      req.params.machineId,
      () => agentOrchestrator.hasMachineLocally(req.params.machineId),
    );
    if (routing === "handled") return;
    if (routing !== "confirmed_local") {
      sendMachineAffinityUnavailable(res, req.params.machineId, routing);
      return;
    }

    const success = await agentOrchestrator.deleteMachineWorkspaceDir(
      req.params.machineId,
      req.params.directoryName,
    );
    if (!success) {
      res.status(500).json({ error: "Failed to delete workspace directory" });
      return;
    }
    // An archived agent's record now says its workspace is gone.
    await markAgentArchiveWorkspaceDeleted(req.params.directoryName, req.params.machineId);
    res.json({ ok: true });
  } catch (err: any) {
    sendJsonServerError(req, res, {
      error: "Failed to delete workspace",
      code: "machine_workspace_delete_failed",
      logPrefix: "[Servers] Failed to delete machine workspace",
      err,
    });
  }
});

// Mobile compatibility shim for GET and PATCH /:id/public-visibility.
// Released mobile apps 1.30.0–1.34.0 parse `publicSearchEnabled` as a REQUIRED
// field of both responses; without it the whole "Settings › Server › Public
// access" page fails to load (#proj-deploy:91675cf5). The search-engine
// indexing feature behind it was removed in #18178, so the value is a constant
// `false`: no column is read and nothing is restored. PATCH /:id/public-search
// stays removed (old apps get an error on that one switch, accepted).
// Delete this field only after mobile 1.34.0 and older are retired, and ask the
// mobile team first (contract test in publicServer.api.test.ts).
const LEGACY_MOBILE_PUBLIC_SEARCH_ENABLED = false as const;

// Task #70 — the public-server toggle. OWNER ONLY, and deliberately its own
// endpoint rather than a field on PATCH /:id.
//
// PATCH /:id is gated on `editServerSettings`, which admins also hold. @cindyz
// specified owner-only for this one, so folding it in would have silently handed
// it to admins — and nothing in that route would have looked wrong. Keeping it
// separate makes the narrower authority visible at the point it is enforced.
//
// GET returns the exact channel list that becomes world-readable, so the UI can
// show "these channels will be visible to anyone" instead of asking the owner to
// infer it. That list is the same predicate the anonymous route uses.
serverRouter.get("/:id/public-visibility", async (req, res, next) => {
  try {
    // Off: answered as a path no route takes, before the owner check.
    const gate = await evaluateFeatureFlag({
      key: PUBLIC_SERVER_FEATURE_FLAG_KEY,
      serverId: req.params.id,
      userId: req.userId!,
      platform: "web",
    });
    if (!gate.enabled) {
      next();
      return;
    }
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (callerRole !== "owner") {
      refuse(res, 403, { code: "insufficient_role", error: "Only the server owner can manage public visibility" });
      return;
    }
    const [server] = await getDb()
      .select({
        publiclyVisible: servers.publiclyVisible,
        slug: servers.slug,
      })
      .from(servers)
      .where(eq(servers.id, req.params.id))
      .limit(1);
    if (!server) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    const exposed = await getDb()
      .select({ id: channels.id, name: channels.name, description: channels.description })
      .from(channels)
      .where(and(
        eq(channels.serverId, req.params.id),
        eq(channels.type, "channel"),
        eq(channels.guestVisible, true),
        isNull(channels.deletedAt),
        isNull(channels.archivedAt),
      ))
      .orderBy(channels.name);
    res.json({
      publiclyVisible: server.publiclyVisible,
      publicSearchEnabled: LEGACY_MOBILE_PUBLIC_SEARCH_ENABLED,
      slug: server.slug,
      exposedChannels: exposed,
    });
  } catch {
    res.status(500).json({ error: "Failed to read public visibility" });
  }
});

serverRouter.patch("/:id/public-visibility", async (req, res, next) => {
  try {
    // Off: answered as a path no route takes, before the owner check.
    const gate = await evaluateFeatureFlag({
      key: PUBLIC_SERVER_FEATURE_FLAG_KEY,
      serverId: req.params.id,
      userId: req.userId!,
      platform: "web",
    });
    if (!gate.enabled) {
      next();
      return;
    }
    const callerRole = await getActorServerRoleInServer(req.params.id, "user", req.userId!);
    if (callerRole !== "owner") {
      refuse(res, 403, { code: "insufficient_role", error: "Only the server owner can manage public visibility" });
      return;
    }
    const { publiclyVisible } = req.body ?? {};
    if (typeof publiclyVisible !== "boolean") {
      refuse(res, 400, { code: "invalid_input", error: "Raft couldn't read whether to make this server public. Reload the page and try again." });
      return;
    }
    const [updated] = await getDb()
      .update(servers)
      .set({ publiclyVisible, updatedAt: new Date() })
      .where(eq(servers.id, req.params.id))
      .returning({ publiclyVisible: servers.publiclyVisible });
    if (!updated) {
      refuse(res, 404, SERVER_NOT_FOUND_REFUSAL);
      return;
    }
    res.json({ ...updated, publicSearchEnabled: LEGACY_MOBILE_PUBLIC_SEARCH_ENABLED });
  } catch {
    res.status(500).json({ error: "Failed to update public visibility" });
  }
});
