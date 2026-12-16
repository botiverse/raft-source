import { historyRuntimeEnabled, startHistoryReplica } from "./db/historyReplicaRuntime";
import { jointDepartureRegistry, configureJointDepartureEffects } from "./services/jointMembershipDeparture";
import { jointMembershipDepartureEffects } from "./services/jointMembershipDepartureEffects";
import { configureJointHostSideArchiveEffects, jointHostSideArchiveRegistry } from "./services/jointHostSideArchive";
import { agentMigrationChunkCleanupRegistry } from "./services/agentMigrationChunkCleanup";
import { agentMigrationStarterNoticeRegistry, configureAgentMigrationStarterNoticeEffects } from "./services/agentMigrationStarterNotice";
import { managedMcpOAuthAppAttemptCleanupRegistry } from "./services/managedMcpOAuthAppAttemptCleanup";
import { serverAdminNoticeRegistry } from "./services/serverAdminNoticeService";
import { appAdminReviewDigestRegistry, checkAppAdminReviewDigest } from "./services/appAdminReviewDigest";
import { getServerPlan } from "./services/planService";
import { setAppSumoPlanChangeSink } from "./services/appSumoLifecycleService";
import { startAppSumoReconciliationWorker } from "./services/appSumoReconciliationWorker";
import { startRaftbenchWorker } from "./raftbench/worker";
import { runChangeLogMaintenance } from "./services/changeLogMaintenance";
import { startReadModelHeartbeatWriter } from "./services/readModelHeartbeat";
import { startMaintenanceCycle } from "./services/maintenanceCycle";
import { sweepRecoveryRequests } from "./services/secondFactor/recovery";
import { runAccountDeletionCleanup } from "./services/accountDeletion/cleanup";
import { runClosedServerPurge } from "./services/closedServerPurge";
import { runDataExportMaintenance } from "./services/dataExport/maintenance";
import { dataExportTaskRegistry } from "./services/dataExport/runner";
import { dataExportProducers } from "./services/dataExport/producer";
import { personalDataExportProducer } from "./services/dataExport/personalProducer";
import { serverDataExportProducer } from "./services/dataExport/serverProducer";
import { featureFlagDefaultPolicyStartupLine } from "./services/featureFlagService";
import { getChannelConversionAudienceCutover, applyChannelConversionAudienceRealtimeCutover } from "./services/channelConversionService";
import { startChannelConversionWorker } from "./services/channelConversionWorker";
import { startChannelConversionTaskLane } from "./services/channelConversionTasks";
import { publishExternalConnection } from "./services/externalInviteConnectService";
import { emitChannelConversionCompletion, emitChannelConversionState } from "./routes/channels";
import "dotenv/config";

// Safety net: log unhandled rejections instead of crashing the process
process.on("unhandledRejection", (reason, promise) => {
  console.error("Unhandled rejection at:", promise, "reason:", reason);
});

import { createServer } from "node:http";
import { createGaIngressListener } from "./lib/gaIngressListener";
import { captureServerUpgradeListeners, mountServerUpgradeRouter } from "./lib/httpUpgradeRouter";
import { loadGeoIpDatabase } from "./lib/geoIp";
import { initDatabase, prewarmPrimaryPool, setDbTracer, startPoolMetricsReporting } from "./db/index";
import { startMachineLivenessMetrics } from "./services/machineLivenessMetrics";
import { getDbLivenessTracker } from "./dbLiveness";
import { installAuditedGlobalFetch } from "./db/ambientTransaction";
import { createApp, webCorsOptions } from "./app";
import { countSocketClients, setupSocket } from "./socket/index";
import { createMachineWebSocketUpgradeHandler } from "./routes/daemon";
import { createVoiceLiveStreamUpgradeHandler } from "./routes/voiceLive";
import { AGENT_RUNTIME_READY_EVENT, AgentOrchestrator } from "./services/agentOrchestrator";
import { assertAgentSecretKeyConfigured } from "./services/agentSecretCrypto";
import { refreshReplicaAgentConfigSealMode, startReplicaAgentConfigSealModeSync } from "./services/agentSecretFlags";
import { startOnboardingBriefingOnActivation } from "./services/onboardingBriefingOnActivation";
import { registerHostedCindyTriggers, startHostedCindyRecapWorker } from "./services/hostedCindyService";
import { startHostedRuntimeDailySpendWorker } from "./services/hostedRuntimeDailySpend";
import { startMachineFirstConnectRecorder, startOnboardingFunnelWorker } from "./services/onboardingFunnel";
import { triggerOwnerOnboardingOnAgentActivation } from "./services/onboardingService";
import { startOnboardingHeldWakeRelease } from "./services/onboardingHeldWakes";
import { setIO as setBillingIO, cleanupWebhookEvents, sweepStaleSubscriptions } from "./services/billingService";
import {
  setAgentFailedTurnIO,
  startFailedTurnExpirySweeper,
  sweepExpiredAgentFailedTurns,
  triggerQuotaAutoResumeForMachine,
  type FailedTurnAutoResumeDeps,
} from "./services/agentFailedTurnService";
import { setActivityRealtimeIO } from "./services/activityRealtime";
import { setBadgeEventsIO } from "./services/notifications/badgeEvents";
import { setObjectWatchRealtimeIO } from "./services/objectWatchRealtime";
import { setListChangedRealtimeIO, setPermissionUpdatesCommittedHook } from "./services/listChangedRealtime";
import { scheduleAppPermissionUpdateNotices } from "./services/appPermissionUpdateNotices";
import { setProductFeedbackUnreadRealtimeIO } from "./services/productFeedbackUnreadRealtime";
import { startProductFeedbackUnreadReconcileWorker } from "./services/productFeedbackUnreadReconcile";
import {
  marketplaceReviewSideEffectSinks,
  pruneDeliveredMarketplaceReviewOutbox,
  startMarketplaceReviewOutboxWorker,
} from "./services/marketplaceReviewOutbox";
import { setJointHumanReadRealtimeIO } from "./services/jointHumanReadRealtime";
import { onConversationsRead } from "./services/notifications/retraction";
import { cleanupExpiredSessions } from "./services/sessionService";
import { firstPartyAppMaintenanceJobs, startFirstPartyAppIntervalJobs } from "./services/firstPartyAppJobs";
import { pruneObjectEvents } from "./services/objectEventRetention";
import { pruneAgentWorkerEvents } from "./services/workerEventsService";
import { pruneExpiredMessageRevisions } from "./services/messageRevisionRetention";
import { pruneMessageCardRevisions } from "./services/messageCardService";
import { sweepObjectFiles } from "./services/objectFiles";
import { pruneExpiredAgentApiIdempotencyKeys } from "./services/agentApiIdempotencyService";
import { pruneRevokedRunnerAgentCredentials } from "./services/agentCredentialRetention";
import { pruneExpiredAppInstallationTokens } from "./services/appInstallationTokenRetention";
import { pruneExpiredVoiceDictationSettlements } from "./services/voiceLive/store";
import {
  DEFAULT_VOICE_LIVE_DRAIN_GRACE_MS,
  drainRaftVoiceLiveCore,
  getRaftVoiceLiveCore,
  initRaftVoiceLiveCore,
  shutdownRaftVoiceLiveCore,
} from "./services/voiceLive/core";
import { pruneCompletedJointMembershipRemovals } from "./services/jointMembershipRemovalRetention";
import { pruneClosedComputerOutageOccurrences } from "./services/computerOutageRetention";
import { pruneFeishuIngress } from "./services/feishuBridgeIngressRetention";
import { pruneExternalOutboundRenderSnapshots } from "./services/externalOutboundSnapshotRetention";
import { pruneAgentUsage } from "./services/agentUsageService";
import { expireUndeliveredAgentAppEvents, pruneExpiredAgentAppEvents } from "./services/agentAppEventsService";
import { pruneLapsedAppTopicChoices } from "./services/agentAppNotificationChoices";
import { messageFailureAttrs } from "./tracing/queryTrace";
import { sqlState } from "./tracing/queryTrace";
import { serializeErrorForLog } from "./tracing/safeErrorLog";
import { clientIpHashSaltProblem } from "./tracing/clientIpHash";
import { recheckServerSsoDomains } from "./services/sso/ssoDomains";
import { sweepExpiredSsoTransactions } from "./services/sso/ssoTransactions";
import { sweepExpiredSamlAssertions } from "./services/sso/ssoSaml";
import { assertRequiredSystemAppDeliveryGuards } from "./services/systemAppDeliveryGuards";
import { logProductFeedbackTriageNoticeConfig, setProductFeedbackTriageNoticeDeliverer } from "./services/productFeedbackTriageNotice";
import { setAgentFocusCapabilityReader } from "./services/agentFocusAuto";
import { getCdnStorage, getStorage, setStorageTracer } from "./services/storageService";
import { reportOpsCpuProfileStartup } from "./routes/opsCpuProfile";
import {
  createDurableAttachmentUploadSessionService,
  startAttachmentUploadSessionCleanup,
} from "./services/attachmentUploadSessionService";
import { startAttachmentLifecycleSweep } from "./services/attachmentLifecycleService";
import { startReminderArmWatchdog } from "./services/reminderArmWatchdog";
import { startReminderAppMigrationWorker } from "./services/reminderAppMigrationWorker";
import { startNotificationDispatcher } from "./services/notifications/dispatcher";
import { warmNotificationTransports } from "./services/notifications/transports/warmup";
import {
  ATTACHMENT_THUMBNAIL_CONCURRENCY,
  startAttachmentThumbnailWorker,
  type AttachmentThumbnailSource,
} from "./services/attachmentThumbnailWorkerService";
import { directUploadThumbnailSource } from "./services/attachmentDirectUploadThumbnailService";
import { cleanupSettledAttachmentThumbnailJobs, multipartThumbnailSource } from "./services/attachmentThumbnailJobService";
import { startDirectUploadContentHashWorker } from "./services/attachmentDirectUploadContentHashService";
import { emitAttachmentPreviewMessageUpdate } from "./routes/messages";
import { startSeatRequestExpiryWorker } from "./services/seatRequestService";
import { startResetIdleRevokeWorker } from "./services/resetIdleRevoke";
import { startQuestionCardExpiryWorker } from "./services/actionCardsService";
import { startReadMutationWorker } from "./services/readMutationSequencer";
import { startAppNotificationDeliveryWorker } from "./services/appNotificationDeliveryService";
import { startAppLinkPreviewRecheckWorker } from "./services/appLinkPreviewRecheckWorker";
import { startLinkCardSweepWorker } from "./services/linkCardSweeps";
import { machineSpreadMsFromEnv, socketIoFeaturesChangedTransport, startFeatureFlagChangeNotifier } from "./services/featureFlagChangeNotifier";
import { mcpAccountModelFlagChangeHandler } from "./services/mcpAccountModelFlagPush";
import { postAgentActionRequiredNotice } from "./services/agentActionRequiredNoticeService";
import { startAgentInboxPushWorker } from "./services/agentInboxPushService";
import { startThirdPartyEventRedeliveryWorker } from "./services/thirdPartyAgentEventRedelivery";
import { startComputerOutageNotificationWorker } from "./services/computerOutageNotificationService";
import { startAgentMigrationReceiptOutboxWorker } from "./services/agentMigrationReceiptService";
import { startAgentMigrationRemediationWorker } from "./services/agentMigrationRemediationWorker";
import { createAgentMigrationBatchExecutor } from "./services/agentMigrationBatchExecutor";
import { threadReplyBatchReporter } from "./services/agentMigrationBatchReports";
import { migrationTransferProvisionerOf } from "./routes/agentMigrationStart";
import { startHostedAgentMigrationImporterWorker } from "./services/hostedAgentMigrationImporter";
import { startDurableTaskRecovery } from "./services/durableTasks";
import { getProductEventSink, getPublicVisitorSink } from "./services/productEventIngest";
import { setExternalConnectWorkerProductEventSink } from "./services/externalConnectProductEvents";
import { setActionCardScopeDbSink } from "./services/productEventsService";
import { durableTaskRegistry } from "./services/durableTaskRegistry";
import { startChannelMembershipRoleOutboxWorker } from "./services/channelMembershipRoleOutbox";
import { startAgentRuntimeProvisionWorker } from "./services/agentRuntimeProvisionService";
import { startAgentRuntimeApprovalWorker } from "./services/agentRuntimeApprovalService";
import { enforceDowngradeLimits } from "./services/downgradeEnforcement";
import { sweepLapsedPrepaidServers } from "./services/prepaidProSweep";
import { sendPrepaidProReminders } from "./services/prepaidProReminders";
import { sweepExternalChannelFreezes } from "./services/externalChannelFreezeService";
import { scrubDeviceAuthorizationRequesterDetails } from "./services/deviceAuthService";
import { revokeKeysOfRevokedDeviceSessions } from "./services/deviceSessionKeys";
import { runSecurityRevokeCascade } from "./services/securityRevokeCascade";
import { getRedis, initRedis, shutdownRedis } from "./redis";
import { configureMetricsDeploymentIdentity, startMetricsServer } from "./metrics";
import { createServerTracerFromEnv } from "./tracing/serverTracer";
import { initPrivacyModeFromEnv } from "./config/privacyMode";
import { flushProductEventsBeforeExit, startProductEventIngestSummary } from "./services/productEventIngestSummary";
import { productScopeDbStore } from "./services/productEventScopeDbWriter";
import { startContinuousCpuProfilerFromEnv, stopContinuousCpuProfiler } from "./tracing/continuousCpuProfiler";
import { cpuProfileSaturationUtilization, cpuProfileSummaryEnabled, startCpuProfileSummarySampler } from "./tracing/cpuProfileSummary";
import { startEventLoopDelaySampler } from "./tracing/eventLoopDelay";
import { startEmfAutoscalingMetricsFromEnv } from "./tracing/emfAutoscalingMetrics";
import { startProcessMemorySampler } from "./tracing/processMemory";
import { startNodeDiagFromEnv, startProductionDiagTrial } from "./tracing/nodeDiag";
import { startEventLoopStallDetector, trackHttpServer } from "./tracing/eventLoopStall";
import { startDbLatencyProbe } from "./db/latencyProbe";
import { startPgActivityMonitor } from "./db/pgActivityMonitor";
import { startReplicationSlotMonitor } from "./db/replicationSlotMonitor";
import { warmupServerWorkerPool } from "./services/workerPool/serverWorkerPool";
import { setReplicaRouterTracer } from "./replicaRouter";
import { resolveTraceDeploymentIdentity } from "./tracing/traceDeploymentIdentity";
import { recordTraceEvent, setDefaultTraceTracer, startDroppedTraceEventReporter, withTraceRoot } from "./tracing/semanticTrace";
import { getFramedByOrigins } from "./config/appUrl";
import { readWebauthnRelyingParty } from "./services/secondFactor/webauthn";
import { createSlackBridgeServerRuntimeFromEnv } from "./services/slackBridgeServerRuntime";
import { createFeishuBridgeServerRuntimeFromEnv } from "./services/feishuBridgeServerRuntime";
import { FEISHU_PAIR_STATE_FACT_REASON, FEISHU_PAIR_STATE_PRODUCER } from "./services/feishuBridgeControlPlane";
import {
  broadcastSystemMessage,
  deliverExternalInboundCommittedMessageToAgents,
  emitExternalProjectionMessageToFrontend,
  emitExternalLinkedMessageUpdateToFrontend,
  runExternalInboundCommitSideEffects,
} from "./services/messageService";
import { shutdownServerRuntime } from "./serverShutdown";
import { startDrainCoordinator, type DrainSignalSourceName } from "./services/drainCoordinator";
import { drainDetachedSendChains, readSendEarlyResponseMode } from "./services/sendEarlyResponse";
import { DEFAULT_DRAIN_CLOSE_SPREAD_MS, spreadClosesForDrain } from "./services/machineDrain";
import { sharedSseStreamRegistry } from "./services/sseStreamRegistry";
import { markDraining, setDrainRefusalSink } from "./services/drainState";
import {
  configureReconnectAdmission,
  readReconnectAdmissionConfig,
  setAdmissionRefusalSink,
} from "./services/reconnectAdmission";
import { isRisingWaveConfigured } from "./db/risingwave";
import { primeRisingWaveReadTarget } from "./db/risingwaveReadTarget";
import { DAEMON_CAPABILITY_AGENT_FOCUS_V1, warmContractSchemas } from "@botiverse/raft-shared";


const PORT = Number(process.env.PORT) || 3001;
const DATABASE_URL = process.env.DATABASE_URL;
const DATABASE_URL_READ_REPLICA = process.env.DATABASE_URL_READ_REPLICA;

if (!DATABASE_URL) {
  console.error("DATABASE_URL environment variable is required");
  process.exit(1);
}

if (!process.env.JWT_SECRET) {
  console.error("JWT_SECRET environment variable is required");
  process.exit(1);
}

// Passkeys (services/secondFactor/webauthn.ts): unset is fine (passkeys
// unavailable); set but inconsistent with itself or APP_URL refuses to start,
// since an RP ID cannot change once passkeys are registered under it.
try {
  readWebauthnRelyingParty();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

// Customer agent secrets at rest (#proj-runtime:#79): production and staging
// fail fast if SLOCK_PROVIDER_CREDENTIAL_KEY is missing or malformed.
try {
  assertAgentSecretKeyConfigured();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

// RAFT_PRIVACY_MODE (config/privacyMode.ts): read once, before the tracer and
// every other sender exists. An invalid value refuses to start rather than
// guessing which way a request should go.
try {
  if (initPrivacyModeFromEnv(process.env)) {
    console.log("[Slock] Privacy mode is on: nothing is sent to Raft's own services");
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

// FRAMED_BY_ORIGINS (config/appUrl.ts): a page that frames the app (Deck), added
// to the attachment previews' frame-ancestors only. A bad entry refuses to start
// rather than failing every preview.
try {
  getFramedByOrigins();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

// CLIENT_IP_HASH_SALT (tracing/clientIpHash.ts): optional, but a set and
// malformed one silently records nothing, so say so once (never the value).
{
  const saltProblem = clientIpHashSaltProblem(process.env);
  if (saltProblem) console.error(`[Slock] ${saltProblem}`);
}

// RisingWave is a hard dependency: Activity, followed-thread stats and sidebar
// unread are served from it only, with no Postgres fallback. A production server
// without it would fail those reads on every request, so refuse to start.
if (process.env.NODE_ENV === "production" && !isRisingWaveConfigured()) {
  console.error("RISINGWAVE_DATABASE_URL environment variable is required in production (RisingWave is a hard dependency)");
  process.exit(1);
}

import { initializeMessageShadowWrites } from "./services/messageShadowRole";

async function bootstrap() {
  // The shared Agent API contract schemas are built on first use (so a short
  // `raft` CLI call builds only its own route's). The server builds them all
  // here instead: a broken schema fails startup, not the first request to its
  // route, and no request pays the build.
  console.log(`[Slock] Built ${warmContractSchemas()} contract schemas`);
  const featureFlagDefaultOnLine = featureFlagDefaultPolicyStartupLine();
  if (featureFlagDefaultOnLine) console.log(featureFlagDefaultOnLine);
  // Every system app whose agent events need a delivery guard has it here
  // (first-party apps' come from their registration); none missing, or no start.
  console.log(`[Slock] System-app delivery guards: ${assertRequiredSystemAppDeliveryGuards().join(", ") || "none"}`);

  // Install the audited global fetch BEFORE any request path runs. No-op unless
  // RAFT_TX_POOL_AUDIT_FILE is set, so production fetch is untouched.
  installAuditedGlobalFetch();

  // Initialize PostgreSQL database
  await initDatabase(DATABASE_URL!, DATABASE_URL_READ_REPLICA);
  console.log("[Slock] Database connected");
  if (historyRuntimeEnabled(process.env) && process.env.REDIS_URL) initRedis(process.env.REDIS_URL);
  const historyReplica = await startHistoryReplica(process.env);
  await initializeMessageShadowWrites();

  // Seed the cross-replica agent-config seal flag before serving traffic so new
  // replicas never send unsealed frames under `strict`, then refresh in the
  // background so cross-replica frame hops stay synchronous and ordered (#proj-runtime:#79).
  await refreshReplicaAgentConfigSealMode();
  const stopReplicaSealModeSync = startReplicaAgentConfigSealModeSync();

  // Initialize Redis (optional — enables multi-replica support)
  const REDIS_URL = process.env.REDIS_URL;
  if (REDIS_URL && !historyReplica) {
    initRedis(REDIS_URL);
    console.log("[Slock] Redis initialized");
  }

  // Storage must be resolved only after its tracer is installed; otherwise
  // the startup-owned direct-upload service would permanently cache an
  // untraced S3 backend.
  const traceDeploymentIdentity = await resolveTraceDeploymentIdentity();
  configureMetricsDeploymentIdentity(traceDeploymentIdentity);
  const serverTracer = createServerTracerFromEnv(process.env, traceDeploymentIdentity);
  setDbTracer(serverTracer.tracer);
  setStorageTracer(serverTracer.tracer);
  setReplicaRouterTracer(serverTracer.tracer);
  // Background work (pollers, workers, timers) records through the server
  // tracer by default instead of silently dropping; anything still dropped is
  // reported as `server.trace_event.dropped`.
  setDefaultTraceTracer(serverTracer.tracer);
  startDroppedTraceEventReporter(serverTracer.tracer);
  startProductEventIngestSummary(serverTracer.tracer, productScopeDbStore(process.env));
  startPoolMetricsReporting();
  startMachineLivenessMetrics();
  getDbLivenessTracker().start();

  // Resolve direct-upload capability once at server startup. Clients consume
  // the resulting server-owned threshold/limit projection; they never copy
  // storage or plan constants locally.
  // The thumbnail worker starts once sockets exist (below); completions before
  // that are picked up by its first run.
  let kickDirectUploadThumbnails = () => {};
  let kickDirectUploadContentHashes = () => {};
  const attachmentUploadSessionService = createDurableAttachmentUploadSessionService({
    onThumbnailPending: () => kickDirectUploadThumbnails(),
    onContentHashPending: () => kickDirectUploadContentHashes(),
  });
  let slackBridgeSocket: ReturnType<typeof setupSocket> | null = null;
  // Error-system boundary: background bridge errors must surface in telemetry,
  // not only the console. The bridge ticks run inside their own root spans, so
  // this event is tied to the tick that failed. The classification here is the
  // bounded identity (exception name / typeof); closed reasons live with each
  // call site inside the bridge.
  const reportSlackBridgeError = (site: string) => (error: unknown) => {
    const failure = messageFailureAttrs(error);
    console.error(`[SlackBridge] ${site} failed`, failure);
    recordTraceEvent("server.slack_bridge.error", {
      site,
      outcome: "error",
      reason: "bridge_worker_threw",
      ...failure,
    });
  };
  // Cross replica routed handlers and the hourly maintenance sweeps run outside
  // any request trace. Each run gets its own root span (closed site plus
  // bounded attrs). A failure ends the span with error and records the
  // `server.background.error` event inside it.
  const runBackgroundWork = (
    name: "server.background.maintenance" | "server.background.routed_handler",
    attrs: Record<string, string>,
    work: () => Promise<unknown>,
  ) => withTraceRoot(
    serverTracer.tracer,
    name,
    { surface: "server", kind: "internal", attrs },
    work,
    "server.background.error",
  );
  const slackBridge = await createSlackBridgeServerRuntimeFromEnv(process.env, {
    tracer: serverTracer.tracer,
    onLifecycleError: reportSlackBridgeError("lifecycle"),
    onOutboundError: reportSlackBridgeError("outbound"),
    onInboundError: reportSlackBridgeError("inbound"),
    onInboundAttachmentError: reportSlackBridgeError("inbound_attachment"),
    onQueueMetricsError: reportSlackBridgeError("queue_metrics"),
    onInboundMessageCommitted: async ({ messageId }) => {
      await runExternalInboundCommitSideEffects(
        async () => {
          if (!slackBridgeSocket) throw new Error("Slack Bridge Socket.IO runtime is unavailable");
          await emitExternalProjectionMessageToFrontend(slackBridgeSocket, messageId);
        },
        async () => {
          // Agents on the bound channel/thread must see the inbound message
          // too. Without this the Slack-side human thinks the agent is alive
          // but never gets an answer (Inferact report, task #221).
          const agentOrchestrator = app.get("agentOrchestrator") as AgentOrchestrator | undefined;
          if (agentOrchestrator) {
            await deliverExternalInboundCommittedMessageToAgents(agentOrchestrator, messageId);
          }
        },
      );
    },
    onInboundMessageEdited: async ({ messageId }) => {
      if (!slackBridgeSocket) throw new Error("Slack Bridge Socket.IO runtime is unavailable");
      await emitExternalLinkedMessageUpdateToFrontend(slackBridgeSocket, messageId, { updateThreadPreview: true });
    },
    onInboundReactionCommitted: async ({ messageId }) => {
      if (!slackBridgeSocket) throw new Error("Slack Bridge Socket.IO runtime is unavailable");
      await emitExternalLinkedMessageUpdateToFrontend(slackBridgeSocket, messageId);
    },
  });
  // The Feishu bridge (behind feishu_bridge_v0): settings routes, the event callback, and the inbound loops
  // that turn stored callbacks into Raft messages (F4). Its committed messages reach clients and Agents the
  // way a Slack message's do.
  const feishuBridge = createFeishuBridgeServerRuntimeFromEnv(process.env, {
    onInboundMessageCommitted: async ({ messageId }) => {
      await runExternalInboundCommitSideEffects(
        async () => {
          if (!slackBridgeSocket) throw new Error("Socket.IO runtime is unavailable");
          await emitExternalProjectionMessageToFrontend(slackBridgeSocket, messageId);
        },
        async () => {
          const agentOrchestrator = app.get("agentOrchestrator") as AgentOrchestrator | undefined;
          if (agentOrchestrator) await deliverExternalInboundCommittedMessageToAgents(agentOrchestrator, messageId);
        },
      );
    },
    onInboundReactionCommitted: async ({ messageId }) => {
      if (!slackBridgeSocket) throw new Error("Socket.IO runtime is unavailable");
      await emitExternalLinkedMessageUpdateToFrontend(slackBridgeSocket, messageId);
    },
    onInboundNotices: async (notices) => {
      const agentOrchestrator = app.get("agentOrchestrator") as AgentOrchestrator | undefined;
      if (!slackBridgeSocket || !agentOrchestrator) return;
      for (const notice of notices) {
        await broadcastSystemMessage(slackBridgeSocket, agentOrchestrator, notice.channelId, notice.content, {
          inboxFactPolicy: { mode: "record", producer: FEISHU_PAIR_STATE_PRODUCER, reason: FEISHU_PAIR_STATE_FACT_REASON },
          persistedMessage: notice,
        });
      }
    },
  });
  const app = createApp({
    beforePrimaryRoutes: historyReplica?.middleware,
    attachmentUploadSessionService: attachmentUploadSessionService ?? undefined,
    slackBridge,
    feishuBridge: feishuBridge.routes,
    serviceInstanceId: traceDeploymentIdentity.serviceInstanceId,
  });
  app.set("slackBridgePrivacyRevalidator", slackBridge?.revalidateChannelPrivacy);
  reportOpsCpuProfileStartup();

  // Create HTTP server
  const server = createServer(app);

  // The production ALB holds idle keep-alive connections for 300s (measured
  // 2026-09-29, slock-prod-alb idle_timeout). The server must out-idle the
  // balancer so the balancer is always the side that closes first; with the
  // Node default (5s) the server closes sockets the ALB still considers
  // reusable, and the next request on such a socket races the close and
  // fails with 502 (task #261). headersTimeout must exceed keepAliveTimeout
  // (Node requirement).
  server.keepAliveTimeout = Number(process.env.SLOCK_HTTP_KEEP_ALIVE_TIMEOUT_MS) || 310_000;
  server.headersTimeout = Number(process.env.SLOCK_HTTP_HEADERS_TIMEOUT_MS) || 320_000;

  app.set("serverTracer", serverTracer.tracer);

  // Setup Agent Orchestrator
  const agentOrchestrator = new AgentOrchestrator(undefined, undefined, serverTracer.tracer);
  app.set("agentOrchestrator", agentOrchestrator);
  // Focus: a claim focuses the task for the claimer only when its Computer reads the Focus tag.
  setAgentFocusCapabilityReader((machineId) => agentOrchestrator.machineAdvertisesCapability(machineId, DAEMON_CAPABILITY_AGENT_FOCUS_V1));
  setProductFeedbackTriageNoticeDeliverer(agentOrchestrator);
  logProductFeedbackTriageNoticeConfig();

  // Initialize cross-replica routing (Redis pub/sub) if Redis is available
  const { initReplicaRouter, setAgentTypingPostedHandler, setAgentDeliveryHoldChangeHandler, setMachineConnectionDropHandler } = await import("./replicaRouter");
  const replicaReplayEndpoint = await resolveReplicaReplayEndpoint(PORT);
  await initReplicaRouter(
    (machineId, message) => {
      runBackgroundWork(
        "server.background.routed_handler",
        { site: "routed_machine_command", machine_id: machineId },
        () => agentOrchestrator.handleRoutedMachineCommand(machineId, message),
      ).catch((err) => {
        console.error(`[ReplicaRouter] Failed to handle routed machine command for ${machineId}:`, err);
      });
    },
    (agentId, machineId, message, deliveryOptions) => {
      runBackgroundWork(
        "server.background.routed_handler",
        { site: "routed_inbox_delivery", agent_id: agentId },
        () => agentOrchestrator.handleRoutedInboxDelivery(agentId, machineId, message, deliveryOptions),
      ).catch((err) => {
        console.error(`[ReplicaRouter] Failed to handle routed inbox delivery for ${agentId}:`, err);
      });
    },
    (agentId) => {
      agentOrchestrator.handleRoutedExternalWakeSignal(agentId);
    },
    replicaReplayEndpoint,
    async (machineId, principalKind) => {
      try {
        await runBackgroundWork(
          "server.background.routed_handler",
          { site: "machine_principal_fence", machine_id: machineId, principal_kind: principalKind },
          () => agentOrchestrator.fenceMachinePrincipalConnections(machineId, principalKind),
        );
      } catch (err) {
        console.error(`[ReplicaRouter] Failed to fence ${principalKind} connection for ${machineId}:`, err);
      }
    },
    (agentId, machineId, message, deliveryOptions) => (
      agentOrchestrator.handleRoutedInboxDeliveryWithReceipt(agentId, machineId, message, deliveryOptions)
    ),
    (request) => agentOrchestrator.handleStartIntent(request),
  );
  // Agent typing line: another replica served the agent's send.
  setAgentTypingPostedHandler((signal) => agentOrchestrator.handleRoutedAgentTypingPosted(signal));
  setAgentDeliveryHoldChangeHandler((signal) => agentOrchestrator.handleRoutedDeliveryHoldChange(signal));
  setMachineConnectionDropHandler(async (machineId, reason, options) => {
    try {
      await runBackgroundWork(
        "server.background.routed_handler",
        { site: "machine_connection_drop", machine_id: machineId, reason },
        () => agentOrchestrator.dropMachineConnectionForCredentialChange(machineId, reason, options),
      );
    } catch (err) {
      console.error(`[ReplicaRouter] Failed to drop the connection for ${machineId}:`, err);
    }
  });

  // Reconnect admission (services/reconnectAdmission.ts): configured before
  // either connection entry point exists; off unless the slots are set.
  const reconnectAdmission = readReconnectAdmissionConfig(process.env);
  configureReconnectAdmission(reconnectAdmission);
  // One `slock.server.admission_refused` event per refusal, like drain_refused.
  setAdmissionRefusalSink((refusal) => {
    serverTracer.tracer.emitEvent("slock.server.admission_refused", {
      surface: "server",
      attrs: { reason: refusal.reason, source: refusal.source, ...(refusal.cause ? { cause: refusal.cause } : {}), slots_in_use: refusal.slotsInUse, slots: refusal.slots },
    });
  });
  if (reconnectAdmission.webSlots > 0 || reconnectAdmission.daemonSlots > 0) {
    console.log(`[Slock] Reconnect admission on: web slots ${reconnectAdmission.webSlots || "off"}, computer slots ${reconnectAdmission.daemonSlots || "off"}, web tail ${reconnectAdmission.webTailMs}ms`);
  }

  // Single authoritative HTTP Upgrade router (#wg-live:#67):
  // - Socket.IO runs with `destroyUpgrade: false` and only receives `/socket.io/*`.
  // - `/daemon/connect` and `/api/voice/live/v1/stream` own their paths and per-path
  //   pre-upgrade timeouts (no cross-protocol 1 s kill timer).
  // - Unrecognized upgrade paths immediately receive 404 Not Found + close.
  // - `gaIngressListener.ts` forwards upgrades to `server.emit("upgrade", ...)`, so GA
  //   traffic flows through the exact same dispatcher.
  const machineUpgrade = createMachineWebSocketUpgradeHandler(agentOrchestrator, serverTracer.tracer);
  const voiceLiveRuntime = initRaftVoiceLiveCore({ tracer: serverTracer.tracer });
  if (voiceLiveRuntime?.configured) {
    console.log(`[Slock] Raft internal voice dictation enabled (refine=${voiceLiveRuntime.refineConfigured ? "on" : "off"})`);
  }
  const voiceLiveUpgrade = createVoiceLiveStreamUpgradeHandler({ getCore: getRaftVoiceLiveCore });

  const { result: io, upgradeListeners: socketIoUpgradeListeners } = captureServerUpgradeListeners(
    server,
    () => setupSocket(server, webCorsOptions()),
  );
  mountServerUpgradeRouter(server, {
    socketIoListeners: socketIoUpgradeListeners,
    machineHandler: machineUpgrade.handleUpgrade,
    voiceLiveHandler: voiceLiveUpgrade.handleUpgrade,
  });
  slackBridgeSocket = io;
  app.set("io", io);
  agentOrchestrator.setIO(io);
  setBillingIO(io, agentOrchestrator);
  setAgentFailedTurnIO(io);
  setAppSumoPlanChangeSink(async serverId => {
    const plan = await getServerPlan(serverId);
    io.to(`server:${serverId}`).emit("server:plan-updated", { serverId, plan });
  });
  setActivityRealtimeIO(io);
  setBadgeEventsIO(io);
  setObjectWatchRealtimeIO(io);
  setListChangedRealtimeIO(io);
  // Every committed permission-updates:changed also tells the Server's owners
  // and admins about an App update waiting for them (#proj-apps:#99).
  setPermissionUpdatesCommittedHook(scheduleAppPermissionUpdateNotices);
  setProductFeedbackUnreadRealtimeIO(io);
  // A marketplace review decision's side effects (marketplace_review_outbox), sent by the worker below.
  const marketplaceReviewSinks = marketplaceReviewSideEffectSinks({ io, agentOrchestrator });
  setJointHumanReadRealtimeIO(io, (userId, serverId, scopes) => onConversationsRead(io, userId, serverId, scopes));
  // Action card funnel rows also go to ScopeDB while readers move off Postgres.
  setActionCardScopeDbSink(getProductEventSink(app));
  // The connect worker's external_channel_connect_finished rows (it has no request to read the sink from).
  setExternalConnectWorkerProductEventSink(getProductEventSink(app));

  // Brief Cindy whenever she actually comes up — not only when a user happens to press a
  // button that starts her. A computer switched on the next morning wakes her through the
  // daemon, which touches no HTTP route, and that was the one path the briefing retry did
  // not cover.
  startOnboardingBriefingOnActivation({ io, orchestrator: agentOrchestrator });
  // Onboarding wakes held for a per-turn runtime driver go once its process is idle.
  startOnboardingHeldWakeRelease({ orchestrator: agentOrchestrator });
  // Hosted Cindy is briefed when her workspace import lands, not on machine:ready-accepted.
  registerHostedCindyTriggers({ io, orchestrator: agentOrchestrator, trigger: triggerOwnerOnboardingOnAgentActivation, tracer: serverTracer.tracer });
  // A hosted Cindy has no computer to fire her Day-2 recap; the server does.
  const hostedCindyRecapWorker = startHostedCindyRecapWorker({ io, orchestrator: agentOrchestrator, tracer: serverTracer.tracer });
  // Yesterday's hosted spend, per agent and for the onboarding budget, as trace events for the daily report.
  const hostedRuntimeDailySpendWorker = startHostedRuntimeDailySpendWorker({ tracer: serverTracer.tracer });
  // New-server onboarding funnel (T3): aggregates to otel.logs every 6 hours, plus the one
  // milestone no table kept, a Computer's first connection.
  startMachineFirstConnectRecorder({ orchestrator: agentOrchestrator });
  const onboardingFunnelWorker = startOnboardingFunnelWorker({ tracer: serverTracer.tracer });

  // Hourly maintenance — downgrade enforcement + webhook event cleanup
  const failedTurnAutoResumeDeps: FailedTurnAutoResumeDeps = {
    checkComputer: (machineId) => agentOrchestrator.checkFailedTurnRetryComputer(machineId),
    dispatchRetry: (dispatchInput) => agentOrchestrator.dispatchFailedTurnRetry(dispatchInput),
  };
  const runMaintenance = () => {
    runBackgroundWork(
      "server.background.maintenance",
      { site: "enforce_downgrade_limits" },
      () => enforceDowngradeLimits(agentOrchestrator, serverTracer.tracer),
    ).catch((err) => {
      console.error("[Slock] Enforcement check failed:", err);
    });
    // Prepaid Pro (task #19): nothing tells Raft when prepaid time runs out,
    // so drop lapsed Servers to Free here; every paid source is re-read first.
    // Clients hear it through the paid-source plan-change sink after commit;
    // the joint, external-freeze and hosted-runtime sweeps pick up the change.
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prepaid_lapse_sweep" },
      () => sweepLapsedPrepaidServers(),
    ).catch((err) => {
      console.error("[Slock] Prepaid lapse sweep failed:", serializeErrorForLog(err));
    });
    // A Stripe subscription whose period ended without the webhook that moves
    // it on (renewal, cancellation): re-read it from Stripe (billingService.ts
    // sweepStaleSubscriptions). Without this, only a member's action refreshes it.
    runBackgroundWork(
      "server.background.maintenance",
      { site: "stale_subscription_sweep" },
      () => sweepStaleSubscriptions(),
    ).catch((err) => {
      console.error("[Slock] Stale subscription sweep failed:", serializeErrorForLog(err));
    });
    // Prepaid Pro does not renew: email the owner 7 days and 1 day before it
    // ends, and when it ends (each once; prepaidProReminders.ts).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prepaid_reminders" },
      () => sendPrepaidProReminders(),
    ).catch((err) => {
      console.error("[Slock] Prepaid reminders failed:", serializeErrorForLog(err));
    });
    // The free plan's external channel freeze: the backstop for changes no
    // request path reconciled (a deleted server, a plan change outside the
    // billing sync, an account deletion). Creates no freeze before the launch
    // backfill has run.
    runBackgroundWork(
      "server.background.maintenance",
      { site: "external_channel_freeze_sweep" },
      () => sweepExternalChannelFreezes(),
    ).catch((err) => {
      console.error("[Slock] External channel freeze sweep failed:", serializeErrorForLog(err));
    });
    // Settled multipart thumbnail jobs (#75 step 3): done and skipped ones after 7 days, failed ones after 30.
    runBackgroundWork(
      "server.background.maintenance",
      { site: "cleanup_attachment_thumbnail_jobs" },
      () => cleanupSettledAttachmentThumbnailJobs(),
    ).catch((err) => {
      console.error("[Slock] Attachment thumbnail job cleanup failed:", serializeErrorForLog(err));
    });
    runBackgroundWork(
      "server.background.maintenance",
      { site: "cleanup_webhook_events" },
      () => cleanupWebhookEvents(),
    ).catch((err) => {
      console.error("[Slock] Webhook event cleanup failed:", err);
    });
    // Expired sessions, replay receipts and refresh-token lineage rows
    // (`session_token_predecessors`) are only bounded by this sweep.
    runBackgroundWork(
      "server.background.maintenance",
      { site: "cleanup_expired_sessions" },
      () => cleanupExpiredSessions(),
    ).catch((err) => {
      console.error("[Slock] Session cleanup failed:", serializeErrorForLog(err));
    });
    // Device-login records keep who started and finished a login (IP,
    // location, user agent) for 30 days, for security only.
    runBackgroundWork(
      "server.background.maintenance",
      { site: "scrub_device_authorization_requester_details" },
      () => scrubDeviceAuthorizationRequesterDetails(),
    ).catch((err) => {
      console.error("[Slock] Device login detail cleanup failed:", serializeErrorForLog(err));
    });
    // A device login's session takes the keys it handed out with it, however
    // it was revoked; the revoker does it after its commit, and this repairs
    // one that failed in between (deviceSessionKeys.ts).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "revoke_keys_of_revoked_device_sessions" },
      () => revokeKeysOfRevokedDeviceSessions("everyone"),
    ).catch((err) => {
      console.error("[Slock] Device session key revocation failed:", serializeErrorForLog(err));
    });
    // A security revoke of a web session (a password change or reset, the
    // account's retirement, a device login's revoke link) takes what it
    // approved through one-time grants and what it issued itself, and mails
    // the person once; this repairs one that failed after its commit. Never a
    // plain logout, never the session that changed the password
    // (securityRevokeCascade.ts).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "revoke_what_security_revoked_sessions_issued" },
      () => runSecurityRevokeCascade("security_revoked", "repair"),
    ).catch((err) => {
      console.error("[Slock] Security revoke cascade repair failed:", serializeErrorForLog(err));
    });
    // SSO domains (rfcs/083-server-sso.md §5.5): re-check each verified
    // domain daily, and hourly while its record is missing or lookups fail;
    // a confirmed absence unverifies it at once.
    runBackgroundWork(
      "server.background.maintenance",
      { site: "recheck_server_sso_domains" },
      () => recheckServerSsoDomains(),
    ).catch((err) => {
      console.error("[Slock] SSO domain re-check failed:", serializeErrorForLog(err));
    });
    // SSO sign-in legs past their 10-minute expiry (services/sso/ssoTransactions.ts).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "sweep_expired_sso_transactions" },
      () => sweepExpiredSsoTransactions(),
    ).catch((err) => {
      console.error("[Slock] SSO transaction sweep failed:", serializeErrorForLog(err));
    });
    // Failed turn notices past their 24-hour TTL or eligible for quota auto-resume (#proj-runtime:#139, #151).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "sweep_expired_agent_failed_turns" },
      () => sweepExpiredAgentFailedTurns(Date.now(), failedTurnAutoResumeDeps),
    ).catch((err) => {
      console.error("[Slock] Failed turn notice sweep failed:", serializeErrorForLog(err));
    });
    // SAML assertion IDs past the moment they could still be accepted (services/sso/ssoSaml.ts).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "sweep_expired_saml_assertions" },
      () => sweepExpiredSamlAssertions(),
    ).catch((err) => {
      console.error("[Slock] SAML assertion sweep failed:", serializeErrorForLog(err));
    });
    // Two-step verification recovery requests (services/secondFactor/recovery.ts):
    // expire the ones past their time (also expired lazily on read) and mail
    // "you can finish now" once per request whose 72-hour wait ended.
    runBackgroundWork(
      "server.background.maintenance",
      { site: "sweep_second_factor_recovery_requests" },
      () => sweepRecoveryRequests(),
    ).catch((err) => {
      console.error("[Slock] Two-step verification recovery sweep failed:", serializeErrorForLog(err));
    });
    // Agent API idempotency keys are valid for 24 hours; expired ledger rows
    // are only bounded by this sweep (bounded batches per tick).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prune_agent_api_idempotency_keys" },
      () => pruneExpiredAgentApiIdempotencyKeys(),
    ).catch((err) => {
      console.error("[Slock] Agent API idempotency key cleanup failed:", serializeErrorForLog(err));
    });
    // A Computer's runner keys, one per launch, revoked when it ends: deleted
    // 30 days later (bounded batches per tick, one replica at a time).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prune_revoked_runner_agent_credentials" },
      () => pruneRevokedRunnerAgentCredentials(),
    ).catch((err) => {
      console.error("[Slock] Revoked runner credential cleanup failed:", serializeErrorForLog(err));
    });
    // Marketplace review outbox rows, once delivered, are deleted 30 days
    // later; an undelivered one never is (bounded batches per tick, one
    // replica at a time).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prune_delivered_marketplace_review_outbox" },
      () => pruneDeliveredMarketplaceReviewOutbox(),
    ).catch((err) => {
      console.error("[Slock] Marketplace review outbox cleanup failed:", serializeErrorForLog(err));
    });
    // App Admin's review queues: one email to each Botiverse owner and admin
    // when something waits and something new arrived (or a day passed), at most
    // one digest per cycle across replicas (services/appAdminReviewDigest.ts; behind
    // app_admin_review_digest_v0).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "app_admin_review_digest" },
      () => checkAppAdminReviewDigest({ tracer: serverTracer.tracer }),
    ).catch((err) => {
      console.error("[Slock] App Admin review digest failed:", serializeErrorForLog(err));
    });
    // App installation tokens (10-minute TTL) are deleted 7 days after expiry
    // (bounded batches per tick, one replica at a time).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prune_expired_app_installation_tokens" },
      () => pruneExpiredAppInstallationTokens(),
    ).catch((err) => {
      console.error("[Slock] App installation token cleanup failed:", serializeErrorForLog(err));
    });
    // Voice dictation per-stream settlement idempotency rows are deleted after
    // 7 days (bounded batches per tick, advisory-locked across replicas).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prune_voice_dictation_settlements" },
      () => pruneExpiredVoiceDictationSettlements(),
    ).catch((err) => {
      console.error("[Slock] Voice dictation settlement cleanup failed:", serializeErrorForLog(err));
    });
    // Who a joint disconnect removed (joint_membership_removals) is kept 90
    // days after its cleanup completed, then deleted; an unfinished
    // departure's rows never are (bounded batches per tick, one replica at a time).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prune_completed_joint_membership_removals" },
      () => pruneCompletedJointMembershipRemovals(),
    ).catch((err) => {
      console.error("[Slock] Joint membership removal cleanup failed:", serializeErrorForLog(err));
    });
    // The Feishu callback inbox (feishuBridgeIngressRetention.ts, design 2.4): finished rows compact to
    // dedupe after 30 days, dedupe and erased quarantine after 30 more, discard receipts after 7 days.
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prune_feishu_ingress" },
      () => pruneFeishuIngress(),
    ).catch((err) => {
      console.error("[Slock] Feishu ingress cleanup failed:", serializeErrorForLog(err));
    });
    // IM bridge outbound (Slack and Feishu; externalOutboundSnapshotRetention.ts): the message text in a
    // delivery's render snapshot is cleared 7 days after a final state (card messages: 21 days after sending);
    // also samples the gauges of deliveries waiting for a person (bounded batches per tick, one replica at a time).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prune_external_outbound_render_snapshots" },
      () => pruneExternalOutboundRenderSnapshots(),
    ).catch((err) => {
      console.error("[Slock] External outbound snapshot cleanup failed:", serializeErrorForLog(err));
    });
    // Computer outage occurrences, once closed (recovered or suppressed), are
    // deleted 30 days later; an open one never is (bounded batches per tick,
    // one replica at a time).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prune_closed_computer_outage_occurrences" },
      () => pruneClosedComputerOutageOccurrences(),
    ).catch((err) => {
      console.error("[Slock] Computer outage occurrence cleanup failed:", serializeErrorForLog(err));
    });
    // Agent token usage keeps 90 days (agentUsageService.ts; bounded batches, one replica at a time).
    runBackgroundWork("server.background.maintenance", { site: "prune_agent_usage_daily" }, () => pruneAgentUsage()).catch((err) => {
      console.error("[Slock] Agent usage cleanup failed:", serializeErrorForLog(err));
    });
    // First-party apps' maintenance (apps/firstPartyApps.ts: FirstPartyApp.jobs.maintenance; bounded work per tick).
    for (const job of firstPartyAppMaintenanceJobs()) {
      runBackgroundWork("server.background.maintenance", { site: job.site }, job.run).catch((err) => {
        console.error(`[Slock] ${job.app} ${job.site} failed:`, serializeErrorForLog(err));
      });
    }
    // Object files (services/objectFiles.ts): drafts unclaimed for an hour and a
    // soft-deleted server's files are let go, then the bytes of let-go files
    // deleted, those whose delete after the app's commit failed included
    // (bounded batches per tick; nothing without the app-content bucket).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "sweep_object_files" },
      () => sweepObjectFiles(),
    ).catch((err) => {
      console.error("[Slock] Object file sweep failed:", serializeErrorForLog(err));
    });
    // Object events (Activity, technical design §7) are kept 90 days (bounded batches per tick).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prune_object_events" },
      () => pruneObjectEvents(),
    ).catch((err) => {
      console.error("[Slock] Object event cleanup failed:", serializeErrorForLog(err));
    });
    // Worker timelines (docs/contracts/worker-events.md) are kept 7 days (bounded batches per tick).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prune_agent_worker_events" },
      () => pruneAgentWorkerEvents(),
    ).catch((err) => {
      console.error("[Slock] Worker timeline cleanup failed:", serializeErrorForLog(err));
    });
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prune_message_revisions" },
      () => pruneExpiredMessageRevisions(),
    ).catch((err) => console.error("[Slock] Message revision cleanup failed:", serializeErrorForLog(err)));
    // Card messages' revisions (RFC 082 §4.5) are kept 44 days after the
    // message was sent; the message keeps its current card (bounded batches per tick).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prune_message_card_revisions" },
      () => pruneMessageCardRevisions(),
    ).catch((err) => {
      console.error("[Slock] Card message revision cleanup failed:", serializeErrorForLog(err));
    });
    // Events apps send to agents are kept 30 days after they expire (Agent
    // panel history); only this sweep bounds the table (bounded batches per tick).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prune_agent_app_events" },
      () => pruneExpiredAgentAppEvents(),
    ).catch((err) => {
      console.error("[Slock] Agent app event cleanup failed:", serializeErrorForLog(err));
    });
    // Events apps send to agents still undelivered 7 days after creation are
    // marked expired (#proj-apps:#141; APP_EVENT_STALE_EXPIRY_MODE: dry_run
    // by default, counts only; apply marks them). Status only, bounded batches.
    runBackgroundWork(
      "server.background.maintenance",
      { site: "expire_undelivered_agent_app_events" },
      async () => {
        const result = await expireUndeliveredAgentAppEvents();
        if (result.events > 0) {
          console.log(`[Slock] Undelivered agent app events past 7 days (${result.mode}): ${result.events} events, ${result.agents} agents${result.capped ? ", more next run" : ""}`);
        }
      },
    ).catch((err) => {
      console.error("[Slock] Undelivered agent app event expiry failed:", serializeErrorForLog(err));
    });
    // An agent's follow or unfollow of an App Topic is kept 30 days after the
    // Topic's last event expires; then a reused ref is a new Topic (RFC 081 §15.10).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "prune_app_topic_choices" },
      () => pruneLapsedAppTopicChoices(),
    ).catch((err) => {
      console.error("[Slock] App Topic choice cleanup failed:", serializeErrorForLog(err));
    });
    // change_log (incremental sync) partitions: created 14 days ahead, dropped
    // after the 7-day retention. Idempotent; one replica at a time.
    runBackgroundWork(
      "server.background.maintenance",
      { site: "change_log_maintain" },
      () => runChangeLogMaintenance(),
    ).catch((err) => {
      console.error("[Slock] change_log maintenance failed:", { ...serializeErrorForLog(err), sqlstate: sqlState(err) });
    });
    // Account deletions whose grace period is over: retire and scrub the
    // account, then delete the person's data in bounded batches, resuming
    // next run (services/accountDeletion/cleanup.ts). SKIP LOCKED and a lease
    // keep replicas off each other's requests.
    runBackgroundWork(
      "server.background.maintenance",
      { site: "account_deletion_cleanup" },
      () => runAccountDeletionCleanup({ deps: { orchestrator: agentOrchestrator, io } }),
    ).catch((err) => {
      console.error("[Slock] Account deletion cleanup failed:", serializeErrorForLog(err));
    });
    // Data exports (services/dataExport/maintenance.ts): expire ready archives
    // past 7 days, fail stuck jobs, delete what ended jobs left in storage, and
    // abort multipart uploads under data-exports/ that no running job owns.
    runBackgroundWork(
      "server.background.maintenance",
      { site: "data_export_maintenance" },
      () => runDataExportMaintenance(),
    ).catch((err) => {
      console.error("[Slock] Data export maintenance failed:", serializeErrorForLog(err));
    });
    // Closed servers past 30 days, behind the closed_server_purge flag: a
    // server with the variant `delete` is purged (on the primary, under a
    // lease, within the run's guards: services/closedServerPurgeDelete.ts);
    // one with no variant or `count` is only counted (read-only transactions
    // on the replica when configured). One run per hour across replicas, at
    // most 5 minutes, never in a quiet time (services/closedServerPurge.ts).
    runBackgroundWork(
      "server.background.maintenance",
      { site: "closed_server_purge" },
      // auth.revoke for a closed server's Slack installs goes through the bridge runtime (it holds the cipher).
      () => runClosedServerPurge({ revokers: { slackInstallToken: slackBridge ? (installId) => slackBridge.revokeInstallToken(installId) : undefined } }),
    ).catch((err) => {
      console.error("[Slock] Closed server purge failed:", serializeErrorForLog(err));
    });
  };
  // One replica runs each cycle, about once an hour, at a random point
  // (services/maintenanceCycle.ts, #proj-deploy:#14); before, every replica
  // ran all of it at start and then hourly from its own start.
  const maintenanceCycle = startMaintenanceCycle({ run: runMaintenance, tracer: serverTracer.tracer });

  const stopAttachmentUploadSessionCleanup = attachmentUploadSessionService
    ? startAttachmentUploadSessionCleanup(attachmentUploadSessionService, serverTracer.tracer)
    : () => {};
  const onMachineReadyAcceptedQuotaResume = (event: { machineId: string; serverId: string }) => {
    void triggerQuotaAutoResumeForMachine(event.machineId, failedTurnAutoResumeDeps).catch((err) => {
      console.error("[Slock] Quota auto-resume on machine ready failed:", serializeErrorForLog(err));
    });
  };
  agentOrchestrator.on("machine:ready-accepted", onMachineReadyAcceptedQuotaResume);
  const stopFailedTurnExpirySweeper = startFailedTurnExpirySweeper(serverTracer.tracer, failedTurnAutoResumeDeps);
  // The read model's position (#raft-architecture:#70): about one
  // read_model_heartbeats row a second, deduplicated across instances, for
  // RisingWave to ingest. Only where this server reads RisingWave.
  const stopReadModelHeartbeatWriter = isRisingWaveConfigured() ? startReadModelHeartbeatWriter() : () => {};
  // Thumbnails made after the upload: direct uploads' (task #57) and the
  // multipart ones the inline attempt lost to a busy decoder (#75 step 3,
  // rows only written with SLOCK_ATTACHMENT_THUMBNAIL_RETRY=1). One worker over
  // both; concurrency bounded by the peak-memory measurement
  // (ATTACHMENT_THUMBNAIL_CONCURRENCY).
  const thumbnailSourceStorage = getStorage();
  const thumbnailSources: AttachmentThumbnailSource[] = [
    ...(attachmentUploadSessionService ? [directUploadThumbnailSource] : []),
    multipartThumbnailSource,
  ];
  const attachmentThumbnailWorker = thumbnailSourceStorage
    ? startAttachmentThumbnailWorker({
      storage: thumbnailSourceStorage,
      cdnStorage: getCdnStorage(),
      notifyMessagesUpdated: async (messageIds) => {
        for (const messageId of messageIds) {
          await emitAttachmentPreviewMessageUpdate(io, messageId).catch((err) => {
            console.error("[attachment-thumbnail] message update broadcast failed", { messageId, err });
          });
        }
      },
    }, thumbnailSources, { concurrency: ATTACHMENT_THUMBNAIL_CONCURRENCY, tracer: serverTracer.tracer })
    : null;
  if (attachmentThumbnailWorker) kickDirectUploadThumbnails = attachmentThumbnailWorker.kick;
  // sha256 of agents' direct uploads, read back after completion
  // (#wg-agent-migration:#32); streams, so bounded by concurrency and a read timeout.
  const directUploadContentHashWorker = attachmentUploadSessionService && thumbnailSourceStorage
    ? startDirectUploadContentHashWorker({ storage: thumbnailSourceStorage }, { tracer: serverTracer.tracer })
    : null;
  if (directUploadContentHashWorker) kickDirectUploadContentHashes = directUploadContentHashWorker.kick;
  // Disabled by default until artifact inventory/parity and the rollout
  // capability authorize physical lifecycle work.
  const stopAttachmentLifecycleSweep = startAttachmentLifecycleSweep({ tracer: serverTracer.tracer });

  // Reminder arm watchdog: resyncs missing Computer armed(revision) receipts.
  // It never fires/wakes; due-time authority is Computer-local.
  const reminderArmWatchdog = startReminderArmWatchdog({ orchestrator: agentOrchestrator, tracer: serverTracer.tracer });
  // Off unless REMINDER_APP_CLIENT_ID / _IMPORT_URL / _IMPORT_TOKEN are set; then dry-run on allowlisted servers by default.
  const reminderAppMigrationWorker = startReminderAppMigrationWorker({ tracer: serverTracer.tracer });
  // Unified notifications: the 15 s fallback drain of notification_outbox and its daily sweep.
  // Push provider credentials and connections, ahead of the first drain; never blocks the start.
  void warmNotificationTransports();
  const notificationDispatcher = startNotificationDispatcher({ io, tracer: serverTracer.tracer });
  const readMutationWorker = startReadMutationWorker({ tracer: serverTracer.tracer });
  const appNotificationDeliveryWorker = startAppNotificationDeliveryWorker({ tracer: serverTracer.tracer });
  // Rechecks idle and suspended App link preview domain proofs every 15 minutes.
  const appLinkPreviewRecheckWorker = startAppLinkPreviewRecheckWorker({ tracer: serverTracer.tracer });
  const appSumoReconciliationWorker = startAppSumoReconciliationWorker();
  // `product_feedback:unread` pushes (and `product_feedback:app_unread` for
  // each mobile source's app): one run a minute per app across replicas reads
  // the Hands reporter change feed and pushes a reporter's unread total when a
  // ticket of theirs got a new public reply. Off unless
  // HANDS_FEEDBACK_UNREAD_RECONCILE_ENABLED=true.
  const productFeedbackUnreadReconcileWorker = startProductFeedbackUnreadReconcileWorker({ tracer: serverTracer.tracer });
  // Interactive link cards: the first-send deadline, view, reconciliation and trim sweeps, once a minute
  // (RFC 076 §3.7, §5.2); a moved operation is hinted to its viewer (§6.8).
  const linkCardSweepWorker = startLinkCardSweepWorker({ tracer: serverTracer.tracer, io });
  // `server:features-changed`: polls the feature-flag config cursor that Feature Flag Admin bumps on
  // every write and tells this replica's sockets and Computers whose flags may have changed.
  // Computers get theirs spread over SLOCK_FEATURES_CHANGED_MACHINE_SPREAD_MS (default 5 min;
  // whole ms in [1, 1 h], anything else -> default): each re-fetch may restart idle agents, so
  // a change for every Server must not reach every Computer at once (#proj-raft-computer:#184).
  const featureFlagChangeNotifier = startFeatureFlagChangeNotifier({
    transport: socketIoFeaturesChangedTransport(io, agentOrchestrator),
    machineSpreadMs: machineSpreadMsFromEnv(),
    // `mcp_account_model` flipped for a Server: its running agents here get their config again
    // (#wg-apps-ux:#61; mcpAccountModelFlagPush.ts).
    onLocalChanges: mcpAccountModelFlagChangeHandler({
      listLocalMachineServers: () => agentOrchestrator.listLocalMachineServers(),
      applyAgentConfig: (agentId) => agentOrchestrator.applyAgentConfig(agentId),
    }),
  });
  const agentInboxPushWorker = startAgentInboxPushWorker({
    agentOrchestrator,
    tracer: serverTracer.tracer,
    // A stopped registration tells the agent's owner, in their DM with the agent.
    notifyOwner: ({ agentId, cause }) => postAgentActionRequiredNotice(io, agentOrchestrator, {
      agentId,
      notice: { kind: "inbox_push_paused", cause },
    }),
  });
  // Managed agents' app events whose push was lost (computer offline): safety-net
  // sweep over this replica's connected computers. Off by default: it runs only with
  // THIRD_PARTY_EVENT_REDELIVERY_SWEEP_ENABLED=true (and not THIRD_PARTY_EVENT_REDELIVERY_ENABLED=false).
  const thirdPartyEventRedeliveryWorker = startThirdPartyEventRedeliveryWorker({ agentOrchestrator });
  const raftbenchWorker = startRaftbenchWorker(agentOrchestrator);
  // First-party apps' interval jobs (apps/firstPartyApps.ts: FirstPartyApp.jobs.every),
  // their notices pushed through this orchestrator. One run per job at a time;
  // shutdown waits for the runs in flight, so their pushes don't run against
  // a closing orchestrator and database.
  const firstPartyAppJobs = startFirstPartyAppIntervalJobs(agentOrchestrator);
  // Seat requests open longer than 7 days end, and what they held is cleared (task #10).
  const seatRequestExpiryWorker = startSeatRequestExpiryWorker(io, agentOrchestrator);
  // #wg-rbac:#79: completes a reset whose new launch never used its key.
  const resetIdleRevokeWorker = startResetIdleRevokeWorker();
  // Question cards past their expiresAt: each agent is told once, and the card stays open (soft expiry, #triage:#763);
  // other agents' cards past their 30 days are announced to their agents once (sweepExpiredActionCards).
  const questionCardExpiryWorker = startQuestionCardExpiryWorker(io, agentOrchestrator);
  const computerOutageNotificationWorker = startComputerOutageNotificationWorker();
  const agentMigrationReceiptOutboxWorker = startAgentMigrationReceiptOutboxWorker({
    io,
    orchestrator: agentOrchestrator,
  });
  const agentMigrationRemediationWorker = startAgentMigrationRemediationWorker({
    io,
    orchestrator: agentOrchestrator,
  });
  const hostedAgentMigrationImporterWorker = startHostedAgentMigrationImporterWorker({ io, orchestrator: agentOrchestrator });
  // Batch migration cards (#wg-agent-migration:#31): confirmed batches' moves, one at a time, under a lease per batch;
  // a move is done when the target reports the agent up (agent:runtime:ready, on the replica holding the target).
  const agentMigrationBatchExecutor = createAgentMigrationBatchExecutor({
    io,
    orchestrator: agentOrchestrator,
    provisioner: () => migrationTransferProvisionerOf(app),
    reporter: threadReplyBatchReporter({ io, orchestrator: agentOrchestrator }),
  });
  agentOrchestrator.on(AGENT_RUNTIME_READY_EVENT, ({ agentId, machineId }: { agentId: string; machineId: string }) => {
    void agentMigrationBatchExecutor.onAgentRuntimeReady(agentId, machineId)
      .catch((err) => console.error("[migration-batch] runtime-ready handling failed:", err instanceof Error ? err.message : err));
  });
  const agentMigrationBatchWorker = agentMigrationBatchExecutor.start();
  // RFC 073: recover durable tasks whose inline run was lost. Off unless DURABLE_TASKS_ENABLED=true.
  const durableTaskRecovery = startDurableTaskRecovery({ registry: durableTaskRegistry, tracer: serverTracer.tracer });
  configureJointDepartureEffects(jointMembershipDepartureEffects(agentOrchestrator));
  // This registered denial-cleanup kind must recover on every replica even if
  // the unrelated legacy durable-task environment switch is disabled.
  const jointDepartureRecovery = startDurableTaskRecovery({ registry: jointDepartureRegistry, tracer: serverTracer.tracer, enabled: true });
  // A joint whose host side emptied is archived for every side (same rule: always recovered).
  configureJointHostSideArchiveEffects({ io, orchestrator: agentOrchestrator });
  const jointHostSideArchiveRecovery = startDurableTaskRecovery({ registry: jointHostSideArchiveRegistry, tracer: serverTracer.tracer, enabled: true });
  // Ended migrations' bundle chunks deleted from object storage (services/agentMigrationChunkCleanup.ts): always, as above.
  const agentMigrationChunkCleanupRecovery = startDurableTaskRecovery({ registry: agentMigrationChunkCleanupRegistry, tracer: serverTracer.tracer, enabled: true });
  // A migration's starter told how it ended, in their DM with the agent (services/agentMigrationStarterNotice.ts): always, as above.
  configureAgentMigrationStarterNoticeEffects({ io, orchestrator: agentOrchestrator });
  const agentMigrationStarterNoticeRecovery = startDurableTaskRecovery({ registry: agentMigrationStarterNoticeRegistry, tracer: serverTracer.tracer, enabled: true });
  // Desktop app MCP sign-ins nobody finished (services/managedMcpOAuthAppAttemptCleanup.ts, #proj-desktop:#63): always, as above.
  const managedMcpOAuthAppAttemptCleanupRecovery = startDurableTaskRecovery({ registry: managedMcpOAuthAppAttemptCleanupRegistry, tracer: serverTracer.tracer, enabled: true });
  // Retired server-admin notices: queued rows are drained (completed, nothing sent), always, as above.
  const serverAdminNoticeRecovery = startDurableTaskRecovery({ registry: serverAdminNoticeRegistry, tracer: serverTracer.tracer, enabled: true });
  // App Admin review digest emails whose send failed or was lost, one per recipient (services/appAdminReviewDigest.ts): always, as above.
  // Prune and observe hourly: the other recoveries already do both every pass.
  const appAdminReviewDigestRecovery = startDurableTaskRecovery({ registry: appAdminReviewDigestRegistry, tracer: serverTracer.tracer, enabled: true, maintenanceIntervalMs: 60 * 60_000 });
  // The data export kinds this process writes (docs/development/data-export.md); still behind data_export_v0.
  dataExportProducers.register(personalDataExportProducer).register(serverDataExportProducer);
  // Data exports whose inline run was lost (services/dataExport/runner.ts): always, as above.
  const dataExportRecovery = startDurableTaskRecovery({ registry: dataExportTaskRegistry, tracer: serverTracer.tracer, enabled: true });
  // Pending conversion commands and external invites connecting: every 500 ms (channelConversionWorker.ts).
  const conversionWorker = startChannelConversionWorker(sourceChannelId => emitChannelConversionState(io, sourceChannelId),
    slackBridge?.revalidateChannelPrivacy, serverTracer.tracer,
    connection => publishExternalConnection({ io, orchestrator: agentOrchestrator }, connection));
  // Conversion jobs: their durable tasks' own lane (channelConversionTasks.ts), always, as above;
  // a slice that moved a job wakes the connect pass (its connection goes on at once).
  const conversionTaskLane = startChannelConversionTaskLane({
    onProgress: async job => {
      applyChannelConversionAudienceRealtimeCutover(io, await getChannelConversionAudienceCutover(job.id));
      if (job.status === "done" || job.status === "canceled" || job.status === "failed") await emitChannelConversionCompletion(io, job.id, job.sourceChannelId);
      else await emitChannelConversionState(io, job.sourceChannelId);
    },
    tracer: serverTracer.tracer,
    onSliceEnd: changed => { if (changed) conversionWorker.wake(); },
  });
  const channelMembershipRoleOutboxWorker = startChannelMembershipRoleOutboxWorker({ io, tracer: serverTracer.tracer });
  // Marketplace review decisions (App Admin's): agent:deleted and the credential revocation
  // signal for removed bots, permission-updates:changed; every 5 s, oldest-age gauge alongside.
  const marketplaceReviewOutboxWorker = startMarketplaceReviewOutboxWorker({ sinks: marketplaceReviewSinks, tracer: serverTracer.tracer });
  const agentRuntimeProvisionWorker = startAgentRuntimeProvisionWorker({ tracer: serverTracer.tracer });
  // antiproton held-call approvals: the reconcile of each configured target (none: idle).
  const agentRuntimeApprovalWorker = startAgentRuntimeApprovalWorker({ io });

  // Start Prometheus metrics endpoint
  startMetricsServer();

  // Open a few primary PG connections before the load balancer can route
  // here, so a deploy's reconnect storm does not find an empty pool. Bounded
  // and never throws; see db/poolPrewarm.ts.
  await prewarmPrimaryPool();

  // Start continuous 10ms CPU profiling before `server.listen` accepts traffic
  // when selected by CONTINUOUS_CPU_PROFILE_PERCENT, so V8's initial function-table
  // walk finishes before `/health` or `/livez` serves requests.
  const continuousCpuProfiler = startContinuousCpuProfilerFromEnv(serverTracer.tracer, {
    env: process.env,
    serviceInstanceId: traceDeploymentIdentity.serviceInstanceId,
  });

  // GeoIP for `ga` and `relay` visitors (lib/geoIp.ts): started in the
  // background without blocking `listen`, so S3 download latency never eats
  // into ECS's 60s health_check_grace_period_seconds or slows rolling deploys.
  // Until the verified `.mmdb` opens and swaps in the reader, lookups return
  // null (`unknown` -> `ask`) and the build-timestamp gauge stays 0.
  void loadGeoIpDatabase().catch((err) => {
    console.warn("[GeoIP] unexpected background load failure:", err);
  });

  // The Global Accelerator listener (lib/gaIngressListener.ts): the same app
  // and upgrade handlers on GA_INGRESS_LOCAL_PORT, where requests are `ga`.
  // Unset: only PORT, as before.
  const gaIngress = createGaIngressListener(server, PORT);

  // RisingWave main-read target (#proj-deploy:#93): read the switch flag before
  // taking traffic, at most 2 s, so a task started during a switched period
  // serves from the flag's cluster from its first request.
  if (isRisingWaveConfigured()) await primeRisingWaveReadTarget();

  // Start server
  trackHttpServer(server);
  gaIngress?.server.listen(gaIngress.port, () => {
    console.log(`[Slock] GA ingress listening on http://localhost:${gaIngress.port}`);
  });
  server.listen(PORT, () => {
    slackBridge?.start();
    feishuBridge.inbound?.start();
    feishuBridge.outbound?.start();
    console.log(`[Slock] Server listening on http://localhost:${PORT}`);
    serverTracer.tracer.emitEvent("slock.server.started", { surface: "server" });
    const cpuProfileSampler = !continuousCpuProfiler && cpuProfileSummaryEnabled(process.env, traceDeploymentIdentity.serviceInstanceId)
      ? startCpuProfileSummarySampler(serverTracer.tracer, {
          instanceKey: traceDeploymentIdentity.serviceInstanceId,
          saturationUtilization: cpuProfileSaturationUtilization(process.env),
        })
      : null;
    const emfAutoscalingMetrics = startEmfAutoscalingMetricsFromEnv(process.env);
    startEventLoopDelaySampler(serverTracer.tracer, undefined, () => ({
      machine_connections: agentOrchestrator.machineConnectionCount,
      ...countSocketClients(io.of("/").sockets.values()),
    }), cpuProfileSampler || emfAutoscalingMetrics ? (sample, profiling) => {
      cpuProfileSampler?.observe(sample, profiling);
      emfAutoscalingMetrics?.observe(sample, profiling);
    } : undefined);
    startProcessMemorySampler(serverTracer.tracer);
    startNodeDiagFromEnv(serverTracer.tracer);
    void startProductionDiagTrial(serverTracer.tracer, process.env, async () => {
      const redis = getRedis();
      if (redis.status !== "ready") {
        console.warn("[Slock] node-diag trial skipped: Redis not ready");
        return false;
      }
      return await redis.set("slock:prod:node-diag:single-56-v1", "claimed", "NX") === "OK";
    });
    startEventLoopStallDetector(serverTracer.tracer);
    startDbLatencyProbe(serverTracer.tracer);
    startReplicationSlotMonitor();
    startPgActivityMonitor();
    // Pre-warm one preview worker so the first xlsx preview request does not
    // pay the spawn+compile cost. Fire-and-forget: warmup failure must never
    // take startup down.
    try {
      warmupServerWorkerPool();
    } catch (err) {
      console.warn("[Slock] Worker pool warmup failed:", err);
    }
  });

  // Going-away phase (task #261): when ECS begins draining this task, close
  // long-lived connections deliberately — daemon WebSockets get 1001
  // (going-away) so daemons reconnect to a healthy task within their normal
  // 0–5s jitter instead of being hard-cut by the ALB at deregistration
  // expiry, and SSE streams are ended so those clients reconnect
  // immediately. Idempotent: the drain detector fires it early and SIGTERM
  // re-runs it as a fallback. Must only run once draining has started, or
  // reconnecting daemons would be routed back onto this task.
  // Bounded exit. Long-lived connections were already closed by the
  // going-away phase, so the drain above should settle in milliseconds;
  // the deadline only covers stragglers and must stay below the ECS task
  // stopTimeout (30s by default), after which SIGKILL cuts us anyway.
  const shutdownDeadlineMs = Number(process.env.SLOCK_SHUTDOWN_DEADLINE_MS) || 25_000;
  // Total budget for the going-away stagger. Daemons below computer-v1.0.38
  // have no reconnect jitter (fixed ~1s), so this stagger is the only thing
  // spreading their reconnects. Sized with the ALB deregistration delay,
  // which is the window it runs inside (task #261).
  const drainSpreadMs = Number(process.env.SLOCK_DRAIN_CLOSE_SPREAD_MS) || DEFAULT_DRAIN_CLOSE_SPREAD_MS;

  // Background workers stop at drain start, not at SIGTERM: the ECS drain
  // fires ~5.5 min before exit, and until then the draining task's loops ran
  // next to the new tasks' and doubled background DB load for the whole
  // drain (v1.21.21 cutover, #proj-o11y:45a2b4f2). Every worker here claims
  // its work from the DB (lease / SKIP LOCKED / version check) or delivers
  // through cross-replica routing, so the healthy tasks pick it up within one
  // poll interval. Idempotent: shutdown() calls it again.
  let backgroundWorkersStopped: Promise<void> | null = null;
  const stopBackgroundWorkers = (): Promise<void> => {
    if (backgroundWorkersStopped) return backgroundWorkersStopped;
    maintenanceCycle.stop();
    agentOrchestrator.stopGlobalSweeps();
    stopAttachmentUploadSessionCleanup();
    agentOrchestrator.off("machine:ready-accepted", onMachineReadyAcceptedQuotaResume);
    stopFailedTurnExpirySweeper();
    stopReadModelHeartbeatWriter();
    attachmentThumbnailWorker?.stop();
    directUploadContentHashWorker?.stop();
    stopAttachmentLifecycleSweep();
    reminderArmWatchdog.stop();
    seatRequestExpiryWorker.stop();
    resetIdleRevokeWorker.stop();
    questionCardExpiryWorker.stop();
    agentRuntimeApprovalWorker.stop();
    reminderAppMigrationWorker.stop();
    // Stops the timers now; shutdown waits (bounded) for a maintenance pass in flight.
    const notificationSweepStopped = notificationDispatcher.stop();
    readMutationWorker.stop();
    appNotificationDeliveryWorker.stop();
    appLinkPreviewRecheckWorker.stop();
    const appSumoStopped = appSumoReconciliationWorker.stop();
    const productFeedbackUnreadReconcileStopped = productFeedbackUnreadReconcileWorker.stop();
    setAppSumoPlanChangeSink(null);
    linkCardSweepWorker.stop();
    featureFlagChangeNotifier.stop();
    agentInboxPushWorker.stop();
    // Stops the timer now; shutdown waits (bounded) for the sweep pass in flight.
    const thirdPartyEventRedeliveryStopped = thirdPartyEventRedeliveryWorker.stop();
    raftbenchWorker.stop();
    const firstPartyAppJobsStopped = firstPartyAppJobs.stop();
    computerOutageNotificationWorker.stop();
    agentMigrationReceiptOutboxWorker.stop();
    agentMigrationRemediationWorker.stop();
    agentMigrationBatchWorker.stop();
    hostedAgentMigrationImporterWorker.stop();
    durableTaskRecovery.stop();
    jointDepartureRecovery.stop();
    jointHostSideArchiveRecovery.stop();
    agentMigrationChunkCleanupRecovery.stop();
    agentMigrationStarterNoticeRecovery.stop();
    managedMcpOAuthAppAttemptCleanupRecovery.stop();
    serverAdminNoticeRecovery.stop();
    appAdminReviewDigestRecovery.stop();
    dataExportRecovery.stop();
    channelMembershipRoleOutboxWorker.stop();
    marketplaceReviewOutboxWorker.stop();
    // Stops claiming now; shutdown waits (bounded) for the provider call in flight.
    backgroundWorkersStopped = Promise.all([
      notificationSweepStopped,
      agentRuntimeProvisionWorker.stop(),
      thirdPartyEventRedeliveryStopped,
      appSumoStopped,
      productFeedbackUnreadReconcileStopped,
      // App-event reconnect passes started by a `ready` (bounded wait).
      agentOrchestrator.awaitThirdPartyEventReconnectPasses(),
      firstPartyAppJobsStopped,
      // Stop bridge polling loops at drain start while keeping HTTP admission/reaction handlers alive until SIGTERM (#proj-deploy:#71).
      slackBridge?.stopWorkers(),
      feishuBridge.inbound?.stopWorkers(),
      feishuBridge.outbound?.stopWorkers(),
    ]).then(() => undefined);
    conversionWorker.stop();
    conversionTaskLane.stop();
    hostedCindyRecapWorker.stop();
    hostedRuntimeDailySpendWorker.stop();
    onboardingFunnelWorker.stop();
    return backgroundWorkersStopped;
  };

  let goingAwayStarted = false;
  // The browser (Socket.IO + SSE) going-away spreads and voice dictation two-tier drain;
  // shutdown waits for them before closing what is still open. They never reject (each is observed).
  let browserDrainSpreads: Promise<unknown> = Promise.resolve();
  let voiceLiveDrain: Promise<unknown> = Promise.resolve();
  const beginGoingAway = (trigger: "ecs_drain" | "signal", source: DrainSignalSourceName | "sigterm") => {
    if (goingAwayStarted) return;
    goingAwayStarted = true;
    // First, before the snapshots below: from here on the Socket.IO
    // handshake, `/daemon/connect` and the SSE stream refuse new connections
    // with 503 (services/drainState.ts). The ALB still routes new connections
    // here for a few seconds after the drain starts, and one accepted then is
    // outside every snapshot and got hard-cut at deregistration expiry
    // (deployment thread 3f292dc3).
    markDraining();
    // Two-tier drain for Raft-internal voice dictation (#wg-live:#67): close idle
    // warm v3 sockets with 1001 immediately, refuse new streams with 503, and let
    // active speaking utterances finish cleanly within the grace window.
    const voiceLiveGraceMs = trigger === "ecs_drain"
      ? DEFAULT_VOICE_LIVE_DRAIN_GRACE_MS
      : Math.min(DEFAULT_VOICE_LIVE_DRAIN_GRACE_MS, Math.max(0, shutdownDeadlineMs - 5_000));
    voiceLiveDrain = drainRaftVoiceLiveCore({ graceMs: voiceLiveGraceMs }).catch((err: unknown) => {
      console.warn("[Slock] Drain going-away: voice dictation drain failed:", err);
    });
    // The SIGTERM fallback must finish its stagger before the deadline;
    // the ECS-drain trigger fires minutes early and can afford the full
    // configured spread.
    const spreadMs = trigger === "ecs_drain"
      ? drainSpreadMs
      : Math.min(drainSpreadMs, Math.max(0, shutdownDeadlineMs - 5_000));
    // `drain_trigger_source` is the acceptance signal for the drain window
    // (task #268): the drained side must read `control_plane`. `metadata`
    // means the control-plane probe never fired (IAM not applied, API
    // unreachable) and the drain ran at the ALB cut, i.e. too late.
    console.log(`[Slock] Entering drain: sending going-away to long-lived connections (trigger=${trigger}, drain_trigger_source=${source}, spreadMs=${spreadMs})`);
    serverTracer.tracer.emitEvent("slock.server.drain_started", {
      surface: "server",
      attrs: { drain_trigger: trigger, drain_trigger_source: source, drain_spread_ms: spreadMs },
    });
    // One structured event per spread, so the measured span reaches ScopeDB
    // with drain_started (the console lines only reach CloudWatch) and every
    // cutover can be checked without AWS access: span_ms should be close to
    // drain_spread_ms, and outcome "failed" should never appear.
    // It runs inside the spreads' .then/.catch, so it must never throw: a
    // throw from the .catch would be an unobserved rejection (#426).
    const emitDrainSpread = (kind: "machine" | "sse" | "browser", result: { closed: number; spanMs: number } | null, err?: unknown) => {
      try {
        serverTracer.tracer.emitEvent("slock.server.drain_spread", {
          surface: "server",
          attrs: {
            drain_trigger: trigger,
            drain_spread_kind: kind,
            drain_spread_ms: spreadMs,
            outcome: result ? "ok" : "failed",
            ...(result ? { closed: result.closed, span_ms: result.spanMs } : { error_class: err instanceof Error ? err.name : typeof err }),
          },
        });
      } catch {
        // Telemetry only; the console line above already recorded it.
      }
    };
    void agentOrchestrator.closeMachineConnectionsForDrain({ spreadMs }).then(({ closed, spanMs }) => {
      // Measured values, not configured ones: the acceptance readings for
      // task #261 compare the actual span against the configured budget.
      console.log(`[Slock] Drain going-away: closed ${closed} machine connection(s), actual span ${spanMs}ms (configured spreadMs=${spreadMs})`);
      emitDrainSpread("machine", { closed, spanMs });
    }).catch((err: unknown) => {
      console.warn("[Slock] Drain going-away: machine connection spread failed:", err);
      emitDrainSpread("machine", null, err);
    });
    // Browser tabs (Socket.IO and SSE) get the same spread as daemons. Each
    // reconnect reloads the page's data (machines, agents, messages/sync,
    // inbox), and closing them all at once on every old task put that whole
    // reload on Neon in one second (#proj-o11y:7c3aaf2e). New streams and
    // sockets are refused from here on (markDraining above), so the snapshot
    // is the whole set apart from a request already past its check; shutdown
    // closes those (closeRemainingConnections).
    const sseSpread = spreadClosesForDrain(sharedSseStreamRegistry.snapshot(), (res) => sharedSseStreamRegistry.end(res), { spreadMs }).then(({ closed, spanMs }) => {
      console.log(`[Slock] Drain going-away: ended ${closed} SSE stream(s), actual span ${spanMs}ms (configured spreadMs=${spreadMs})`);
      emitDrainSpread("sse", { closed, spanMs });
    }).catch((err: unknown) => {
      console.warn("[Slock] Drain going-away: SSE stream spread failed:", err);
      emitDrainSpread("sse", null, err);
    });
    // Close each browser socket's transport rather than disconnecting it at
    // the Socket.IO layer: a server-side disconnect ("io server disconnect")
    // is the one case socket.io-client does NOT reconnect from, so every open
    // tab stayed offline after each deploy until refocused. A transport close
    // is reconnected automatically, with the client's own jittered backoff.
    const browserSpread = spreadClosesForDrain(io.of("/").sockets.values(), (socket) => {
      if (!socket.connected) return false;
      socket.conn.close();
      return true;
    }, { spreadMs }).then(({ closed, spanMs }) => {
      console.log(`[Slock] Drain going-away: closed ${closed} browser socket transport(s), actual span ${spanMs}ms (configured spreadMs=${spreadMs})`);
      emitDrainSpread("browser", { closed, spanMs });
    }).catch((err: unknown) => {
      console.warn("[Slock] Drain going-away: browser socket spread failed:", err);
      emitDrainSpread("browser", null, err);
    });
    browserDrainSpreads = Promise.all([sseSpread, browserSpread]);
    // Observed: a detached rejection would be the #426 failure shape.
    stopBackgroundWorkers().catch((err: unknown) => {
      console.warn("[Slock] Drain going-away: background worker stop failed:", err);
    });
    console.log("[Slock] Drain going-away: stopped background workers");
  };

  // The ALB severs connections to a draining target the moment the
  // deregistration delay expires, and ECS sends SIGTERM at roughly the same
  // moment, so a SIGTERM-triggered going-away can never beat the hard cut.
  // The signal has to come from the start of draining. Measured on staging
  // 2026-09-29 (task #268): the task's own metadata v4 endpoint only flips
  // DesiredStatus to STOPPED at the cut (+306..317 s, closed 0), while the
  // ECS control plane reports desiredStatus=STOPPED from drain start. So the
  // primary probe is DescribeTasks on this task (needs ecs:DescribeTasks on
  // the task role, modules/server-service), with the metadata endpoint as a
  // second path into the same latch. SLOCK_DRAIN_DETECTOR_DISABLED=1 is the
  // operational kill switch.
  // One event per connection refused while draining (services/drainState.ts):
  // the intentional 503s must be countable apart from real errors.
  setDrainRefusalSink((kind) => {
    serverTracer.tracer.emitEvent("slock.server.drain_refused", {
      surface: "server",
      attrs: { drain_refusal_kind: kind, reason: "server_draining" },
    });
  });

  const ecsMetadataUri = process.env.SLOCK_DRAIN_DETECTOR_DISABLED === "1"
    ? undefined
    : process.env.ECS_CONTAINER_METADATA_URI_V4;
  if (ecsMetadataUri) {
    startDrainCoordinator({
      metadataUri: ecsMetadataUri,
      onDrain: (source) => beginGoingAway("ecs_drain", source),
      onControlPlaneReadiness: (ready, reason) => {
        // Startup diagnostics, not the verdict: IAM is eventually consistent,
        // so the first probes after an apply may fail and then recover. The
        // acceptance reads drain_trigger_source on the drained side.
        console.log(`[Slock] drain_control_plane_ready=${ready}${ready ? "" : ` (${reason instanceof Error ? reason.message : String(reason)})`}`);
        serverTracer.tracer.emitEvent("slock.server.drain_control_plane_ready", { surface: "server", attrs: { drain_control_plane_ready: ready } });
      },
    }).catch((err: unknown) => {
      // Backstop only: startDrainCoordinator is written not to throw. An
      // unobserved rejection here would be the #426 failure shape (a detached
      // promise taking the process down), so it is observed and logged.
      console.warn("[Slock] Drain coordinator failed to start; drain will fall back to SIGTERM:", err);
    });
  }

  // Graceful shutdown — close WebSocket connections before exiting
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("[Slock] Shutting down...");
    stopContinuousCpuProfiler();
    // Fallback going-away: if the drain detector never fired (no metadata
    // endpoint, or the signal arrived without a drain window), close
    // long-lived connections now so they do not hold `server.close()` open
    // until the deadline.
    beginGoingAway("signal", "sigterm");
    // Already stopped at drain start on the ECS path; this returns the same promise.
    stopReplicaSealModeSync();
    const provisionWorkerStopped = stopBackgroundWorkers();
    // Leaves the same 5 s before the exit deadline as the SIGTERM spread,
    // for the close below and the Redis shutdown after it.
    const closeRemainingBy = Date.now() + Math.max(0, shutdownDeadlineMs - 5_000);
    shutdownServerRuntime({
      stopAcceptingHttp: async () => {
        const drain = (httpServer: typeof server) => new Promise<void>((resolve) => {
          httpServer.close((error) => {
            if (error) console.warn("[Slock] Failed to drain HTTP server:", error);
            resolve();
          });
        });
        // The main port and, when configured, the GA port: both drain together.
        await Promise.all([drain(server), gaIngress ? drain(gaIngress.server) : undefined]);
      },
      // Early-answered sends' post-commit chains (#proj-deploy:#67): waited for
      // within the deadline, before traces flush so their spans are written.
      // Those still running at the deadline are committed sends whose rest is
      // left to the existing recovery; the count says how many.
      settleWorkers: () => Promise.all([
        provisionWorkerStopped,
        drainDetachedSendChains(closeRemainingBy).then(({ pendingAtStart, pendingAtDeadline }) => {
          // Recorded on every shutdown while the switch is on, zero included:
          // a drain readout must tell "nothing was left" from "not recorded"
          // (#proj-deploy:#67 staging drill: an absent event was unreadable).
          if (readSendEarlyResponseMode() === "off" && pendingAtStart === 0) return;
          console.log(`[Slock] Shutdown: ${pendingAtStart} detached send chain(s) in flight, ${pendingAtDeadline} still pending at the deadline`);
          serverTracer.tracer.emitEvent("slock.server.send_detached_chains_drained", {
            surface: "server",
            attrs: { pending_at_shutdown: pendingAtStart, pending_after_drain: pendingAtDeadline },
          });
        }),
      ]).then(() => undefined),
      releaseMachineOwnership: async () => {
        const [orchestratorResult, slackBridgeResult] = await Promise.allSettled([
          agentOrchestrator.shutdown(),
          slackBridge?.stop() ?? Promise.resolve(),
          feishuBridge.inbound?.stop() ?? Promise.resolve(),
          feishuBridge.outbound?.stop() ?? Promise.resolve(),
        ]);
        if (orchestratorResult.status === "rejected") {
          console.warn("[Slock] Failed to shutdown agent orchestrator:", orchestratorResult.reason);
        }
        if (slackBridgeResult.status === "rejected") {
          console.warn("[Slock] Failed to stop Slack Bridge:", slackBridgeResult.reason);
        }
      },
      // RFC-067: write queued product events and public visitor ids before
      // exit (best effort). Both, or a join's visitor row could be lost while
      // its public_page_server_joined row is kept (Tenny, #9870). Then the
      // last window of their outcome counts goes out with the traces.
      flushTraces: () => flushProductEventsBeforeExit({
        flushRows: () => Promise.allSettled([
          getProductEventSink(app)?.flush(),
          getPublicVisitorSink(app)?.flush(),
        ]),
        shutdownTracer: () => serverTracer.shutdown(),
      }),
      // Before shutdownSharedState: a browser socket still open once the
      // Redis adapter is gone silently misses every cross-replica emit
      // (deployment thread 3f292dc3). The going-away spread finishes first so
      // its pacing holds (on the SIGTERM fallback it is sized to end before
      // closeRemainingBy); what is left is a connection that got past its
      // drain check just before it was set, or one the spread skipped.
      closeRemainingConnections: async () => {
        let waitTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          Promise.all([browserDrainSpreads, voiceLiveDrain]),
          new Promise<void>((resolve) => {
            waitTimer = setTimeout(resolve, Math.max(0, closeRemainingBy - Date.now()));
          }),
        ]);
        clearTimeout(waitTimer);
        await shutdownRaftVoiceLiveCore().catch((err: unknown) => {
          console.warn("[Slock] Shutdown: failed to destroy voice dictation runtime:", err);
        });
        let sockets = 0;
        for (const socket of io.of("/").sockets.values()) {
          if (!socket.connected) continue;
          // Transport close, as in the spread: socket.io-client reconnects.
          socket.conn.close();
          sockets += 1;
        }
        let streams = 0;
        for (const res of sharedSseStreamRegistry.snapshot()) {
          if (sharedSseStreamRegistry.end(res)) streams += 1;
        }
        console.log(`[Slock] Shutdown: closed ${sockets} remaining browser socket transport(s) and ${streams} SSE stream(s) before Redis shutdown`);
      },
      shutdownSharedState: async () => { await historyReplica?.close(); await shutdownRedis(); },
      warn: (message, reason) => console.warn(`[Slock] ${message}:`, reason),
    }).then(() => {
      process.exit(0);
    }).catch((err) => {
      console.warn("[Slock] Failed to complete server shutdown:", err);
      process.exit(0);
    });
    // Bounded exit: long-lived connections were already closed by the
    // going-away phase, so the drain above should settle in milliseconds.
    // The deadline only covers stragglers; it must stay below the ECS task
    // stopTimeout (30s default) or SIGKILL cuts us anyway.
    setTimeout(() => process.exit(0), shutdownDeadlineMs).unref();
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

type EcsTaskMetadata = {
  Containers?: Array<{
    Networks?: Array<{
      IPv4Addresses?: string[];
    }>;
  }>;
};

async function resolveReplicaReplayEndpoint(port: number): Promise<string | null> {
  const configured = process.env.SLOCK_REPLICA_REPLAY_BASE_URL || process.env.REPLICA_REPLAY_BASE_URL;
  if (configured) return configured;

  const metadataUri = process.env.ECS_CONTAINER_METADATA_URI_V4;
  if (!metadataUri) return null;

  try {
    const response = await fetch(`${metadataUri}/task`, { signal: AbortSignal.timeout(2_000) });
    if (!response.ok) {
      console.warn(`[ReplicaRouter] ECS task metadata returned ${response.status}; replica replay endpoint disabled`);
      return null;
    }
    const task = await response.json() as EcsTaskMetadata;
    const privateIp = task.Containers
      ?.flatMap((container) => container.Networks ?? [])
      .flatMap((network) => network.IPv4Addresses ?? [])
      .find((ip) => Boolean(ip));
    if (!privateIp) {
      console.warn("[ReplicaRouter] ECS task metadata did not include a private IPv4 address; replica replay endpoint disabled");
      return null;
    }
    return `http://${privateIp}:${port}`;
  } catch (err) {
    console.warn("[ReplicaRouter] Failed to resolve ECS replica replay endpoint; replica replay disabled", err);
    return null;
  }
}

bootstrap().catch((err) => {
  console.error("[Slock] Fatal error:", err);
  process.exit(1);
});
