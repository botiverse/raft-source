export { verifyBundledPiBedrock, verifyBundledPiOAuth } from "./bundledPiOAuth";
export { verifyBundledKimiSdk } from "./drivers/index";
export { verifyBundledOarHost } from "./oarLoader";
import { forgetVoiceSessions, sweepIdleVoiceSessions, VOICE_SESSION_START_SWEEP_DELAY_MS, VOICE_SESSION_SWEEP_INTERVAL_MS } from "./agentVoiceSession";
import { isComputerUpgradeTargetVersion } from "./computerUpgradeTarget";
import { ComputerUpgradePrefetchWaiter } from "./computerUpgradePrefetch";
import { collectFeedbackDiagnosticsBundle, type ComputerReportIssueDiagnosticsExporter } from "./feedbackDiagnosticsBundle";
import { applyDaemonConnectAttemptTimeout } from "./connectAttemptTimeout";
import {
  observeRuntimeCliVersions,
  readRuntimeCliVersionState,
  runtimeCliVersionDrift,
  writeRuntimeCliVersionState,
} from "./runtimeCliVersionTracker";
import path from "node:path";
import { ComputerChecksService } from "./computerChecks/service";
import { readWorkspaceOwnerServerId, resolveWorkspaceDirectoryPath } from "./workspaces";
import { readVolumeCapacity } from "./volumeCapacity";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { accessSync } from "node:fs";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import type { AccountUsageSnapshot } from "@botiverse/oar";
import {
  hydrateRuntimeConfig,
  runtimeConfigCodexAccess,
  runtimeConfigToLaunchFields,
  type FeedbackTranscriptSessionLookup,
  runtimeSessionHomeEnvVars,
  createTraceScopeTracer,
  COMPUTER_CAPABILITY_SERVICE_IPC_UNREACHABLE,
  COMPUTER_CAPABILITY_SUPERVISOR_MUTATIONS,
  COMPUTER_CAPABILITY_UPGRADE_PREFETCH_V1,
  DAEMON_CAPABILITY_FEEDBACK_DIAGNOSTICS_BUNDLE,
  type FeedbackDiagnosticsBundleOutcome,
  clearClockTimeout,
  setClockTimeout,
  type ComputerUpgradePrefetchResult,
  clampComputerUpgradeDrain,
  DAEMON_CAPABILITY_COMPUTER_UPGRADE_DRAIN_V1,
  type ComputerUpgradeDrainRequest,
  currentDate,
  currentTimeMs,
  errorClassOf,
  errorCodeOf,
  formatTraceparent,
  getStaticRuntimeModelSourceSet,
  isRuntimeRetired,
  noopTracer,
  parseTraceparent,
  RUNTIMES,
  type ActiveSpan,
  type AgentConfig,
  type ComputerLastUpgradeReceipt,
  type ComputerInstallerRepairHint,
  type ComputerUpgradeScopeUnavailable,
  parseComputerUpgradeScope,
  type ComputerMigratedFrom,
  isComputerMigratedFrom,
  type LegacyCredentialExposureReport,
  type ComputerLifecycleExecutionAck,
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME,
  type AgentMigrationTransportLeaseMessage,
  type AgentMigrationTransportReady,
  type MachineToServerMessage,
  type MentionDeliveryTerminalErrorCode,
  type MachineShutdownReason,
  type RuntimeModelSourceOutcome,
  RUNTIME_MODEL_CATALOG_MAX_ENTRIES,
  type RuntimeAccountUsageProvider,
  type RuntimeAccountUsageSnapshot,
  type ServerToMachineMessage,
  type TraceContext,
  type TraceScope,
  type TraceSpanAttrContracts,
  type TraceStatus,
  type Tracer,
  DAEMON_CAPABILITY_SEQUENCED_STATUS,
  DAEMON_CAPABILITY_INTERRUPT_SUBAGENT,
  DAEMON_CAPABILITY_INTERRUPT_TURN,
  DAEMON_CAPABILITY_AGENT_SIDE_ASK,
  DAEMON_CAPABILITY_AGENT_VOICE_WORKER,
  DAEMON_CAPABILITY_CODEX_REALTIME_VOICE,
  DAEMON_CAPABILITY_RUNTIME_AUTH,
  DAEMON_CAPABILITY_RUNTIME_AUTH_V2,
  DAEMON_CAPABILITY_RUNTIME_AUTH_QWEN_PROVIDER,
  DAEMON_CAPABILITY_RUNTIME_AUTH_ANTIGRAVITY,
  DAEMON_CAPABILITY_RUNTIME_AUTH_ANTIGRAVITY_LOGOUT,
  DAEMON_CAPABILITY_RUNTIME_UPGRADE,
  DAEMON_CAPABILITY_RUNTIME_UPGRADE_BROKEN_CHECK,
  DAEMON_CAPABILITY_RUNTIME_INSTALL,
  DAEMON_CAPABILITY_RUNTIME_PREFLIGHT,
  DAEMON_CAPABILITY_RUNTIME_AUTH_PI,
  DAEMON_CAPABILITY_RUNTIME_AUTH_GROK,
  DAEMON_CAPABILITY_RUNTIME_AUTH_OPENCODE,
  DAEMON_CAPABILITY_RUNTIME_AUTH_MUSE,
  DAEMON_CAPABILITY_RUNTIME_AUTH_MINIMAX_CODE,
  DAEMON_CAPABILITY_RUNTIME_LIMIT_RESET,
  DAEMON_CAPABILITY_RUNTIME_ACCOUNT_USAGE_ANTIGRAVITY,
  DAEMON_CAPABILITY_RUNTIME_ACCOUNT_USAGE_ANTIGRAVITY_AUTO,
  DAEMON_CAPABILITY_RUNTIME_LIMIT_RESET_CLAUDE_KINDS,
  DAEMON_CAPABILITY_STARTUP_READINESS,
  SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_LIMIT_RESETS_V1,
  SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_CREDITS_V1,
  SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_UNSUPPORTED_REASON_V1,
  SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_WINDOW_SCOPE_V1,
  SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_WINDOW_SCOPE_V2,
  isRuntimeAccountUsageProvider,
  parseRuntimeAccountUsageAccountHomes,
  isRuntimeLimitResetIdempotencyKey,
  isRuntimeLimitResetKind,
  type RuntimeLimitResetIdempotencyKey,
  type RuntimeLimitResetsReadResult,
  withoutLimitResets,
  withoutModelsScopes,
  withoutCredits,
  withoutUnsupportedReasons,
  withoutWindowScopes,
  claudeFiveHourLimitOf,
  type RuntimeLimitResetResult,
  type RuntimeAuthRuntime,
  asRuntimeAuthLoginId,
  isRuntimeAuthPastedCode,
  isRuntimeAuthRuntime,
  parseRuntimeAuthProviderConnectInput,
  runtimeAuthLoginRegionFits,
  runtimeAuthOAuthMethodFits,
  runtimeAuthProviderIdFits,
  runtimeAuthSignsInPerProvider,
  runtimeHasClosedModelCatalog,
  runtimeAuthSupports,
  isValidMachineDiskStatus,
  DAEMON_CAPABILITY_RUNTIME_OUTCOME_V1,
  DAEMON_CAPABILITY_TASK_CREATE_FRESHNESS,
  FORWARDED_RESOLVE_CAPABILITY,
  DAEMON_CAPABILITY_BUILTIN_OPTIMISTIC_PRESET_MODELS,
  OPEN_CARD_HINT_CAPABILITY,
  DAEMON_CAPABILITY_AGENT_CONTEXT_VIEW_V0,
  DAEMON_CAPABILITY_AGENT_CONTEXT_SEARCH_V0,
  DAEMON_CAPABILITY_AGENT_CONTEXT_VIEW_CODEX_ROOT_V1,
  DAEMON_CAPABILITY_RUNNER_CREDENTIAL_RECONCILE_V1,
  DAEMON_CAPABILITY_RUNNER_CREDENTIAL_RENEW_V1,
  DAEMON_CAPABILITY_AGENT_CONFIG_PUSH,
  DAEMON_CAPABILITY_AGENT_CONFIG_INTERRUPT,
  DAEMON_CAPABILITY_AGENT_FOCUS_V1,
  DAEMON_CAPABILITY_CODEX_SERVICE_TIER_V1,
  DAEMON_CAPABILITY_CODEX_ACCESS_V1,
  DAEMON_CAPABILITY_BOTTEGA_CONTEXT_V1,
  DAEMON_CAPABILITY_RUNTIME_PI_SDK,
  DAEMON_CAPABILITY_CONTROL_START_CATCHUP_V1,
  DAEMON_CAPABILITY_CATCHUP_NEWEST_FIRST_V1,
  DAEMON_CAPABILITY_DELIVERY_HOLD_V1,
  DAEMON_CAPABILITY_DELIVER_ACK_ON_TAKE_V1,
  DAEMON_CAPABILITY_FAILED_TURN_NOTICE,
  DAEMON_CAPABILITY_MODEL_LIMITS_REPORT_V1,
  DAEMON_CAPABILITY_TURN_END_COMPACTION_V2,
  DAEMON_CAPABILITY_WAKE_RECYCLE_WARM_V2,
  DAEMON_CAPABILITY_CONSTRUCTED_INIT_V1,
  DAEMON_CAPABILITY_PROC_STOP,
  DAEMON_CAPABILITY_COMPUTER_CHECKS,
  isValidProcName,
  type ProcExitReason,
  type ProcJobStopOutcome,
  PROC_JOBS_SNAPSHOT_PROTOCOL_VERSION,
  DAEMON_CAPABILITY_WORKER_STOP,
  WORKER_STOPPED_BY_PATTERN,
  DAEMON_CAPABILITY_WORKER_EVENTS,
  DAEMON_CAPABILITY_WORKER_ENDING_NOTE,
  DAEMON_CAPABILITY_WORKER_END_REPORT,
  DAEMON_CAPABILITY_WORKER_HOLDINGS,
  SERVER_CAPABILITY_WORKER_END_REPORT,
  DAEMON_CAPABILITY_WORKER_WAIT_SIGNALS,
  SERVER_CAPABILITY_WORKER_EVENTS_V1,
  serverReadsWorkerObserved,
  SERVER_CAPABILITY_WORKER_LABEL_V1,
  SERVER_CAPABILITY_AGENT_SCREEN_V2,
  safeParseWorkerEventsAck,
  WORKERS_SNAPSHOT_CHANGE_DELAY_MS,
  WORKERS_SNAPSHOT_IDLE_INTERVAL_MS,
  WORKERS_SNAPSHOT_LIVE_INTERVAL_MS,
  WORKERS_SNAPSHOT_PROTOCOL_VERSION,
  SERVER_CAPABILITY_RUNTIME_OUTCOME_ACK_V1,
  SERVER_CAPABILITY_AGENT_SEND_INTENT_V1,
  SERVER_CAPABILITY_TURN_ENDED_V1,
  SERVER_CAPABILITY_DELIVERY_HOLD_V1,
  SERVER_CAPABILITY_INBOX_ROWS_V1,
  SERVER_CAPABILITY_STICKY_FAILURE_REASONS_V1,
  SERVER_CAPABILITY_RUNTIME_CREDENTIALS_CHANGED_V1,
  SERVER_CAPABILITY_RUNTIME_UPGRADE_V1,
  SERVER_CAPABILITY_RUNTIME_UPGRADE_BROKEN_V1,
  SERVER_CAPABILITY_RUNTIME_UPGRADE_FAILED_REASON_V1,
  SERVER_CAPABILITY_RUNTIME_UPDATE_CHECK_V1,
  SERVER_CAPABILITY_RUNTIME_AUTH_LAST_ACCOUNT_V1,
  SERVER_CAPABILITY_RUNTIME_INSTALL_V1,
  SERVER_CAPABILITY_RUNTIME_READINESS_V1,
  runtimeAuthRuntimeFor,
  runtimeAuthStatusOnly,
  SERVER_CAPABILITY_TASK_WRITE_LANDING_V1,
  SERVER_CAPABILITY_NO_SESSION_SEND_V1,
  SERVER_CAPABILITY_IDLE_TASK_REMINDER_V1,
  SERVER_CAPABILITY_RUNTIME_DETECTION_ASYNC_V1,
  type RuntimeDetectionReport,
  SERVER_CAPABILITY_START_SPAWN_ERROR_V1,
  SERVER_CAPABILITY_SERVER_FEATURES_V1,
  SERVER_CAPABILITY_SCOPE_ATTESTATION_WS_V1,
  SERVER_CAPABILITY_MIGRATION_BACKUP_IGNORE_SOURCES_V1,
  SERVER_CAPABILITY_MIGRATION_IGNORED_PARTIAL_V1,
  SERVER_CAPABILITY_MIGRATION_SKIPPED_UNREADABLE_V1,
  SERVER_CAPABILITY_MIGRATION_SKIPPED_LINKS_V1,
  SERVER_CAPABILITY_MIGRATION_IGNORE_LINES_NOT_APPLIED_V1,
  SERVER_CAPABILITY_MIGRATION_INCLUDED_LARGEST_V1,
  SERVER_CAPABILITY_MIGRATION_PHASE0_MEASURE_V1,
  SERVER_CAPABILITY_MIGRATION_PRECOPY_V1,
  type AgentMigrationTransferSummary,
  SERVER_CAPABILITY_MIGRATION_USER_IGNORE_RECEIPT_V1,
  SERVER_CAPABILITY_MIGRATION_SOURCE_DRAIN_PROGRESS_V1,
  type AgentMigrationSourceDrainWaitingFor,
  MIGRATION_USER_IGNORE_WRITE_FAILED,
  type AgentMigrationUserIgnoreAdditionsReceipt,
  type AgentStartNotSpawnedReason,
  type AgentMessage,
  agentMigrationTargetDiskFullWireMessage,
  agentMigrationTargetDiskShortfall,
} from "@botiverse/raft-shared";
import {
  RUNTIME_OUTCOME_OUTBOX_DIR_NAME,
  RUNTIME_OUTCOME_STORAGE_BLOCKED_TEXT,
  RuntimeOutcomeOutbox,
  AUTOMATIC_START_REFUSAL_TEXT,
  isOutboxFrame,
  type OutboxFs,
  type OutboxStartAdmission,
  type RecoveryGrant,
} from "./runtimeOutcomeOutbox";
import {
  APP_CONFIG_TRACE_IDENTITY_KEYS,
  APP_SNAPSHOT_TRACE_IDENTITY_KEYS,
  APP_SOURCE_TRACE_IDENTITY_KEYS,
} from "@botiverse/raft-shared/src/appRuntimeTrace";
import { systemCaTrustTraceAttrs } from "@botiverse/raft-shared/src/systemTrust";
import { fetchAgentApiAsAgent, setAgentProcJobManager, setAgentProxyCallerCheck, setAgentProxyServerAcceptsNoSessionSend, setAgentProxyServerChecksTaskWriteLanding, setAgentProxyWorkerScope } from "./agentCredentialProxy";
import {
  dormantRunnerCredentialIds,
  endAgentDormancy,
  endAllDormancy,
  endDormancyForRefusedCredential,
  installDormantLaunches,
  isDormantRunnerCredential,
  noteProcJobExited,
} from "./agentDormantLaunch";
import { ProxyCallerCheck } from "./agentProxyCallerCheck";
import {
  expiringRunnerCredentialCount,
  heldRunnerCredentialIdsWithRenewals,
  installRunnerCredentialRenewer,
  parseRunnerCredentialMintBody,
  trackRunnerCredential,
  type RunnerCredential,
} from "./runnerCredentialRenewal";
import { revokeRunnerCredentialById } from "./runnerCredentialRevoke";
import { daemonRunsProcJobs, ProcJobManager, procStopReasonForAgentStop, readProcMemoryMaxBytes, type ProcStopReason } from "./procJobs";
import type { CodexAccessSide } from "./procRuntimeAccess";
import { AgentProcessManager, classifySpawnFailure, StaleDispatchError, type RuntimeProcessGate } from "./agentProcessManager";
import { AgentEnvVarsNotAllowedError, OarOnlyStartError } from "./spawnFailureErrors";
import type { AgentConfigRevisions } from "./agentConfigRevisions";
import { AgentSessionState } from "./agentSessionState";
import { RuntimeProcessLedgerService } from "./runtimeProcessLedgerService";
import { ProviderLimitLedgerService } from "./providerLimitLedgerService";
import { ServerStartLedgerService } from "./serverStartLedgerService";
import { AgentReportsService } from "./agentReportsService";
import { AgentRuntimeProfileService } from "./agentRuntimeProfileService";
import { FeedbackUploadService } from "./feedbackUploadService";
import { AgentContextViewService } from "./agentContextView/agentContextViewService";
import { AgentTranscriptService } from "./agentTranscriptService";
import { AgentWorkspaceService } from "./agentWorkspaceService";
import { AgentHostRouter } from "./agentHost/agentHostRouter";
import { ComputerUpgradeDrainChannel, type ComputerUpgradeDrainPaths } from "./computerUpgradeDrain";
import { clampAgentDrainDeadlineMs, type AgentDrainSummary } from "./agentDrain";
import type { AgentNotIdleReason } from "./agentIdle";
import type { AgentDeliveryContext, AgentLifecycleHost } from "./agentHost/agentLifecycleHost";
import { isOarRuntimeSupportedOnPlatform, oarHostSwitchStartupRefusal, OarAgentHost, type OpenOarSession } from "./agentHost/oarAgentHost";
import { formatAgentMessageVisibleTarget } from "./agentVisibleDeliveryLedger";
import { WorkerHost } from "./worker/workerHost";
import { VoiceWorkers } from "./worker/voiceWorkers";
import { workerProxyScopeProvider } from "./worker/workerProxyScopeProvider";
import { WorkerItemWake } from "./worker/workerItemWake";
import { WorkerFocus } from "./worker/workerFocus";
import { WorkerHandBackRelay } from "./worker/workerHandBackRelay";
import { isRuntimeAllowed, reportAllowedRuntimes } from "./allowedRuntimes";
import { CLAUDE_CUSTOM_PROVIDER_HOST_ENV_KEYS, getDriver, resolveKimiHome, runtimeIdsShippedWithComputer, tryGetDriver } from "./drivers/index";
import type { RuntimeDriver, RuntimeProbeResult, RuntimeProbeUnavailableReason } from "./drivers/types";
import { readCommandVersion, resolveCommandOnPath } from "./drivers/probe";
import {
  DaemonConnection,
  systemClock,
  type ConnectionOptions,
  type Clock,
} from "./connection";
import { createAgentAppInboxStore, type AgentAppInboxStore } from "./agentAppInbox";
import { isServerContextMessage } from "./agentRuntimeInput";
import { normalizeAgentStartActiveWorkbench, normalizeAgentStartOpenTasks } from "./startOpenTasks";
import {
  createScopedAppStorageFactory,
  type ScopedAppStorageFactory,
} from "./scopedAppStorage";
import {
  createScopedAppStorageObserver,
  type ScopedAppStorageObserver,
} from "./scopedAppStorageObservability";
import {
  BUILT_IN_READY_CAPABILITIES,
  createBuiltInLocalScheduleRuntime,
} from "./registry.manifest";
import { runRuntimeDetectionRound, type RuntimeDetectionRoundHandle, type RuntimeDetectionRoundOptions, type RuntimeDetectionRoundResult } from "./runtimeDetectionRound";
import { logger } from "./logger";
import { runFeedbackTranscriptRequest } from "./feedbackTranscriptOutcomeUpload";
import { feedbackTranscriptCollectorErrorResult } from "./feedbackTranscriptCollector";
import {
  acquireDaemonMachineLock,
  resolveDefaultMachineStateRoot,
  type DaemonMachineOwnerProvenance,
  type DaemonMachineLockHandle,
} from "./machineLock";
import {
  LocalRotatingTraceSink,
  computeTraceJitter,
  createTraceClient,
  getActiveTraceContext,
  NO_JITTER,
  runWithActiveSpan,
  withCanonicalTraceAttributes,
  type TraceJitter,
} from "@botiverse/raft-trace-client";
import { DaemonTraceBundleUploader } from "./traceBundleUpload";
import { flushWithinBound, isStartFailureFrame, StartFailureFlushScheduler, stopFlushBudgetMs } from "./telemetryFlush";
import { acceptServerTraceUploadUrl, resolveMachineTraceUploadUrl, resolveTraceUploadUrl, type ServerTraceUploadUrlRejection } from "./traceUploadUrl";
import { ProbeGate } from "./probeGate";
import { ServerFeaturesRefresh, type ServerFeaturesRefreshOptions } from "./serverFeaturesRefresh";
import { ScopeAttestationSocket } from "./scopeAttestationSocket";
import { releaseScopeAttestationSocket, setScopeAttestationSocket } from "./directUploadCapability";
import { oarRuntimeHostCapabilities, runtimeCapabilityReport, type OarHostFacts } from "./runtimeCapabilityReport";
import { cursorSdkAdvertised, cursorSdkAvailable, loadOarOpencodeProviderAuth, loadOarPiCliProviderAuth, loadOarPiProviderAuth, loadOarQwenProviderAuth, loadOarRuntime, piRpcAvailable } from "./oarLoader";
import { OPENCODE_LOGIN_TIMEOUT_MS, OPENCODE_SIGN_IN_IDLE_MS, OPENCODE_SIGN_IN_TIMEOUT_MS, OpencodeSignIn } from "./runtimeAuth/opencodeProviderSignIn";
import { piSignInDeviceId, piSignInPaths } from "./runtimeAuth/piSignInStore";
import { RuntimeAuthHost, RUNTIME_AUTH_OAR_ENV, runtimeAuthRunsOn, runtimeAuthRuntimesReadBy } from "./runtimeAuth/runtimeAuthHost";
import { RuntimeUpgradeHost } from "./runtimeUpgrade";
import { RuntimeInstallHost } from "./runtimeInstall";
import { RuntimePreflightHost } from "./runtimePreflight";
import { configureKimiNative, isKimiNativeReady, isKimiNativeSupportedTarget, verifyKimiNativeAtStartup } from "./runtimeNative/kimiNative";
import { configureCursorSdk, verifyCursorSdkAtStartup } from "./runtimeNative/cursorSdk";
import { cursorSdkDaemonHooks, type CursorSdkWaitingAgents } from "./runtimeNative/cursorSdkWiring";
import { singleExecutableHost } from "./oarLoader";
import { loadKimiSdkAuth, readKimiCodeSignInStatus } from "./runtimeAuth/kimiSdkAuth";
import { readKimiSdkUsage } from "./runtimeAccountUsage/kimiSdkUsage";
import { RUNTIME_MODEL_CACHE_FRESH_MS_BY_RUNTIME, RuntimeModelSourceCache, type RuntimeModelCacheRead } from "./runtimeModels/modelSourceCache";
import { OarSkillCatalog } from "./runtimeSkills/oarSkills";
import { RAFT_HOME_ENV, SLOCK_HOME_ENV, configureOarFallbackTempDirEnv, listLegacyRaftStatePaths, resolveRaftHome, resolveRaftHomePath } from "./raftHome";
import { buildRuntimeErrorDiagnosticEnvelope } from "./runtimeErrorDiagnostics";
import { agentLaunchEnvLayer, forgetAgentLaunchEnvLayer, onAgentLaunchEnvLayerNoted } from "./agentLaunchEnvLayer";
import { buildCliStableEntryDir, RAFT_CURRENT_RUNTIME_ENV, regenerateExistingOpencliWrappers, removeStaleAgentTokenFiles } from "./drivers/cliTransport";
import { migrateAllLegacyBridgeArtifacts } from "./legacyBridgeArtifacts";
import { isLegacyMachineKey, legacyCredentialExposureForReady, recordLegacyCredentialExposure } from "./legacyCredentialExposure";
import { daemonFetch } from "./daemonFetch";
import {
  describeFetchNetworkFailure,
  FETCH_NETWORK_FAILURE_TRACE_ATTRS,
  fetchNetworkFailureOf,
  fetchNetworkFailureTraceAttrs,
  type FetchNetworkFailure,
} from "./fetchNetworkFailure";
import { fetchUsesHttpProxy } from "./proxy";
import {
  AGENT_INBOX_REVALIDATE_MAX_ITEMS,
  COMPUTER_UPGRADE_ALREADY_RUNNING_CODE,
  UNAVAILABLE_HELD_MESSAGE_PLACEHOLDER,
  applyInboxMessageMutation,
  collectHeldInboxMessageRefs,
  computerUpgradeAlreadyRunningOfError,
  computerUpgradeInstallerReportOfError,
  isNonConversationSystemNotice,
  normalizeAgentInboxPurgeFilter,
  parseComputerUpgradeInstallerReport,
  type AgentInboxMessageUpdate,
  type AgentInboxRevalidateItem,
  type AgentInboxRevalidateResponse,
} from "@botiverse/raft-shared";
import { assertLegacyDaemonKeyNotAdoptedByComputer } from "./computerMigrationGuard";
import { PROCESS_MEMORY_TRACE_ATTRS, serviceMemoryAttrs, startProcessMemoryReporter } from "./processMemory";
import { readMachineMemoryStatus } from "./machineMemory";
import { piSessionMemoryAttrs } from "./drivers/piSessionMemory";
import { buildRuntimeModelSourceResultMessage } from "./runtimeModelSourceProjection";
import {
  archiveCompletedAgentMigrationSourceWorkspace,
  quarantinePreexistingAgentWorkspace,
  type AgentMigrationWorkspaceArchiveOutcome,
} from "./agentMigrationWorkspaceArchive";
import {
  createRaftDiskWalkBudget,
  measureRaftDiskFootprint,
  removeMigrationGenerationBulk,
  runRaftDiskJanitor,
  scheduleRaftDiskJanitor,
  type RaftDiskFootprint,
} from "./raftDiskJanitor";
import { measureRuntimeHomesDiskFootprintForJanitor } from "./runtimeHomesDiskFootprint";
import { fsErrorCode } from "./removeTree";
import type { AgentMigrationExportProgress } from "./agentMigrationExport";
import { AgentMigrationObjectStoreEntryCountLimitError } from "./agentMigrationObjectStoreBundle";
import { AGENT_MIGRATION_CHANGE_LISTING_FILE, removeAgentMigrationChangeListing } from "./agentMigrationPhase0Measure";
import {
  beginAgentMigrationPrecopy,
  removeAgentMigrationPrecopyManifest,
  removeAgentMigrationPrecopySourceMarker,
  runAgentMigrationPrecopyPass1,
  type AgentMigrationPrecopyBeginAnswer,
  type AgentMigrationPrecopyEndAnswer,
  type AgentMigrationPrecopyManifestWriter,
  type AgentMigrationPrecopyResult,
  type AgentMigrationPrecopySourceDeps,
} from "./agentMigrationPrecopySource";
import {
  removeAgentMigrationPrecopyStaging,
  agentMigrationPrecopyStagingPath,
  voidAgentMigrationPrecopyStaging,
  removeOtherGenerationPrecopyStaging,
  stageAgentMigrationPrecopy,
  type AgentMigrationPrecopyTargetControlRead,
  type AgentMigrationPrecopyTargetDeps,
} from "./agentMigrationPrecopyTarget";
import {
  AGENT_MIGRATION_PRECOPY_FINAL_FILE,
  AgentMigrationPrecopyDeltaPlanner,
  readAgentMigrationPrecopyFinalPaths,
  type AgentMigrationPrecopyDeltaCounts,
} from "./agentMigrationPrecopyDelta";
import {
  AgentMigrationPrecopyStagingMissingError,
  mergeAgentMigrationPrecopyStaging,
  readAgentMigrationPrecopyStagingFor,
  type AgentMigrationPrecopyRetransmitBundle,
} from "./agentMigrationPrecopyMerge";
import { AgentMigrationUserIgnoreWriteError, writeAgentMigrationUserIgnoreAdditions } from "./agentMigrationUserIgnore";
import { assertAgentMigrationObjectUrl } from "./agentMigrationObjectUrl";
import {
  AgentMigrationChunkDigestMismatchError,
  classifyAgentMigrationTargetResidue,
  commitMarkerMatches,
  readCommitMarker,
  migrationStatePathSegment,
  missingAgentMigrationChunks,
  stageAndCommitAgentMigrationResumableBundle,
  commitAgentMigrationStagedWorkspace,
  readAgentMigrationSkippedLinks,
  streamAgentMigrationPathListBundle,
  type StageAgentMigrationResumableBundleResult,
  type AgentMigrationSkippedLinks,
  streamAgentMigrationResumableBundle,
  assertAgentMigrationWorkspaceMayFit,
  agentMigrationGenerationRootPath,
  validateAgentMigrationControlManifest,
  type AgentMigrationPhase0MeasureStart,
  type AgentMigrationPhase0Measures,
  verifyAndStoreAgentMigrationChunk,
  type AgentMigrationControlChunk,
  type AgentMigrationControlManifest,
  type AgentMigrationPlacementStep,
} from "./agentMigrationResumableBundle";
import {
  AgentMigrationBundleKeyWrapError,
  createAgentMigrationBundleSealer,
  openAgentMigrationBundleEncryption,
  type AgentMigrationBundleOpener,
  type AgentMigrationBundleSealer,
  type AgentMigrationTargetKeyPair,
} from "@botiverse/raft-shared/src/agentMigrationBundleReader";
import {
  AgentMigrationTargetKeyLostError,
  agentMigrationTransportKeyPath,
  loadOrCreateAgentMigrationTargetKey,
  removeAgentMigrationTargetKey,
  removeOtherGenerationTargetKeys,
} from "./agentMigrationTransportKey";

export * from "./legacySupervisor";
import { hostOsVariant } from "./osVariant";
import { hostFacts, knownHostFacts } from "./hostFacts";
import { daemonInstallFacts } from "./daemonInstallFacts";
import { hostIdHash } from "./hostIdentity";
import { readSecretFileSync } from "./secretFile";
import { RecentDeliveryIds } from "./recentDeliveryIds";
import { CredentialDiskWatch, type CredentialDiskWatchDeps } from "./credentialDiskWatch";
import { RUNTIME_READINESS_FILE, RuntimeReadinessStore } from "./runtimeReadinessStore";
import { credentialTrialsFor, credentialTrialVerdictOfHealth, type CredentialTrialProbe } from "./credentialTrials";
import { runSecurityCommand } from "./credentialSource";
import { ambientProcessEnv } from "./processEnvPatch";
import { DAEMON_MIGRATION_TRANSPORT_CAPABILITIES, DAEMON_REQUIRES_MIGRATION_BUNDLE_ENCRYPTION } from "./migrationTransportCapabilities";
import { isAccountUsageQuotaLookupEligible, isKimiManagedQuotaPool, ownProviderLimitCredentialKey, providerLimitPoolForConfig, sharedProviderLimitCredentialKey, type ProviderLimitCredentialKey, type ProviderLimitLedger } from "./providerLimitLedger";
import { providerLimitBackoffDelayMs } from "./runtimeErrorDeliveryPolicy";
import { wireAccountQuotaStatus, type AccountUsageQuotaStatus } from "./runtimeAccountUsage/oarAdapter";
import {
  KIMI_READ_ONLY_USAGE_ENV,
  createRuntimeAccountUsageCollector,
  type RuntimeAccountUsageCollector,
} from "./runtimeAccountUsage/collector";
import {
  claudeLimitResetsDrivable,
  createRuntimeLimitResetRedeemer,
  createRuntimeLimitResetsReader,
  type RuntimeLimitResetRedeemInput,
  type RuntimeLimitResetRedeemer,
  type RuntimeLimitResetReport,
  type RuntimeLimitResetsReadInput,
  type RuntimeLimitResetsReader,
} from "./runtimeAccountUsage/limitReset";

const RUNNER_CREDENTIAL_SCOPES = ["send", "read", "mentions", "tasks", "reactions", "server", "channels", "knowledge", "mcp"] as const;
const RUNNER_CREDENTIAL_MINT_MAX_ATTEMPTS = 3;
const RUNNER_CREDENTIAL_MINT_RETRY_DELAY_MS = 250;
/** The feedback transcript result under RAFT_PRIVACY_MODE (feedbackTranscriptCollectorErrorResult). */
export const FEEDBACK_TRANSCRIPT_PRIVACY_MODE_ERROR = "privacy mode is on: no feedback transcript is collected";
const MIGRATION_OBJECT_STORE_DOWNLOAD_RETRY_INITIAL_MS = 25;
const MIGRATION_OBJECT_STORE_DOWNLOAD_RETRY_MAX_MS = 250;
// The target polls for the source's control while the source packs and
// uploads, which can take many minutes. The poll starts at 25 ms and doubles,
// so a quick migration is noticed within a few seconds; past ~25 s of waiting
// it settles at one request per 15 s. The server cannot push "control ready",
// so this cap is the most latency a long wait adds once the upload completes
// (small next to the minutes already spent), and it bounds one waiting target
// to ~4 requests a minute instead of ~30 (2 s cap). The lease TTL (hours) is
// far longer, and the last sleep is clamped to the lease's remaining time.
const MIGRATION_CONTROL_WAIT_RETRY_INITIAL_MS = MIGRATION_OBJECT_STORE_DOWNLOAD_RETRY_INITIAL_MS;
const MIGRATION_CONTROL_WAIT_RETRY_MAX_MS = 15_000;
// A chunk transfer that gets no HTTP response at all for this long means this
// Computer cannot reach object storage (proxy, firewall, outage). Give up so
// the migration fails with that reason instead of retrying until the lease
// expires hours later.
const MIGRATION_OBJECT_STORE_UNREACHABLE_MS = 5 * 60 * 1000;
/** DNS caps a host name at 253 characters; the failure message keeps no more of it, encoded. */
const MIGRATION_OBJECT_STORE_HOST_MAX_CHARS = 253;

/**
 * A chunk transfer got no HTTP response from object storage for
 * MIGRATION_OBJECT_STORE_UNREACHABLE_MS (#wg-agent-migration:#49). The message
 * is `MIGRATION_OBJECT_STORE_UNREACHABLE:host=<host>:layer=<layer>:code=<code>:attempts=<n>`,
 * the established `CODE:key=value` wire form (as
 * MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE), so every reader that takes the code
 * from the front (migrationTransferFailureDetailCode, the Server's
 * transport_error_code, the failure trace's error_code) still gets exactly
 * MIGRATION_OBJECT_STORE_UNREACHABLE, and the Server stores the rest in
 * transport_error_message. From the last failed request: `host` is the
 * hostname only (fetchNetworkFailureOf: never the path or the presigned
 * query), URI-encoded since an IPv6 literal has colons; `layer` is where it
 * stopped (dns, tcp, tls, proxy, timeout, other); `code` is errorCodeOf's
 * bounded code (an allowlisted code, `other`, or `none` when it had none).
 * `attempts` counts the requests of this header-level retry run, including
 * ones answered with a retryable status (a chunk_download body retry starts a
 * new run, and its 5 minutes, over). The name stays "Error" so the failure
 * trace's error_class does not change.
 */
export class MigrationObjectStoreUnreachableError extends Error {
  static readonly code = "MIGRATION_OBJECT_STORE_UNREACHABLE";

  constructor(
    readonly networkFailure: FetchNetworkFailure | null,
    readonly lastErrorCode: string | null,
    readonly attempts: number,
  ) {
    // Cut at the cap without splitting a %XX escape.
    const host = networkFailure
      ? encodeURIComponent(networkFailure.host).slice(0, MIGRATION_OBJECT_STORE_HOST_MAX_CHARS).replace(/%[0-9A-F]?$/, "")
      : "unknown-host";
    super(
      `${MigrationObjectStoreUnreachableError.code}:host=${host}:layer=${networkFailure?.layer ?? "other"}`
      + `:code=${lastErrorCode ?? "none"}:attempts=${attempts}`,
    );
  }
}

// Matches the source's upload concurrency.
const MIGRATION_TARGET_CHUNK_DOWNLOAD_CONCURRENCY = 3;
/** A chunk whose bytes keep failing their digest is corrupt, not a network blip. */
const MIGRATION_CHUNK_DIGEST_MISMATCH_MAX_ATTEMPTS = 3;
// A body retry downloads the whole chunk again, so back off further than the
// header-level retries do.
const MIGRATION_CHUNK_BODY_RETRY_INITIAL_MS = 1_000;
const MIGRATION_CHUNK_BODY_RETRY_MAX_MS = 10_000;
const RETRYABLE_CHUNK_BODY_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "EAI_AGAIN",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

/**
 * True only for failures of the network stream itself (connection dropped or
 * timed out while the chunk body was streaming). Local file-system errors
 * (ENOSPC, EACCES, EROFS, ...) and our own MIGRATION_* errors never recover by
 * downloading again, so they fail the chunk at once with their real reason.
 */
function isRetryableChunkBodyError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth += 1) {
    if (!(current instanceof Error)) return false;
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && (RETRYABLE_CHUNK_BODY_ERROR_CODES.has(code) || code.startsWith("UND_ERR_"))) {
      return true;
    }
    // undici reports a body cut off mid-stream as `TypeError: terminated`.
    if (current.name === "TypeError" && current.message === "terminated") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
const DISK_STATUS_FIRST_REPORT_DELAY_MS = 60_000;
/** Reconciler step 15 (B13): how long after a missing-runtime local stop the daemon re-detects runtimes. */
export const RUNTIME_ABSENT_REDETECT_DELAY_MS = 10_000;
/**
 * How long after the last `ready` the daemon checks, in a detection child of
 * its own and without telling the server, whether a runtime CLI was upgraded
 * (or installed, or removed) outside Raft while it stayed connected. Only a
 * change re-announces: the same re-emit a web rescan does, so the server's
 * runtime versions and model catalog (Claude's alias labels name the version
 * they resolve to) follow the CLI that now runs (#proj-raft-computer:#120).
 */
export const RUNTIME_VERSION_RECHECK_INTERVAL_MS = 60 * 60_000;
const DISK_STATUS_REPORT_INTERVAL_MS = 60 * 60 * 1_000;
// Memory moves faster than disk; the machine picker reads the latest report.
const MEMORY_STATUS_REPORT_INTERVAL_MS = 5 * 60 * 1_000;
/**
 * `machine:proc_jobs:snapshot` (docs/contracts/proc-jobs.md): this long after
 * a (re)connect or a job's change (a burst of changes sends one), then every
 * 5 minutes; the server keeps one for 15.
 */
export const PROC_JOBS_SNAPSHOT_DEBOUNCE_MS = 2_000;
export const PROC_JOBS_SNAPSHOT_INTERVAL_MS = 5 * 60 * 1_000;
const STUCK_TOOL_V0_IDENTITY_ATTRS = [
  "schema_version",
  "server_id",
  "machine_id",
  "agent_id",
  "launch_id",
  // #424: the raw value is dropped by the sink and has no hash form; the fact
  // it carried ("this tool had a session") survives on the flag below, which is
  // #422 class B. Listing the bare key promised something the disk never gets.
  "runtime_session_id_present",
  "runtime_turn_id",
  "tool_execution_instance_id",
  "runtime_tool_call_id_present",
  "process_instance_id",
  // #424: `producer_fact_id` removed — scrubbed by the #460 ruling and its emit
  // deleted in #422, so the contract was naming a key nothing can supply.
  "runtime",
  "runtime_version",
  "tool_class",
] as const;

/**
 * One local log line per limit-reset answer, so the Computer's own log says
 * what OAR answered and how long it took without waiting for trace upload.
 * Kinds, reasons and screen words only: no account or screen text.
 */
function logLimitResetAnswer(
  operation: "read" | "redeem",
  requestId: string,
  provider: RuntimeAccountUsageProvider,
  result: { kind: string; reason?: string },
  report: RuntimeLimitResetReport,
  durationMs: number,
): void {
  const parts = [
    `outcome=${result.kind}${result.reason ? `:${result.reason}` : ""}`,
    ...(report.oarOutcome ? [`oar=${report.oarOutcome}`] : []),
    ...(report.startupScreen ? [`startup_screen=${report.startupScreen}`] : []),
    ...(report.onboardingCompleted ? ["onboarding_completed=true"] : []),
    ...(report.claudeVersion ? [`claude=${report.claudeVersion}`] : []),
    `duration_ms=${durationMs}`,
  ];
  logger.info(`[Daemon] Answered limit_resets ${operation} for ${provider} (request ${requestId.slice(0, 8)}): ${parts.join(" ")}`);
}

/** The most limit resets any account in a usage snapshot reports (Codex); absent when none reports a count. */
const LEGACY_ACCOUNT_USAGE_RESET_READ_TIMEOUT_MS = 15_000;

/**
 * #proj-runtime:#95: read live account-usage windows after a legacy runtime
 * hits `quota_exhausted` without reporting `resetsAt`. Matches the OAR host's
 * `#proj-runtime:#75` lookup and `collector.ts`'s Kimi SDK fallback.
 */
async function readLegacyAccountUsageForQuotaReset(
  provider: RuntimeAccountUsageProvider,
  config: AgentConfig,
): Promise<AccountUsageSnapshot> {
  if (!isAccountUsageQuotaLookupEligible(provider, config, providerLimitPoolForConfig(config))) {
    return { kind: "unsupported" };
  }
  const agentEnv = runtimeConfigToLaunchFields(hydrateRuntimeConfig(config)).envVars ?? {};
  const providerEnv = provider === "antigravity"
    ? RUNTIME_AUTH_OAR_ENV.antigravity
    : provider === "kimi"
      ? KIMI_READ_ONLY_USAGE_ENV
      : undefined;
  const env: Record<string, string | null> = { ...providerEnv, ...agentEnv };

  const readKimiViaSdk = async (): Promise<AccountUsageSnapshot> => {
    const home = resolveKimiHome({ ...ambientProcessEnv(), ...agentEnv });
    let timer: NodeJS.Timeout | undefined;
    try {
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Kimi usage read timed out")), LEGACY_ACCOUNT_USAGE_RESET_READ_TIMEOUT_MS);
        timer.unref?.();
      });
      return await Promise.race([
        readKimiSdkUsage({
          status: () => readKimiCodeSignInStatus(home),
          getManagedUsage: async () => (await loadKimiSdkAuth(home)).getManagedUsage(),
        }),
        timedOut,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  if (provider === "kimi" && config.runtime === "kimi-sdk") {
    return readKimiViaSdk();
  }
  const runtime = await loadOarRuntime(provider);
  if (!runtime.installation || !runtime.accountUsage) {
    return provider === "kimi" ? readKimiViaSdk() : { kind: "unsupported" };
  }
  const installation = provider === "antigravity" && Object.keys(env).length > 0
    ? await runtime.installation({ env })
    : await runtime.installation();
  if (installation.kind !== "available") {
    return provider === "kimi" ? readKimiViaSdk() : { kind: "unsupported" };
  }
  return runtime.accountUsage(installation, {
    ...(Object.keys(env).length > 0 ? { env } : {}),
    timeoutMs: LEGACY_ACCOUNT_USAGE_RESET_READ_TIMEOUT_MS,
    limitResetDetails: false,
  });
}

function limitResetsAvailableAttr(snapshot: RuntimeAccountUsageSnapshot): { limit_resets_available?: number } {
  const counts = snapshot.accounts.flatMap((account) => (account.limitResetsAvailable === undefined ? [] : [account.limitResetsAvailable]));
  return counts.length === 0 ? {} : { limit_resets_available: Math.max(...counts) };
}

/**
 * The retire runs ~20 s after the service start, and once more 10 min after a
 * passing failure (deviceSessionRetire.ts): look at the report again after each.
 */
const DEVICE_SESSION_RETIRE_LATE_FLUSHES_MS = [60_000, 11 * 60_000] as const;

export const DAEMON_CORE_TRACE_ATTR_CONTRACTS = {
  // #proj-runtime:#125: Antigravity (`agy acp`) synthetic `⚠` CLI notice on a
  // zero-usage `end_turn`. Privacy boundary (Warden + Tenny, `a37fc4c5` /
  // `1580c38d`): trace carries ONLY `warning_fingerprint` (16-char SHA-256 hex
  // of the normalized notice) and structural metadata — NEVER raw warning text
  // or any text prefix. Raw text + fingerprint go only to the local daemon log.
  "daemon.agent.antigravity.synthetic_warning_turn": {
    spanAttrs: [
      "agentId",
      "worker",
      "launchId",
      "runtime",
      "model",
      "cli_version",
      "classification",
      "text_length",
      "turn_duration_ms",
      "warning_fingerprint",
      "status",
    ],
  },
  // #proj-runtime:#148: Claude Code zero-usage empty `subtype: "success"` turn
  // (`num_turns >= 1`, explicit all-zero usage, zero real model output). Same
  // privacy boundary: structural metadata only — raw `result` text never enters
  // trace attributes.
  "daemon.agent.claude.zero_usage_empty_turn": {
    spanAttrs: [
      "agentId",
      "worker",
      "launchId",
      "runtime",
      "model",
      "cli_version",
      "host",
      "num_turns",
      "stop_reason",
      "duration_ms",
      "duration_api_ms",
      "result_text_present",
      "result_char_count",
      "status",
    ],
  },
  // task #1127. Registering this span is also how "never record argument
  // values" stops being a promise: the contract filter drops anything not
  // listed, so a later attempt to attach the stderr body cannot survive.
  "daemon.agent.tool_argument_parse_failed": {
    spanAttrs: [
      "agentId",
      "launchId",
      "runtime",
      "model",
    ],
  },
  // The user's ignore additions on a migration source: counts and the failure
  // reason only; the filter keeps a path or the user's name from being attached.
  "daemon.migration_transport.user_ignore": {
    spanAttrs: [
      "migration_ref",
      "role",
      "transfer_kind",
      "stage",
      "outcome",
      "written_count",
      "already_present_count",
      "rejected_count",
      "reason",
      "http_status",
    ],
  },
  // A move's stop on its source: how many of the agent's Workers ended
  // `parent_moved`, whether the 20 s bound cut the wait, how long it took, and
  // how many handed-back messages, unread Worker items and notes were packed
  // into the workspace to move with it.
  "daemon.migration_transport.source_workers_ended": {
    spanAttrs: [
      "migration_ref",
      "role",
      "transfer_kind",
      "stage",
      "count",
      "timed_out",
      "waited_ms",
      "hand_back_packed_count",
      "items_packed_count",
      "notes_packed_count",
    ],
  },
  // The early workspace size check on a migration source: outcome, walk time
  // and totals only; the filter keeps a path from being attached.
  "daemon.migration_transport.size_check": {
    spanAttrs: [
      "migration_ref",
      "role",
      "transfer_kind",
      "stage",
      "outcome",
      "duration_ms",
      "entry_count",
      "bytes",
    ],
  },
  // task #17: web login / logout. Runtime, outcome and counts only; the
  // contract filter keeps a link, code or account from ever being attached.
  // Per runtime: status, then how it is signed in as OAR names it (labels and
  // closed sets only, never the account). These four were emitted since #11069
  // but missing here, so the filter dropped them (#oar-raft:eea998ea).
  "daemon.runtime_auth.status.reported": {
    spanAttrs: ["trigger", ...(["claude", "codex", "kimi", "qoder", "qwen", "antigravity", "pi", "grok", "opencode", "dsh", "bottega", "muse", "devin", "minimax-code"] as const).flatMap((runtime) => [
      runtime,
      `${runtime}_method`,
      `${runtime}_plan`,
      `${runtime}_sign_in_kind`,
      `${runtime}_billing_kind`,
    ])],
  },
  "daemon.runtime_auth.status.partial": {
    spanAttrs: ["trigger", "settled_count", "pending_count", "elapsed_ms"],
  },
  "daemon.runtime_auth.message_dropped": { spanAttrs: ["type"] },
  // provider_id: Pi's provider (pi's /login id, a short checked pattern), never anything signed in.
  "daemon.runtime_auth.login.started": { spanAttrs: ["runtime", "region", "provider_id"] },
  "daemon.runtime_auth.login.event": { spanAttrs: ["kind"] },
  "daemon.runtime_auth.login.event_dropped": { spanAttrs: ["kind"] },
  "daemon.runtime_auth.login.code_dropped": { spanAttrs: ["reason"] },
  // error_kind: OpenCode's only (OAR's closed error kinds, or the queue's), never a message.
  "daemon.runtime_auth.login.result": { spanAttrs: ["runtime", "provider_id", "outcome", "reason", "error_kind", "code_prompts", "duration_ms"] },
  "daemon.runtime_auth.logout.result": { spanAttrs: ["runtime", "provider_id", "outcome", "reason", "error_kind", "duration_ms"] },
  "daemon.runtime_auth.rescan_models.failed": { spanAttrs: ["runtime"] },
  // Upgrade on the web (runtimeUpgrade.ts): the outcome's kind, versions,
  // post-failure check (`ok`/`fallback`/`broken`), platform target, and the
  // updater output's length only. Never the output, a path or a detail.
  "daemon.runtime.upgrade": { spanAttrs: ["runtime", "target", "outcome", "from_version", "to_version", "version", "exit_code", "reason", "code", "post_check", "broken_downgraded", "duration_ms", "output_length"] },
  "daemon.runtime.upgrade.message_dropped": { spanAttrs: ["type"] },
  // Install on the web (runtimeInstall.ts): the Computer's target (platform-arch),
  // the plan's kind, reason and step count; the outcome's kind, version and the
  // installer output's length; for a failed install the check that failed
  // (reason, OAR's probe_code), OAR's own reason as received (oar_reason,
  // bounded; absent when OAR gave none, #proj-raft-computer:#165) and
  // output_tail, the output's last 2 KB after
  // redactDiagnosticText (#proj-raft-computer:#164); an internal error's class.
  // Never a step, the raw output, a path or OAR's detail.
  "daemon.runtime.install.plan": { spanAttrs: ["runtime", "target", "outcome", "reason", "step_count", "duration_ms"] },
  // Migration preflight (runtimePreflight.ts): the runtime and the answer's kind only.
  "daemon.runtime.preflight": { spanAttrs: ["runtime", "outcome", "duration_ms"] },
  "daemon.runtime.preflight.message_dropped": { spanAttrs: ["type"] },
  // The pinned native Kimi build (runtimeNative/kimiNative.ts) records here too,
  // install_source "native_pinned": why it ran (trigger: oar_launch /
  // install_button / server_push, or verify), the cause it replaced (previous),
  // the step that failed (download, verify_zip, unpack, verify_binary, place,
  // cleanup, start, verify_installed) and a closed reason, the HTTP status,
  // whether a response came at all, its cf-ray id, bytes received, and the
  // count of failed installs in a row (consecutive_failures, on
  // lost_after_install), and how many stale *.part temp files the install
  // removed first (stale_parts_removed). Never a URL, a path or a header other
  // than cf-ray.
  "daemon.runtime.install": {
    spanAttrs: [
      "runtime", "outcome", "version", "exit_code", "reason", "code", "duration_ms", "output_length",
      "install_source", "trigger", "previous", "target", "step", "http_status", "response", "cf_ray", "bytes", "cleanup_errors",
      "consecutive_failures", "stale_parts_removed",
      // Install on the web (runtimeInstall.ts), a failed or errored install: see daemon.runtime.install.plan above.
      "probe_code", "oar_reason", "output_tail", "error_class",
      // The Cursor SDK (runtimeNative/cursorSdk.ts, install_source "npm_pinned"): the npm package that
      // failed, and the registry hosts tried before the last one with their closed reasons.
      "package", "failed_candidates",
    ],
  },
  "daemon.runtime.install.message_dropped": { spanAttrs: ["type"] },
  // Qwen Code's provider list and connect: the provider id (Qwen's menu id),
  // the outcome and OAR's error kind. Never the key, an endpoint or a model.
  "daemon.runtime_auth.providers.result": { spanAttrs: ["runtime", "outcome", "reason", "error_kind", "provider_count", "duration_ms"] },
  "daemon.runtime_auth.connect_provider.result": { spanAttrs: ["runtime", "provider_id", "outcome", "reason", "error_kind", "duration_ms"] },
  // #proj-raft-computer:#46: what a successful login or provider connect
  // released on that runtime's shared credential (invalid records, provider
  // limit and the waits it armed). Counts and closed reasons only.
  "daemon.runtime_auth.credentials_changed.listener_failed": { spanAttrs: ["runtime", "reason"] },
  // Reconciler step 15: an invalid credential (and its provider limits)
  // released because its source changed on disk. The runtime, kinds and
  // counts only: never a path (a home path can hold a user name), a digest or
  // content.
  "daemon.credential.disk_change_release": {
    spanAttrs: ["runtime", "credential_key_kind", "source_kind", "release_cause", "credential_invalid_released", "credential_invalid_reason", "provider_limits_released"],
  },
  // Reconciler step 15: a released credential signs in as another account,
  // so the live process restarts. Booleans only: never an account id.
  "daemon.agent.credential_account.restart": {
    spanAttrs: ["agentId", "runtime", "launchId", "release_cause", "account_changed", "account_unknown", "held_count", "host"],
  },
  "daemon.agent.runtime_credentials_changed.cleared": {
    spanAttrs: ["runtime", "reason", "release_cause", "credential_invalid_released", "credential_invalid_reason", "provider_limit_backoffs_cleared", "live_backoffs_ended", "cooldowns_ended"],
  },
  // Reconciler step 15 (B12): live processes on another runtime CLI version
  // than the last detection. Versions and a count only, never agent ids.
  "daemon.agent.cli_version_drift": {
    spanAttrs: ["runtime", "from_version", "to_version", "direction", "live_agents", "from_versions"],
  },
  "daemon.runtime_account_usage.refresh": {
    spanAttrs: [
      "outcome",
      "provider",
      "reason",
      "account_count",
      "window_count",
      "health_classes",
      "parse_unavailable_count",
      // #oar-raft:#3: the most limit resets any account reports (Codex), when one reports a count.
      "limit_resets_available",
      "error_class",
      // Agents' own account folders read beside the default account (a refresh with
      // `accountHomes`), and those past the cap left unread. Counts only, never a path.
      "account_folder_count",
      "account_folders_dropped",
    ],
  },
  // A limit-reset redeem from the web: the provider, the wire outcome and its
  // reason, OAR's own answer before the mapping (`oar_outcome`, e.g.
  // `not_attempted:busy`), and whether the usage read after it was sent.
  // Never the key. Claude adds the kind clicked and whether Claude's older
  // program spent its 5-hour reset unasked; `operation: "read"` is a read of
  // the resets held, with Claude Code's version and counts of kinds by state.
  // A failed Claude Code start adds OAR's word for its last screen
  // (`startup_screen`, e.g. `prompt_with_text`). Never screen text.
  // `onboarding_completed`: OAR completed Claude Code's first-run onboarding
  // on the way (OAR 0.114).
  "daemon.runtime_account_usage.limit_reset": {
    spanAttrs: [
      "outcome", "provider", "reason", "snapshot_sent", "limit_resets_available", "duration_ms",
      "operation", "reset_kind", "claude_version", "oar_outcome", "startup_screen", "onboarding_completed", "program", "five_hour_spent", "available_kinds", "unknown_kinds", "kind_states",
    ],
  },
  "daemon.app_config.receive": {
    spanAttrs: [
      ...APP_CONFIG_TRACE_IDENTITY_KEYS,
      ...APP_SNAPSHOT_TRACE_IDENTITY_KEYS,
      "message_type",
      "outcome",
      "reason",
    ],
  },
  "daemon.app_inbox.mint": {
    spanAttrs: [...APP_SOURCE_TRACE_IDENTITY_KEYS, "outcome", "retention"],
  },
  "daemon.app_inbox.ack": {
    spanAttrs: [...APP_SOURCE_TRACE_IDENTITY_KEYS, "outcome", "retention"],
  },
  // #wg-ax:#17: one run of the reminder-server-ack@1 backfill (acks a daemon
  // before the token held only locally, sent to the Server). Counts only.
  "daemon.app_inbox.server_ack_backfill": {
    spanAttrs: ["owner_agent_id", "attempted", "accepted", "refused", "failed", "remaining", "done"],
  },
  "daemon.agent.app_inbox_notice": {
    spanAttrs: [
      ...APP_SOURCE_TRACE_IDENTITY_KEYS,
      "outcome",
      "mode",
      "pending_app_items",
      "message_identity_created",
      "failure_reason",
      "busy_retry_attempts",
      "busy_wait_ms",
    ],
  },
  "daemon.app_source.receive": {
    spanAttrs: [
      ...APP_SOURCE_TRACE_IDENTITY_KEYS,
      ...APP_SNAPSHOT_TRACE_IDENTITY_KEYS,
      "message_type",
      "outcome",
    ],
  },
  "daemon.app_source.snapshot_request": {
    spanAttrs: [
      ...APP_SNAPSHOT_TRACE_IDENTITY_KEYS,
      "outcome",
      "reason",
    ],
  },
  "daemon.app_source.arm": {
    spanAttrs: [...APP_SOURCE_TRACE_IDENTITY_KEYS, "outcome", "reason"],
  },
  "daemon.app_source.fire": {
    spanAttrs: [
      ...APP_SOURCE_TRACE_IDENTITY_KEYS,
      "outcome",
      "reason",
      "wake_enqueued",
      "catchup",
    ],
    endAttrs: [
      "item_id",
      "outcome",
      "reason",
      "wake_enqueued",
      "catchup",
      "error_class",
    ],
  },
  "daemon.app_source.receipt": {
    spanAttrs: [...APP_SOURCE_TRACE_IDENTITY_KEYS, "outcome", "catchup"],
  },
  "daemon.app_source.fire_request": {
    spanAttrs: [...APP_SOURCE_TRACE_IDENTITY_KEYS, "request_id", "catchup"],
    endAttrs: ["outcome", "error_class"],
  },
  "daemon.app_storage.failure": {
    spanAttrs: [
      "operation",
      "store",
      "app",
      "server_id",
      "writer_epoch",
      "outcome",
      "reason",
      "failure_generation",
      "corruption_class",
    ],
  },
  "daemon.app_storage.counter": {
    spanAttrs: [
      "operation",
      "store",
      "app",
      "server_id",
      "writer_epoch",
      "family",
      "count",
      "outcome",
      "reason",
      "observed_at",
      "failure_generation",
      "corruption_class",
    ],
  },
  "daemon.app_storage.alert": {
    spanAttrs: [
      "store",
      "app",
      "server_id",
      "writer_epoch",
      "family",
      "reason",
      "operation",
      "outcome",
      "failure_reason",
      "count",
      "window_ms",
      "observed_at",
      "corruption_class",
    ],
  },
  "daemon.app_storage.heartbeat": {
    spanAttrs: ["heartbeat", "family", "server_id", "writer_epoch", "observed_at"],
  },
  "daemon.app_storage.instrumentation": {
    spanAttrs: [
      "store",
      "app",
      "server_id",
      "writer_epoch",
      "family",
      "outcome",
      "reason",
      "observed_at",
    ],
  },
  "daemon.app_schedule.occurrence": {
    spanAttrs: [
      ...APP_SOURCE_TRACE_IDENTITY_KEYS,
      "occurrence",
      "phase",
      "outcome",
      "observed_at",
      "reason",
      "scheduled_due",
      "fire_delay_ms",
    ],
  },
  "daemon.app_schedule.delivery_alert": {
    spanAttrs: [
      ...APP_SOURCE_TRACE_IDENTITY_KEYS,
      "occurrence",
      "reason",
      "scheduled_due",
      "fire_delay_ms",
      "fired",
      "app_item_materialized",
      "wake_request_accepted",
      "turn_outcome",
      "acknowledged",
      "observed_at",
    ],
  },
  "daemon.lifecycle.start": {
    spanAttrs: ["machine_dir_present", "local_trace_enabled"],
    endAttrs: ["error_class"],
    eventAttrs: {
      "daemon.machine_lock.acquired": ["machine_dir_present"],
      // How the process entry extended TLS trust with the OS store
      // (installSystemCaTrust): status and counts only, never cert contents.
      "daemon.system_ca_trust": [
        "system_ca_status",
        "system_ca_count",
        "system_ca_added_count",
        "system_ca_unparsable_count",
        "duration_ms",
        "error_class",
      ],
    },
  },
  "daemon.lifecycle.stop": {
    spanAttrs: ["machine_lock_present", "shutdown_reason", "stop_source", "stop_signal", "uptime_ms"],
  },
  // This daemon took over a machine lock another owner left behind (once per
  // process, right after acquiring it). No pid, no path: why it was stale
  // (owner_dead, pid_reused, incomplete), the platform, and for a reused
  // pid how it was told (the owner's recorded start identity, or its start
  // time against the lock's startedAt).
  "daemon.machine_lock.reclaimed": {
    spanAttrs: ["reason", "platform", "identity_source"],
  },
  // A runner of this Computer exited on the machine lock (the Computer
  // service recorded it); relayed by whichever runner connects next, once.
  // Whether that daemon could read the owner pid's start and the lock's
  // age bucket; never which pid, path or server.
  "daemon.machine_lock.conflict": {
    spanAttrs: ["platform", "owner_start_readable", "lock_age_days"],
  },
  "daemon.process.memory": {
    spanAttrs: [...PROCESS_MEMORY_TRACE_ATTRS],
  },
  "daemon.runner_credential_mint": {
    spanAttrs: ["agentId", "runtime"],
    endAttrs: ["error_class"],
  },
  "daemon.runner_credential_mint.retry": {
    // #proj-raft-computer:#210: a mint with no response names where it stopped (host only, never the URL).
    spanAttrs: ["agentId", "runtime", "attempt", "max_attempts", "http_status", "code", "reason", "retryable", ...FETCH_NETWORK_FAILURE_TRACE_ATTRS],
  },
  "daemon.runner_credential_mint.failed": {
    // #proj-raft-computer:#210: a mint with no response names where it stopped (host only, never the URL).
    spanAttrs: ["agentId", "runtime", "http_status", "code", "reason", "retryable", "max_attempts", ...FETCH_NETWORK_FAILURE_TRACE_ATTRS],
  },
  "daemon.agent.spawn.risky_variables": {
    spanAttrs: ["agentId", "runtime", "risky_variable_names", "invalid_variable_name_count"],
  },
  "daemon.agent.spawn.failed": {
    spanAttrs: [
      "agentId",
      "launchId",
      "start_dispatch_id",
      "runtime",
      "model",
      "failure_reason",
      "failure_classification",
      "session_id_present",
      "runtime_error_class",
      "runtime_error_fingerprint",
      "runtime_error_http_status",
    ],
  },
  "daemon.runtime.node_host_launch": {
    // Which Codex install a launch picked (#14189), recorded by the legacy
    // driver and, with `host: "oar"`, by the OAR host's Codex launch.
    spanAttrs: ["agentId", "launchId", "runtime", "host", "candidate_source", "rejected_candidate_count", "rejection_kind", "host_kind", "electron_run_as_node"],
    endAttrs: ["error_class"],
  },
  "daemon.agent.process.error": {
    spanAttrs: ["agent_id", "server_id", "machine_id", "launch_id", "start_dispatch_id", "process_instance_id", "session_id_present", "runtime", "runtime_version", "error_class"],
  },
  "daemon.codex.request_instruction_shape": {
    spanAttrs: [
      "host",
      "agent_id",
      "server_id",
      "machine_id",
      "launch_id",
      "process_instance_id",
      "session_id",
      "session_id_present",
      "runtime",
      "runtime_version",
      "instruction_shape_schema_version",
      "source",
      "observation_phase",
      "session_request_method",
      "codex_app_server_version_state",
      "codex_app_server_version",
      "compaction_count_source",
      "compaction_starts_count",
      "compaction_finishes_count",
      "standing_instructions_present",
      "standing_instructions_state",
      "standing_instructions_utf8_bytes",
      "standing_instructions_sha256",
      "developer_instructions_present",
      "developer_instructions_state",
      "developer_instructions_utf8_bytes",
      "developer_instructions_sha256",
      "base_instructions_present",
      "base_instructions_state",
      "base_instructions_utf8_bytes",
      "base_instructions_sha256",
      "developer_instructions_match_standing",
    ],
  },
  "daemon.agent.start": {
    spanAttrs: ["agent_id", "launch_id", "start_dispatch_id", "runtime", "runtime_cli_version"],
    endAttrs: ["outcome", "error_class"],
  },
  "daemon.agent.start_dispatch.receipt": {
    spanAttrs: [
      "agent_id",
      "launch_id",
      "start_dispatch_id",
      "queue_state",
      "queue_depth",
      "queue_age_ms",
      "outcome",
    ],
  },
  "launch_residency_transition": {
    spanAttrs: [
      "span_name",
      "phase",
      "agent_launch_id",
      "agent_id",
      "server_id",
      "machine_id",
      "runtime",
      "driver",
      "launch_source",
      "state_instance_id",
      "transition_seq",
      "residency_transition_seq",
      "transition_kind",
      "phase_result",
      "close_result",
      "state",
      "residency",
      "agent_launch_id_present",
      "is_wait_state",
      "fence_kind",
      "deadline_unix_ms",
      "failure_kind",
      "negative_evidence_bucket",
    ],
  },
  "daemon.agent.delivery": {
    spanAttrs: ["agentId", "deliveryId", "delivery_correlation_id", "messageId", "message_id_present", "seq"],
    eventAttrs: {
      "daemon.receive": ["seq", "deliveryId"],
      "daemon.deliver_to_agent_manager": ["accepted"],
      "daemon.delivery.buffered_for_start": ["pending_count"],
      "daemon.ack.sent": ["seq"],
    },
    endAttrs: ["outcome", "ackSeq", "deliveryId", "error_class", "pending_count"],
  },
  "daemon.agent_proxy.request": {
    spanAttrs: [
      "agentId",
      "route_family",
      "route_path_version",
      // Closed set (inboxRouteForPath): which inbox call, on agent-api/inbox only (#proj-deploy:#41).
      "inbox_route",
      "method",
      "trace_context_state",
      "proxy_launch_id_present",
      // Closed set: "launch" or "stable_entry" (#proj-raft-computer:#58).
      "via",
      "correlation_id",
    ],
    endAttrs: [
      "outcome",
      "local_response_kind",
      "http_status",
      "normalized_code",
      "response_started",
      "body_size_bucket",
      "response_complete",
      "failure_class",
      // Closed set: scrubbedProxyCauseCode maps anything unknown to
      // UPSTREAM_TRANSPORT_FAILURE, so no raw error text reaches the span.
      "cause_code",
      "third_party_ack_mode",
      "third_party_served_count",
      // Closed enums and counts from proxyFailureSpanAttrs: which layer
      // failed, which host class, whether an HTTP proxy was used, and how
      // many resolved addresses were tried / timed out (no addresses).
      "upstream_layer",
      "target_host_class",
      "via_http_proxy",
      "connect_attempted_addresses",
      "connect_timed_out_addresses",
    ],
  },
  "daemon.runtime_profile.control.received": {
    spanAttrs: ["agentId", "control_kind", "key_present", "launchId"],
    endAttrs: ["outcome", "error_class"],
  },
  "daemon.computer_control.received": {
    spanAttrs: ["action", "handled", "operation_id", "request_id"],
  },
  // One step of a web upgrade, often sent after the restart it spans
  // (delivered_late_ms / after_deadline); `reason` is the installer's
  // one-line, control-free text, bounded on the Computer. On a failed
  // receipt, `diagnostic` is the installer's own error, bounded and redacted
  // on the Computer (traceSafeDiagnostic), and `start_failure` /
  // `start_exit_code` classify a candidate that would not start (its stderr
  // stays on the machine). Every receipt (success included) also yields
  // `installer_finished` with the receipt's installer_version and
  // receipt_outcome, the engine's own error (engine_diagnostic, redacted like
  // `diagnostic`), K's operation phase/outcome/reason (engine_*), and the
  // installer's last start (last_start_*: slot candidate/previous, version,
  // succeeded, failure class and exit code; never stderr), and from
  // raft-computer-installer#82 on the installer's per-phase durations
  // (installer_phases_ms: JSON of phase names to ms, at most 16, validated on
  // the Computer) and the code the request itself failed with behind an
  // earlier installation (installer_request_code).
  // `installer_receipt_updated` is a later rewrite of an unresolved receipt;
  // `after_receipt` marks a service stop/start after the receipt existed.
  // `at_ms` is when the step happened on the Computer (epoch ms), not when it
  // was reported; `since_step` / `since_step_ms` say how long after the step
  // before it (drain end → installer_spawned → service_stopped →
  // service_started → start_command); `waited_for` / `not_quiet` / `runners`
  // on `drain` are what the runners' drain ended with.
  "daemon.computer_upgrade.step": {
    spanAttrs: [
      "request_id",
      "step",
      "outcome",
      "at_ms",
      "since_step",
      "since_step_ms",
      "waited_for",
      "not_quiet",
      "runners",
      "from_version",
      "target_version",
      "duration_ms",
      "error_code",
      "reason",
      "delivered_late_ms",
      "after_deadline",
      "supervisor",
      "kill_mode",
      "channel",
      "installer_channel",
      "bytes",
      "version",
      "phase",
      "via",
      "diagnostic",
      "start_failure",
      "start_exit_code",
      "installer_version",
      "receipt_outcome",
      "installer_phases_ms",
      "installer_request_code",
      "engine_diagnostic",
      "engine_phase",
      "engine_outcome",
      "engine_reason",
      "last_start_slot",
      "last_start_version",
      "last_start_succeeded",
      "last_start_failure",
      "last_start_exit_code",
      "after_receipt",
    ],
  },
  // #proj-runtime:#47: what the Computer's start-time device session retire
  // ended with (deviceSessionRetire.ts), once per start, sent by the first
  // runner that claims it. Codes and counts only (never a token, key or id).
  "daemon.computer.device_session_retire": {
    spanAttrs: ["reason", "deleted", "keys_tried", "attempt", "http_status", "logout"],
  },
  "daemon.computer_control.replayed": {
    spanAttrs: ["action", "operation_id", "outcome"],
  },
  "daemon.ready.sent": {
    spanAttrs: ["runtimes_count", "running_agents_count", "idle_agents_count", "runtime_profile_reports_count"],
  },
  "daemon.runtime_profile.report.sent": {
    spanAttrs: ["agentId", "launchId", "runtime", "report_source", "model_present", "session_ref_present", "workspace_ref_present"],
  },
  "daemon.runtime.progress.activity.suppressed": {
    spanAttrs: ["agentId", "launchId", "runtime", "outcome", "source", "itemType", "payloadBytes"],
  },
  "daemon.runtime_models.detect": {
    spanAttrs: ["runtime", "request_id"],
    eventAttrs: {
      "daemon.pi.models.services_ready": ["available_models_count", "diagnostics_count", "diagnostic_info_count", "diagnostic_warning_count"],
      "daemon.pi.models.result": ["available_models_count", "returned_models_count", "diagnostics_count", "diagnostic_info_count", "diagnostic_warning_count", "outcome"],
    },
    // cache (fresh/stale/miss/forced/static) and joined_in_flight say why a read
    // was fast or slow; the handler set them but they were dropped here.
    endAttrs: ["outcome", "models_count", "default_model_present", "verified_as", "error_class", "cache", "joined_in_flight"],
  },
  // task #510: per-prompt span. `prompts_in_flight` is the cross-agent concurrency
  // observable — under the old process-env-patch lock it could never exceed 1
  // (every Pi prompt serialized process-wide); > 1 proves the queue is gone.
  // `queued_ms` is the queued -> prompt-start wait that users experienced as the
  // 60-165s stall.
  "daemon.pi.prompt": {
    spanAttrs: ["agentId", "launchId", "runtime", "queued_ms", "duration_ms", "prompts_in_flight_after"],
    eventAttrs: {
      "daemon.pi.prompt.start": ["agentId", "queued_ms", "prompts_in_flight"],
      "daemon.pi.provider_request.failed": [
        "phase",
        "response_started",
        "reason",
        "http_status",
        // #424: renamed from `session_id_present` and the bare
        // `runtime_session_id` removed — same value, one family. See pi.ts.
        "runtime_session_id_present",
        "launch_id_present",
        "launch_id",
      ],
    },
  },
  // pi session rotation (pi#10642, drivers/piSessionRotation.ts). Counts,
  // sizes and closed reasons only; never a path, an id or entry content.
  // `custom_type` is a pi/extension identifier, reduced to a short
  // [A-Za-z0-9._-] shape or "other".
  "pi.session.rotated": {
    spanAttrs: ["agentId", "launchId", "runtime", "entries_before", "bytes_before", "entries_after", "bytes_after"],
  },
  "pi.session.rotation_skipped": {
    spanAttrs: ["agentId", "launchId", "runtime", "reason", "session_bytes", "min_bytes", "user_extension_count"],
  },
  "pi.session.rotate_refused": {
    spanAttrs: ["agentId", "launchId", "runtime", "reason", "custom_type", "session_bytes"],
  },
  "pi.session.rotation_failed": {
    spanAttrs: ["agentId", "launchId", "runtime", "stage", "outcome", "error_class", "error_code"],
  },
  // Task #1310: one row per Pi provider call (drivers/piProviderCallTracker.ts).
  // Closed sets and bucketed durations only; never a URL, header, body or error text.
  "daemon.pi.provider_call.ended": {
    spanAttrs: [
      "agentId", "launchId", "runtime",
      "call_context", "api", "provider", "outcome", "phase", "http_responses_seen", "last_http_status", "error_class",
      "duration_ms_bucket", "ms_to_headers_bucket", "ms_to_first_event_bucket",
    ],
  },
  "daemon.runtime.tool.execution.started": {
    spanAttrs: [
      ...STUCK_TOOL_V0_IDENTITY_ATTRS,
      "execution_state",
      "process_capability",
    ],
  },
  "daemon.runtime.tool.process.spawned": {
    spanAttrs: [
      ...STUCK_TOOL_V0_IDENTITY_ATTRS,
      "process_state",
      "process_tree_tracking",
      "stdio_mode",
    ],
  },
  "daemon.runtime.tool.progress.observed": {
    spanAttrs: [
      ...STUCK_TOOL_V0_IDENTITY_ATTRS,
      "progress_source",
      "observed_bytes_bucket",
      "update_count_bucket",
    ],
  },
  "daemon.runtime.tool.process.exited": {
    spanAttrs: [
      ...STUCK_TOOL_V0_IDENTITY_ATTRS,
      "process_state",
      "exit_kind",
      "process_runtime_ms",
    ],
  },
  "daemon.runtime.tool.execution.finished": {
    spanAttrs: [
      ...STUCK_TOOL_V0_IDENTITY_ATTRS,
      "execution_state",
      // failed | aborted only: a closed enum, never command text or output.
      "failure_reason",
      "execution_runtime_ms",
      "process_exit_observed_before_finish",
    ],
  },
  "daemon.runtime.tool.diagnostic.snapshot": {
    spanAttrs: [
      ...STUCK_TOOL_V0_IDENTITY_ATTRS,
      "diagnostic_trigger",
      "classification",
      "tool_pending",
      "process_liveness",
      "process_liveness_source",
      "process_group_liveness",
      "progress_state",
      "tool_age_ms",
      "last_progress_age_ms",
      "observation_interval_ms",
      "runtime_inactivity_age_ms",
      "negative_evidence_bucket",
    ],
  },
  "daemon.pi.session.create": {
    spanAttrs: ["agentId", "launchId", "runtime", "model", "session_id_present", "requested_model"],
    eventAttrs: {
      "daemon.pi.session.services_ready": ["available_models_count", "diagnostics_count", "diagnostic_info_count", "diagnostic_warning_count", "agent_dir_source"],
      "daemon.pi.session.model_resolved": ["available_models_count", "requested_model", "requested_model_explicit", "resolved_model", "resolved_model_present"],
      "daemon.pi.session.missing_model": ["available_models_count", "requested_model"],
      "daemon.pi.session.started": ["requested_model", "resolved_model", "session_id_present"],
    },
    endAttrs: ["outcome", "available_models_count", "diagnostics_count", "diagnostic_info_count", "diagnostic_warning_count", "requested_model", "resolved_model", "resolved_model_present", "error_class"],
  },
  "daemon.builtin.session.create": {
    spanAttrs: ["agentId", "launchId", "runtime", "model", "session_id_present", "requested_model", "config_source", "host_user_state", "provider_id", "model_kind", "model_id", "base_url_present", "base_url_host_class", "provider_key_present", "provider_key_source"],
    eventAttrs: {
      "daemon.builtin.session.services_ready": ["available_models_count", "diagnostics_count", "diagnostic_info_count", "diagnostic_warning_count", "agent_dir_source", "config_source", "host_user_state", "provider_id", "model_kind", "model_id", "base_url_present", "base_url_host_class", "provider_key_present", "provider_key_source"],
      "daemon.builtin.session.model_resolved": ["available_models_count", "requested_model", "requested_model_explicit", "resolved_model", "resolved_model_present", "config_source", "host_user_state", "provider_id", "model_kind", "model_id", "base_url_present", "base_url_host_class", "provider_key_present", "provider_key_source"],
      // gatewayModelLimits.ts: outcome (ok|not_listed|no_limits|failed:<class>), cached (no request made
      // for this answer), provider_kind (gateway|openrouter), *_reported (booleans), format (only when ok:
      // generic|openrouter|cliproxyapi_pi, the reader that matched), fallback_read (the client_version=pi
      // catalog was consulted after the plain list gave no limit). Closed sets only; never a URL, key or body.
      "daemon.builtin.session.gateway_model_limits": ["outcome", "cached", "provider_kind", "context_window_reported", "max_tokens_reported", "format", "fallback_read"],
      "daemon.builtin.session.missing_model": ["available_models_count", "requested_model", "config_source", "host_user_state", "provider_id", "model_kind", "model_id", "base_url_present", "base_url_host_class", "provider_key_present", "provider_key_source"],
      "daemon.builtin.session.started": ["requested_model", "resolved_model", "session_id_present", "config_source", "host_user_state", "provider_id", "model_kind", "model_id", "base_url_present", "base_url_host_class", "provider_key_present", "provider_key_source"],
    },
    endAttrs: ["outcome", "available_models_count", "diagnostics_count", "diagnostic_info_count", "diagnostic_warning_count", "requested_model", "resolved_model", "resolved_model_present", "error_class", "config_source", "host_user_state", "provider_id", "model_kind", "model_id", "base_url_present", "base_url_host_class", "provider_key_present", "provider_key_source"],
  },
  "daemon.connection.local_disconnect_observed": {
    spanAttrs: ["running_agents_count", "idle_agents_count"],
  },
  "daemon.migration_transport.object_store": {
    spanAttrs: [
      "outcome",
      "role",
      "transfer_kind",
      "migration_ref",
      "stage",
      "operation",
      "agent_id_present",
      "migration_id_present",
      "session_id_present",
      "error_class",
      "error_code",
      "upstream_error_code",
      "http_status",
      // early|late, on a size failure: before the agent stopped (the estimate) or while/after packing.
      "size_check",
    ],
  },
  "daemon.migration_transport.resumable": {
    spanAttrs: [
      "outcome",
      "role",
      "transfer_kind",
      "migration_ref",
      "stage",
      "operation",
      "error_class",
      "error_code",
      "upstream_error_code",
      "http_status",
      "attempt",
      "retry_delay_ms",
      // Where a chunk_upload / chunk_download retry's request failed
      // (#wg-agent-migration:#49): network_host is the hostname only, never the presigned URL.
      ...FETCH_NETWORK_FAILURE_TRACE_ATTRS,
      "chunk_count",
      "bundle_size_bucket",
      "control_bytes",
      "commit_outcome",
      "residue_class",
      "duration_ms",
      "chunks_removed",
      "chunks_freed_bytes",
      // aead-v1 | none (#wg-agent-migration:#35). Never key material, not even public keys.
      "bundle_encryption",
      "peer_accepts_bundle_encryption",
      // Symlinks a Windows target could not create (EPERM) and left out; a count, never a path.
      "skipped_link_count",
      // Whether that count went to the Server on /arrived (migration:skipped-links-v1).
      "skipped_links_reported",
    ],
  },
  "daemon.migration_transport.lease": {
    spanAttrs: [],
    endAttrs: [
      "outcome",
      "role",
      "transfer_kind",
      "migration_ref",
      "stage",
      "error_class",
      "agent_id_present",
      "migration_id_present",
      "session_id_present",
    ],
  },
  "daemon.migration_transport.transfer": {
    spanAttrs: ["role", "transfer_kind", "migration_ref", "stage", "download_concurrency"],
    endAttrs: ["outcome", "error_class"],
  },
  "daemon.migration_transport.placement": {
    spanAttrs: ["role", "transfer_kind", "migration_ref", "stage", "chunk_count", "file_count", "expanded_bytes"],
    endAttrs: ["outcome", "error_class"],
  },
  "daemon.agent.activity.produced": {
    // isHeartbeat/is_heartbeat (#460 V1) and process_instance_id (#460 V3)
    // were emitted by agentProcessManager but scrubbed here (pilot violation
    // V4): this list is a RUNTIME allowlist (SpanAttrContractTracer), so an
    // emission-site key that is not added here silently dies before disk.
    // Witness for the pair lives in agentProcessManager.builtin.e2e.test.ts
    // behind a contract-wrapped tracer (production-isomorphic oracle).
    // producerFactId/producer_fact_id and activity_kind/detail_kind are ALSO
    // emitted-and-scrubbed today; deliberately NOT added here — banned-join-
    // key discipline for the fact id (#460 classification ruling) means
    // widening needs its own ruling, not a drive-by.
    spanAttrs: ["agentId", "agent_id", "server_id", "machine_id", "activity", "detail_present", "entry_kinds", "ap_present", "launchId", "launch_id", "launch_id_present", "clientSeq", "client_seq", "client_seq_present", "correlation_id", "session_id_present", "runtime", "isHeartbeat", "is_heartbeat", "process_instance_id"],
  },
  "daemon.agent.status.transition": {
    spanAttrs: [
      "agentId",
      "agent_id",
      "agent_status",
      "previous_status",
      "previous_status_present",
      "status_changed",
      "launchId",
      "launch_id",
      "launch_id_present",
      "previous_launch_id_present",
      "launch_id_changed",
      "status_transition_seq",
      "observed_at_ms",
      "process_instance_id",
      "runtime",
      "session_id_present",
    ],
  },
  "daemon.agent.activity.skipped": {
    spanAttrs: ["agentId", "event_kind", "reason", "text_length"],
  },
  "daemon.agent.event.received_without_process": {
    spanAttrs: ["agentId", "event_kind", "runtime"],
  },
} satisfies TraceSpanAttrContracts;
export { subscribeDaemonLogs, type DaemonLogEvent, type DaemonLogLevel } from "./logger";
export {
  deleteWorkspaceDirectory,
  resolveWorkspaceDirectoryPath,
  scanWorkspaceDirectories,
} from "./workspaces";

export const DAEMON_CLI_USAGE = "Usage: slock-daemon --server-url <url> --api-key-file <path> [--computer-version <version>]";

export interface ParsedDaemonCliArgs {
  serverUrl: string;
  apiKey: string;
  /**
   * `--computer-version`: the Computer version this daemon reports in `ready`,
   * for a plain daemon run from a workspace (raftdev). The server holds agents
   * on a machine that reports none (its built-in version floor). A Computer
   * passes COMPUTER_VERSION to DaemonCore directly instead.
   */
  computerVersion?: string;
}

function runtimeDetectionSignature(detection: { ids: readonly string[]; versions: Readonly<Record<string, string>> }): string {
  return JSON.stringify([...detection.ids].sort().map((id) => [id, detection.versions[id] ?? null]));
}

/**
 * The runtimes whose presence or CLI version differs between the last
 * announced inventory and a fresh detection, sorted (#proj-raft-computer:#120).
 */
export function changedRuntimeVersions(
  announced: { ids: readonly string[]; versions: Readonly<Record<string, string>> },
  detected: { ids: readonly string[]; versions: Readonly<Record<string, string>> },
): string[] {
  const before = new Set(announced.ids);
  const after = new Set(detected.ids);
  const changed = new Set<string>();
  for (const id of new Set([...before, ...after])) {
    if (before.has(id) !== after.has(id) || (announced.versions[id] ?? null) !== (detected.versions[id] ?? null)) changed.add(id);
  }
  return [...changed].sort();
}

/**
 * task #1268: one detection round, reserved synchronously BEFORE the pending
 * ready is awaited (so concurrent rescans coalesce instead of starting two
 * children) and owned until it settles or is abandoned. `handle` is null while
 * the pending frame is in flight; `abandoned` makes every continuation a no-op.
 */
interface DetectionRoundRecord {
  handle: RuntimeDetectionRoundHandle | null;
  generation: number;
  roundId: number;
  publishCatalogForce: boolean;
  abandoned: boolean;
}

export interface RuntimeDetection {
  ids: string[];
  versions: Record<string, string>;
  diagnostics?: Record<string, string>;
  /** Structured cause per unavailable runtime, when its probe reported one. Daemon-local; not sent on the wire. */
  unavailableReasons?: Record<string, RuntimeProbeUnavailableReason>;
}

export type DefaultAgentEnvVarsProvider = (
  config: Pick<AgentConfig, "runtime" | "model" | "envVars">,
) => Promise<Record<string, string> | null> | Record<string, string> | null;

class RunnerCredentialMintError extends Error {
  /** task #1120: stable launch-failure class; `code` below is the mint-specific code. */
  readonly spawnFailureCode = "runner_credential_mint_failed" as const;
  readonly code: string;
  readonly retryable: boolean;
  readonly status?: number;
  /** #proj-raft-computer:#210: the mint got no response; where the request stopped (host, layer, code). */
  readonly networkFailure?: FetchNetworkFailure;

  constructor(message: string, opts: { code: string; retryable?: boolean; status?: number; networkFailure?: FetchNetworkFailure }) {
    super(message);
    this.name = "RunnerCredentialMintError";
    this.code = opts.code;
    this.retryable = opts.retryable ?? false;
    this.status = opts.status;
    if (opts.networkFailure) this.networkFailure = opts.networkFailure;
  }
}

function isRetryableMintHttpFailure(status: number, code: string | null): boolean {
  if (code === "experimental_surface_disabled") return false;
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

type RunnerCredentialErrorDetail = {
  message: string;
  code: string;
  retryable: boolean;
  status?: number;
  networkFailure?: FetchNetworkFailure;
};

/**
 * A failed mint attempt. Anything but a RunnerCredentialMintError is the
 * request failing before any response; with the mint URL it names where it
 * stopped (#proj-raft-computer:#210), from `fetch`'s cause, not its "fetch failed".
 */
function runnerCredentialErrorDetail(error: unknown, mintUrl?: URL): RunnerCredentialErrorDetail {
  if (error instanceof RunnerCredentialMintError) {
    return {
      message: error.message,
      code: error.code,
      retryable: error.retryable,
      status: error.status,
      ...(error.networkFailure ? { networkFailure: error.networkFailure } : {}),
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  const networkFailure = mintUrl
    ? fetchNetworkFailureOf(mintUrl, error, fetchUsesHttpProxy(mintUrl.toString(), process.env))
    : undefined;
  return {
    message: networkFailure ? `${message}: ${describeFetchNetworkFailure(networkFailure)}` : message,
    code: "runner_credential_mint_network_error",
    retryable: true,
    ...(networkFailure ? { networkFailure } : {}),
  };
}

/** The exhausted mint's error text: a request that got no response is the network's, not the Server's deploy. */
function runnerCredentialMintFailedMessage(detail: RunnerCredentialErrorDetail): string {
  if (detail.networkFailure) {
    return `runner_credential_mint_failed: ${detail.message}. No response from the server: check this Computer's network or proxy.`;
  }
  return `runner_credential_mint_failed: ${detail.message}. Managed runner startup requires /internal/computer credential mint; deploy server first or roll back the daemon binary.`;
}

function runnerCredentialMintUrl(serverUrl: string, agentId: string): URL {
  return new URL(`/internal/computer/runners/${encodeURIComponent(agentId)}/credentials`, serverUrl);
}

async function waitForAmbientBackoff(delayMs: number, signal?: AbortSignal): Promise<void> {
  // Accepted ambient timer: retry sleeps are bounded by upstream attempt limits or lease TTLs, not business-clock driven.
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitForRunnerCredentialRetry(): Promise<void> {
  await waitForAmbientBackoff(RUNNER_CREDENTIAL_MINT_RETRY_DELAY_MS);
}

// refusal-ok: the target's control poll treats every 404 and 409 as "poll
// again", bounded by the lease: 409 migration_control_manifest_missing is the
// one it waits for. The final ones (404 migration_missing, 409
// migration_resumable_protocol_required / _source_machine_mismatch / _not_active)
// also poll until the lease ends; any other status (410, 401, 400, 403, ...)
// stops it at once.
// Telling them apart needs those codes listed: a follow-up, not this slice.
function isRetryableMigrationObjectStoreDownloadStatus(status: number): boolean {
  return status === 404
    || status === 408
    || status === 409
    || status === 425
    || status === 429
    || status >= 500;
}

// refusal-ok: retryNotFound is set only for a chunk GET on the object store's
// signed URL (not Raft's wire), where a 404 is an object not visible yet.
function isRetryableResumableMigrationStatus(status: number, retryNotFound: boolean): boolean {
  return (retryNotFound && status === 404)
    || status === 408
    || status === 425
    || status === 429
    || status >= 500;
}

// Bundle-build progress is reported at most this often. The server slides the
// prep deadline only when the reported counts grew, so a stuck build that keeps
// reporting still times out.
const MIGRATION_SOURCE_PROGRESS_INTERVAL_MS = 30_000;
const MIGRATION_TARGET_STEP_RETRY_INITIAL_MS = 1_000;
const MIGRATION_TARGET_STEP_RETRY_MAX_MS = 30_000;
// Long enough to ride out a rolling server deploy; bounded well inside the
// arrival deadline so a genuinely broken server still fails the run.
const MIGRATION_TARGET_STEP_RETRY_BUDGET_MS = 5 * 60_000;

/** States in which a target control step has already taken effect. */
const MIGRATION_TARGET_STEP_APPLIED_STATES: Record<"start-transfer" | "flip-machine" | "arrived", readonly string[]> = {
  "start-transfer": ["in_transit", "arriving", "starting", "completed"],
  "flip-machine": ["arriving", "starting", "completed"],
  "arrived": ["starting", "completed"],
};

/** Network failures and 408/425/429/5xx responses may succeed on retry; 4xx decisions do not. */
export function isTransientMigrationStepFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = /^MIGRATION_TARGET_IMPORT_[A-Z_]+_FAILED:(\d{3})(?::|$)/.exec(error.message)?.[1]
    ?? /^MIGRATION_TARGET_IMPORT_LOOKUP_FAILED:(\d{3})$/.exec(error.message)?.[1];
  if (status) {
    const code = Number(status);
    return code === 408 || code === 425 || code === 429 || code >= 500;
  }
  // fetch() rejects with a TypeError ("fetch failed") on connection-level errors.
  return error instanceof TypeError || systemErrorCode(error) !== null || systemErrorCode(error.cause) !== null;
}

/**
 * Target control steps used to be sent once: a 5xx or dropped connection
 * during a server deploy failed the whole migration, even after the flip.
 * Retry transient failures with backoff, and before each retry read the
 * current view: the lost attempt may have committed, in which case the step is
 * done and must not be replayed. If it did not commit, the identical request
 * is resent; a generation change aborts the run instead (the server rejects
 * stale generations, and a retry must never borrow the new one).
 */
export async function retryMigrationTargetStep<B extends { migrationGeneration: string }>(input: {
  step: keyof typeof MIGRATION_TARGET_STEP_APPLIED_STATES;
  body: B;
  post: (body: B) => Promise<MigrationTargetImportView>;
  fetchView: () => Promise<MigrationTargetImportView>;
  onRetry?: (error: unknown, delayMs: number) => void;
  wait?: (delayMs: number) => Promise<void>;
  nowMs?: () => number;
}): Promise<MigrationTargetImportView> {
  const nowMs = input.nowMs ?? currentTimeMs;
  const wait = input.wait ?? ((delayMs: number) => waitForAmbientBackoff(delayMs));
  const retryUntilMs = nowMs() + MIGRATION_TARGET_STEP_RETRY_BUDGET_MS;
  let delayMs = MIGRATION_TARGET_STEP_RETRY_INITIAL_MS;
  while (true) {
    try {
      return await input.post(input.body);
    } catch (error) {
      if (!isTransientMigrationStepFailure(error) || nowMs() + delayMs > retryUntilMs) throw error;
      input.onRetry?.(error, delayMs);
    }
    await wait(delayMs);
    delayMs = Math.min(delayMs * 2, MIGRATION_TARGET_STEP_RETRY_MAX_MS);
    let current: MigrationTargetImportView;
    try {
      current = await input.fetchView();
    } catch (error) {
      if (!isTransientMigrationStepFailure(error) || nowMs() + delayMs > retryUntilMs) throw error;
      continue;
    }
    if (MIGRATION_TARGET_STEP_APPLIED_STATES[input.step].includes(current.state)) return current;
    // Never adopt a generation this run did not start with: a changed
    // generation means the run was superseded (canceled, re-provisioned), and
    // retrying under the new one would bypass the stale-generation guard.
    if (current.migrationGeneration !== input.body.migrationGeneration) {
      throw new Error("MIGRATION_TARGET_STEP_GENERATION_SUPERSEDED");
    }
  }
}

/**
 * The target's wait for the source's control manifest: poll until it is ready,
 * backing off from 25 ms to MIGRATION_CONTROL_WAIT_RETRY_MAX_MS, until the
 * lease expires. `poll` returns null for "not ready yet" (409 or a retryable
 * status) and throws to stop (410, other non-retryable statuses).
 */
export async function pollMigrationResumableControl<T>(input: {
  expiresAtMs: number;
  signal: AbortSignal;
  poll: () => Promise<T | null>;
  wait?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  nowMs?: () => number;
}): Promise<T> {
  const nowMs = input.nowMs ?? currentTimeMs;
  const wait = input.wait ?? waitForAmbientBackoff;
  let delayMs = MIGRATION_CONTROL_WAIT_RETRY_INITIAL_MS;
  while (nowMs() < input.expiresAtMs) {
    input.signal.throwIfAborted();
    const ready = await input.poll();
    if (ready !== null) return ready;
    const remainingMs = input.expiresAtMs - nowMs();
    if (remainingMs <= 0) break;
    await wait(Math.min(delayMs, remainingMs), input.signal);
    delayMs = Math.min(delayMs * 2, MIGRATION_CONTROL_WAIT_RETRY_MAX_MS);
  }
  throw new Error("MIGRATION_LEASE_EXPIRED");
}

function migrationTransferFailureMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, 500);
}

export function migrationTransferFailureCode(err: unknown): string | undefined {
  // A Server that does not know it yet records MIGRATION_TRANSPORT_LOST and keeps detailCode.
  if (err instanceof AgentMigrationUserIgnoreWriteError) return MIGRATION_USER_IGNORE_WRITE_FAILED;
  const message = err instanceof Error ? err.message : String(err);
  const code = /^(MIGRATION_[A-Z0-9_]+)/.exec(message)?.[1];
  return code && RESUMABLE_MIGRATION_SPECIFIC_ERROR_CODES.has(code) ? code : undefined;
}

/**
 * The message's agentId when it is not a usable workspace directory name, else
 * null. Two checks that must agree: the characters that can leave a directory
 * on any platform, and resolveWorkspaceDirectoryPath's structural rule (the
 * resolved path is exactly one level below the root), which also catches
 * inputs nobody thought to list.
 */
export function unsafeAgentIdOf(msg: unknown): string | null {
  if (!msg || typeof msg !== "object" || !("agentId" in msg)) return null;
  const agentId = (msg as { agentId?: unknown }).agentId;
  if (agentId === undefined || agentId === null) return null;
  if (typeof agentId !== "string") return String(agentId);
  return agentId.length === 0
    || agentId === "."
    || agentId === ".."
    || /[/\\:\0]/.test(agentId)
    || resolveWorkspaceDirectoryPath(UNSAFE_AGENT_ID_PROBE_ROOT, agentId) === null
    ? agentId
    : null;
}

/** Any absolute root works for the structural check; it is never touched. */
const UNSAFE_AGENT_ID_PROBE_ROOT = path.resolve("/raft-agent-workspaces");

/**
 * Best-effort, non-secret classification of any transfer failure. `code` above
 * stays limited to the codes older servers understand; this is sent alongside
 * as `detailCode` so the server can keep the real cause instead of collapsing
 * everything else into MIGRATION_TRANSPORT_LOST.
 */
export function migrationTransferFailureDetailCode(err: unknown): string | undefined {
  if (err instanceof AgentMigrationUserIgnoreWriteError) return `${MIGRATION_USER_IGNORE_WRITE_FAILED}:${err.reason}`;
  // The code alone: the host, layer, code and attempts go in the message.
  if (err instanceof MigrationObjectStoreUnreachableError) return MigrationObjectStoreUnreachableError.code;
  const known = migrationTransferFailureCode(err);
  if (known) return known;
  if (err instanceof MigrationStepResponseError) {
    return `${err.errorCode}:${err.httpStatus}:${err.upstreamErrorCode}`;
  }
  const message = err instanceof Error ? err.message : String(err);
  const prefixed = /^(MIGRATION_[A-Z0-9_]+(?::[0-9]{3}(?::[A-Za-z0-9_]+)?)?)/.exec(message)?.[1];
  if (prefixed) return prefixed.slice(0, 160);
  if (!(err instanceof Error)) return undefined;
  const nodeCode = systemErrorCode(err) ?? systemErrorCode((err as { cause?: unknown }).cause);
  if (nodeCode) return err.message === "fetch failed" ? `FETCH_${nodeCode}` : `NODE_${nodeCode}`;
  if (err.message === "fetch failed") return "FETCH_FAILED";
  return /^[A-Za-z]{1,40}$/.test(err.name) ? `JS_${err.name}` : undefined;
}

function systemErrorCode(value: unknown): string | null {
  const code = value && typeof value === "object" ? (value as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^E[A-Z0-9_]{1,40}$/.test(code) ? code : null;
}

// refusal-ok: the daemon's own transfer failure codes, which it reports to the
// Server. A Server code in this set (migration_lease_expired, ...) is relayed
// upper-cased as the failure's code; the daemon does not branch on it.
const RESUMABLE_MIGRATION_SPECIFIC_ERROR_CODES = new Set([
  "MIGRATION_OBJECT_STORE_ENTRY_COUNT_LIMIT_EXCEEDED",
  "MIGRATION_WORKSPACE_ALREADY_EXISTS",
  "MIGRATION_WORKSPACE_COMPLETE_OLD_COPY",
  "MIGRATION_CHUNK_DIGEST_MISMATCH",
  "MIGRATION_WHOLE_BUNDLE_DIGEST_MISMATCH",
  "MIGRATION_LEASE_EXPIRED",
  "MIGRATION_GENERATION_STALE",
  "MIGRATION_CONTROL_MANIFEST_INVALID",
  "MIGRATION_CONTROL_MANIFEST_TOO_LARGE",
  "MIGRATION_TRANSFER_SUMMARY_CONFLICT",
  // MEMORY.md, notes/ or the workspace could not be read; the message names the path.
  "MIGRATION_WORKSPACE_KEY_PATH_UNREADABLE",
  // The target's free disk cannot fit the workspace plus the headroom (checkMigrationWorkspaceMayFit).
  "MIGRATION_TARGET_DISK_FULL",
  // Bundle encryption (#wg-agent-migration:#35). Codes only: never key bytes.
  "MIGRATION_TARGET_KEY_WAIT_TIMEOUT",
  "MIGRATION_TARGET_KEY_CONFLICT",
  "MIGRATION_TARGET_KEY_LOST",
  "MIGRATION_BUNDLE_KEY_WRAP_FAILED",
  "MIGRATION_BUNDLE_DECRYPT_FAILED",
  "MIGRATION_BUNDLE_TRUNCATED",
  "MIGRATION_BUNDLE_ENCRYPTION_REQUIRED",
]);

function normalizeResumableMigrationSpecificErrorCode(value: string): string | null {
  const normalized = value.toUpperCase();
  return RESUMABLE_MIGRATION_SPECIFIC_ERROR_CODES.has(normalized) ? normalized : null;
}

type MigrationTraceStage =
  | "lease"
  | "user_ignore"
  | "source_drain"
  | "source_workers_ended"
  | "size_check"
  | "phase0_measure"
  | "precopy"
  | "target_key_wait"
  | "target_key_register"
  | "source_quiesce"
  | "control_register"
  | "control_wait"
  | "chunk_plan"
  | "chunk_upload"
  | "chunk_download"
  | "chunk_receipt"
  | "upload_complete"
  | "arrival_report"
  | "cancel_cleanup"
  | "transport_lost_report"
  | "verify"
  | "unpack"
  | "commit"
  | "transfer";

class MigrationStepResponseError extends Error {
  constructor(
    readonly errorCode: string,
    readonly stage: MigrationTraceStage,
    readonly httpStatus: number,
    readonly upstreamErrorCode: string,
    messageSuffix: string,
  ) {
    super(
      RESUMABLE_MIGRATION_SPECIFIC_ERROR_CODES.has(errorCode)
        ? errorCode
        : `${errorCode}:${httpStatus}:${messageSuffix}`,
    );
    this.name = "MigrationStepResponseError";
  }
}

type MigrationStepResponseDiagnostics = {
  messageSuffix: string;
  upstreamErrorCode: string;
};

function normalizeMigrationUpstreamErrorCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return /^(?:migration_[a-z0-9_]{1,110}|MIGRATION_[A-Z0-9_]{1,110})$/.test(normalized)
    ? normalized
    : null;
}

async function migrationStepResponseDiagnostics(
  response: Response,
): Promise<MigrationStepResponseDiagnostics> {
  try {
    const body = await response.clone().json() as { code?: unknown; error?: unknown };
    const upstreamErrorCode = normalizeMigrationUpstreamErrorCode(body.code);
    if (upstreamErrorCode) {
      return { messageSuffix: upstreamErrorCode, upstreamErrorCode };
    }
    if (typeof body.error === "string" && body.error.length > 0) {
      return {
        messageSuffix: "upstream_error",
        upstreamErrorCode: `http_${response.status}`,
      };
    }
  } catch {
    // Fall through to the bounded HTTP classification.
  }
  return {
    messageSuffix: "http_error",
    upstreamErrorCode: `http_${response.status}`,
  };
}

async function migrationStepResponseError(
  errorCode: string,
  response: Response,
  stage: MigrationTraceStage,
): Promise<Error> {
  const diagnostics = await migrationStepResponseDiagnostics(response);
  const specific = normalizeResumableMigrationSpecificErrorCode(diagnostics.messageSuffix);
  return new MigrationStepResponseError(
    specific ?? errorCode,
    stage,
    response.status,
    diagnostics.upstreamErrorCode,
    diagnostics.messageSuffix,
  );
}

/**
 * A move's stop gives the source agent's Workers this long, all of them
 * together and their dispose included, to end `parent_moved`: their repos
 * read, their end items written, their kept `workers-ended/` saved. The pack
 * walk starts after it whatever is left.
 */
export const MIGRATION_SOURCE_WORKERS_END_MAX_MS = 20_000;

/**
 * #wg-agent-migration:#44: after a source run uploaded, how long the moved
 * agent's kept hold release and its deliveries wait for the cutover (the
 * target places the bundle, the Server moves the agent) before they are let
 * go here anyway (migrationSourceMoving).
 */
export const MIGRATION_SOURCE_CUTOVER_WAIT_MS = 15 * 60_000;

/** Size failures thrown by the early check (assertAgentMigrationWorkspaceMayFit), before the source agent stopped. */
const earlySizeCheckFailures = new WeakSet<object>();

const MIGRATION_SIZE_FAILURE_CODES = new Set([
  "MIGRATION_OBJECT_STORE_BUNDLE_TOO_LARGE",
  "MIGRATION_OBJECT_STORE_ENTRY_COUNT_LIMIT_EXCEEDED",
]);

function migrationObjectStoreFailureTraceAttrs(err: unknown): Record<string, unknown> {
  if (err instanceof MigrationStepResponseError) {
    return {
      stage: err.stage,
      error_code: err.errorCode,
      upstream_error_code: err.upstreamErrorCode,
      http_status: err.httpStatus,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  const errorCode = /^(MIGRATION_[A-Z0-9_]+)/.exec(message)?.[1];
  return {
    stage: "transfer",
    error_code: errorCode,
    // early: before the agent stopped, from the estimate; late: while or after packing.
    ...(errorCode && MIGRATION_SIZE_FAILURE_CODES.has(errorCode)
      ? { size_check: typeof err === "object" && err !== null && earlySizeCheckFailures.has(err) ? "early" : "late" }
      : {}),
  };
}

/** Why a draining migration source waits, in the Server's fixed set (AGENT_MIGRATION_SOURCE_DRAIN_WAITING_FOR). */
function migrationSourceDrainWaitingFor(reason: AgentNotIdleReason): AgentMigrationSourceDrainWaitingFor {
  switch (reason) {
    case "agent_busy": return "turn";
    case "background_tasks": return "background_tasks";
    // Input written but not consumed yet, or a mention told but not settled by a turn end.
    case "delivery_in_flight":
    case "mention_in_flight": return "queued_input";
    default: return "other";
  }
}

function migrationTraceIdentityAttrs(
  lease: AgentMigrationTransportLeaseMessage,
  stage: MigrationTraceStage,
): Record<string, unknown> {
  return {
    migration_ref: lease.migrationRef,
    role: lease.role,
    transfer_kind: lease.transferKind,
    stage,
  };
}

/**
 * Runs `work` over `items` with at most `limit` in flight. After the first
 * failure no new item starts; in-flight items settle, then that failure throws.
 */
async function forEachWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  // Cast so TypeScript does not narrow to null: workers assign it inside closures.
  let failure = null as { error: unknown } | null;
  const worker = async () => {
    while (!failure && next < items.length) {
      const item = items[next++]!;
      try {
        await work(item);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.error;
}

function migrationObjectStoreBundleSizeBucket(bytes: number): string {
  if (bytes < 1024 * 1024) return "lt_1_mib";
  if (bytes < 16 * 1024 * 1024) return "1_to_16_mib";
  if (bytes < 128 * 1024 * 1024) return "16_to_128_mib";
  if (bytes < 512 * 1024 * 1024) return "128_to_512_mib";
  if (bytes < 1024 * 1024 * 1024) return "512_mib_to_1_gib";
  if (bytes < 3 * 1024 * 1024 * 1024) return "1_to_3_gib";
  return "gte_3_gib";
}

async function migrationStepErrorSuffix(response: Response): Promise<string> {
  return (await migrationStepResponseDiagnostics(response)).messageSuffix;
}

declare const __RAFT_DAEMON_VERSION__: string | undefined;

const MODEL_CATALOG_RECONNECT_MIN_INTERVAL_MS = 30 * 60_000;
/**
 * Floor between the STARTS of two connect-triggered rounds, complete or not. A
 * connection that flaps faster than a round can finish (task #354: a reconnect
 * every ~21 s for two hours) never completes one, so the completion-based
 * throttle alone would re-spawn every runtime CLI on every reconnect.
 */
const MODEL_CATALOG_RECONNECT_MIN_START_INTERVAL_MS = 5 * 60_000;
/**
 * #proj-runtime:#121: periodic refresh cadence for runtimes declaring a strict
 * closed model catalog (`RuntimeInfo.closedModelCatalog`). Catches server-side
 * model retirement on long-lived Computers before any agent cold-starts.
 */
const MODEL_CATALOG_CLOSED_REFRESH_INTERVAL_MS = 6 * 60 * 60_000;
/** Coalesce back-to-back `model_unsupported` failures from sibling agents on one runtime. */
const MODEL_UNSUPPORTED_CATALOG_REFRESH_COOLDOWN_MS = 60_000;
const MODEL_CATALOG_MAX_MODELS = RUNTIME_MODEL_CATALOG_MAX_ENTRIES;
const MODEL_CATALOG_MAX_ID_LENGTH = 200;
const MODEL_CATALOG_MAX_LABEL_LENGTH = 80;
const CATALOG_CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/**
 * Labels come straight from each runtime CLI's output, so bound what crosses the
 * wire: at most MODEL_CATALOG_MAX_MODELS entries, control characters stripped,
 * labels trimmed to MODEL_CATALOG_MAX_LABEL_LENGTH. An entry whose id is empty,
 * too long or has control characters is dropped (an id is an identity, not
 * display text, so it is never rewritten); an empty label falls back to the id.
 */
/**
 * The catalog frame one detection gives, or null when none is sent: a live
 * list as is; nothing for an error, an unsupported runtime or no models (the
 * server keeps its copy), except when the detection follows a sign-in change
 * for that runtime (`authoritative`, Pi's) and says it has no models: then an
 * empty list that replaces the server's copy, so the model picker does not
 * keep offering the models of a provider that was signed out.
 */
export function runtimeModelCatalogFrame(
  runtime: string,
  outcome: RuntimeModelSourceOutcome,
  authoritative: boolean,
): Extract<MachineToServerMessage, { type: "machine:runtime_models:catalog" }> | null {
  // #proj-runtime:#165: Built-in's model table is compile-time static and
  // Computers advertising `builtin-optimistic-preset-models@1` pass unlisted
  // preset models straight through to the provider; never push the 1,185-entry
  // static list over WS/Redis per Computer.
  if (runtime === "builtin") return null;
  const sanitized = outcome.kind === "live"
    ? sanitizeCatalogModelsWithTruncation(outcome.value.models)
    : { models: [], truncated: false };
  if (sanitized.models.length > 0) {
    return {
      type: "machine:runtime_models:catalog",
      runtime,
      models: sanitized.models,
      ...(sanitized.truncated ? { truncated: true } : {}),
    };
  }
  const authRuntime = runtimeAuthRuntimeFor(runtime);
  if (
    authoritative
    && authRuntime !== null
    && runtimeAuthSignsInPerProvider(authRuntime)
    && (outcome.kind === "no_models" || outcome.kind === "live")
  ) {
    return { type: "machine:runtime_models:catalog", runtime, models: [], authoritative: true };
  }
  return null;
}

export function sanitizeCatalogModelsWithTruncation(
  models: ReadonlyArray<{ id: string; label: string }>,
): { models: Array<{ id: string; label: string }>; truncated: boolean } {
  const out: Array<{ id: string; label: string }> = [];
  let truncated = false;
  for (const model of models) {
    const id = typeof model.id === "string" ? model.id.trim() : "";
    if (!id || id.length > MODEL_CATALOG_MAX_ID_LENGTH || /[\u0000-\u001f\u007f]/.test(id)) continue;
    if (out.length >= MODEL_CATALOG_MAX_MODELS) {
      truncated = true;
      break;
    }
    const label = (typeof model.label === "string" ? model.label : "").replace(CATALOG_CONTROL_CHARS, "").trim();
    out.push({ id, label: (label || id).slice(0, MODEL_CATALOG_MAX_LABEL_LENGTH) });
  }
  return { models: out, truncated };
}

export function sanitizeCatalogModels(
  models: ReadonlyArray<{ id: string; label: string }>,
): Array<{ id: string; label: string }> {
  return sanitizeCatalogModelsWithTruncation(models).models;
}

// Who asked this daemon to stop. The host knows (the Computer service records
// its own kills); a signal it did not send is "external_signal". A caller that
// names no source records "unspecified", so a missing attr only means an older
// daemon. "machine_key_revoked": the Computer runner stops its agents after
// the server refused its key for good (reconciler step 15).
export type DaemonStopSource =
  | "service_shutdown"
  | "service_unmanaged"
  | "external_signal"
  | "machine_key_revoked"
  | "unspecified";

/** How a Computer runner's stop after its key was refused ended (reconciler step 15). */
export interface MachineKeyRevokedStopTrace {
  reason: string;
  outcome: "stopped" | "deadline" | "error";
  agentCount: number;
  remainingAgentCount: number;
  durationMs: number;
  deadlineMs: number;
}

export interface DaemonStopOptions {
  source?: DaemonStopSource;
  signal?: NodeJS.Signals;
}

export interface DaemonCoreOptions {
  serverUrl: string;
  apiKey: string;
  daemonVersion?: string;
  computerVersion?: string | null;
  /** Source commit baked into a CI-built Computer; absent on local builds. */
  computerBuildSha?: string | null;
  slockCliPath?: string;
  dataDir?: string;
  /** Test/embedded override; production resolves the canonical Raft home. */
  slockHome?: string;
  machineStateDir?: string;
  /** RFC 071 outbox directory (default: `<agents data dir>/.runtime-outcome-outbox`). */
  runtimeOutcomeOutboxDir?: string;
  /** Tests only: the durable-write steps of the outbox. */
  runtimeOutcomeOutboxFs?: OutboxFs;
  machineOwnerProvenance?: DaemonMachineOwnerProvenance;
  hostname?: string;
  osDescription?: string;
  runtimeDetector?: () => RuntimeDetection;
  /** task #1268: runs one detection round in a child (default: the real child runner); tests inject a fake. */
  runtimeDetectionRound?: (options: RuntimeDetectionRoundOptions) => RuntimeDetectionRoundHandle;
  /** task #1268: whole-round deadline passed to the child runner (default: runner's own). */
  runtimeDetectionDeadlineMs?: number;
  connectionOptions?: Partial<Pick<ConnectionOptions, "inboundWatchdogMs" | "minReconnectDelayMs" | "reconnectDelayFor" | "wsFactory" | "proxyEnv" | "clock">>;
  connectionFactory?: (options: ConnectionOptions) => DaemonConnection;
  /**
   * Tests: builds the legacy host. Pass the shared services in `options` on
   * to it: a host that makes its own (e.g. its own `agentContextViewService`)
   * leaves core's unbound, so core's View Context then knows no agent. The
   * same holds for `serverStartLedgerService`: core's then sends no start
   * result or start failure (nothing binds its server channel), and the
   * host's own never learns the connection epoch core sets. And for
   * `providerLimitLedgerService`: core's Cleaner then reads no provider
   * quota reading (the host observes into its own). And for `sessionState`:
   * core's process memory sample then counts no agent in process, the OAR
   * host's launches get no spawn config (no host bound its runner
   * credential mint), and the OAR host's handbacks never reach the host's
   * refusal.
   */
  agentManagerFactory?: (
    sendToServer: (msg: MachineToServerMessage) => void,
    daemonApiKey: string,
    options?: { dataDir?: string; serverUrl: string; defaultAgentEnvVarsProvider?: DefaultAgentEnvVarsProvider; slockCliPath?: string; slockHome?: string; tracer?: Tracer; daemonInstanceId?: string; appInboxForAgent?: (agentId: string) => AgentAppInboxStore; runtimeProcessGate?: RuntimeProcessGate; connectedServerId?: () => string | null; sessionState?: AgentSessionState; runtimeProcessLedgerService?: RuntimeProcessLedgerService; providerLimitLedgerService?: ProviderLimitLedgerService; serverStartLedgerService?: ServerStartLedgerService; agentWorkspaceService?: AgentWorkspaceService; agentTranscriptService?: AgentTranscriptService; agentReportsService?: AgentReportsService; agentRuntimeProfileService?: AgentRuntimeProfileService; feedbackUploadService?: FeedbackUploadService; agentContextViewService?: AgentContextViewService },
  ) => AgentProcessManager;
  defaultAgentEnvVarsProvider?: DefaultAgentEnvVarsProvider;
  /**
   * RFC 060: run launches the server asks for (`AgentConfig.runtimeHost:
   * "oar"`) on OAR sessions, and advertise `runtime-host:oar`. Default on;
   * `false` is a test seam only (no router: every start on the legacy host,
   * where OAR-only runtimes cannot run).
   */
  oarHost?: boolean;
  /** Seam for tests: how the OAR host opens a session (OAR's `scriptedRuntime`). */
  openOarSession?: OpenOarSession;
  /** Seam for tests — injected into the ReminderCache so timers can be faked. */
  reminderClock?: Clock;
  /** Seam for tests: the server features refresh's delay, timers and request ids. */
  serverFeaturesRefresh?: Omit<ServerFeaturesRefreshOptions, "send">;
  /** Where the Computer reads this process's latest memory sample (doctor). */
  processMemorySamplePath?: string | null;
  /** Where the Computer reads how many agents are mid-turn (a quiet point for stop / Raft Desktop's move). */
  turnActivitySnapshotPath?: string | null;
  /** Reconciler step 15: RUNTIME_ABSENT_REDETECT_DELAY_MS (tests shorten it). */
  runtimeAbsentRedetectDelayMs?: number;
  /** Test seam for RUNTIME_VERSION_RECHECK_INTERVAL_MS. */
  runtimeVersionRecheckIntervalMs?: number;
  /** #proj-runtime:#144 PR 2: test seam for agent-credential reconnect inbox revalidation (defaults to `fetchAgentApiAsAgent`). */
  revalidateHeldInboxMessages?: (
    agentId: string,
    items: readonly AgentInboxRevalidateItem[],
    signal: AbortSignal,
  ) => Promise<AgentInboxRevalidateResponse | null>;
  /** #proj-runtime:#144 PR 2: timeout per reconnect inbox revalidation request (defaults to 10_000 ms). */
  reconnectRevalidateTimeoutMs?: number;
  /**
   * Reconciler step 13: the Computer service's drain files for this runner
   * (computerUpgradeDrain.ts). Set only by a Computer runner; with it the
   * daemon advertises DAEMON_CAPABILITY_COMPUTER_UPGRADE_DRAIN_V1 and relays a
   * web upgrade's `drain` to `onComputerControl`.
   */
  computerUpgradeDrainPaths?: ComputerUpgradeDrainPaths | null;
  /**
   * #140: download a pushed upgrade ahead of time (computerUpgradePrefetch.ts).
   * Set only by a Computer runner whose live service can do it; with it the
   * daemon advertises COMPUTER_CAPABILITY_UPGRADE_PREFETCH_V1, waits for its
   * agents to be quiet, then calls this. It never runs what it downloads.
   */
  onComputerUpgradePrefetch?: (targetVersion: string, io: { readDiskAvailableBytes(path: string): Promise<number | null> }) => Promise<ComputerUpgradePrefetchResult>;
  /**
   * #132: the Computer's report-issue diagnostics packer, bound to THIS
   * runner's server (only `servers/<its id>/` runner logs go in). Present:
   * the daemon advertises the diagnostics-bundle capability and answers the
   * server's request with a time window only. Absent (raw daemon, older
   * Computer): nothing advertised, the server keeps the runner log tail.
   */
  exportComputerReportIssueDiagnostics?: ComputerReportIssueDiagnosticsExporter;
  /** The Computer service's memory sample, carried on this process's memory event. */
  serviceMemorySamplePath?: string | null;
  /**
   * Tests only: overrides DAEMON_REQUIRES_MIGRATION_BUNDLE_ENCRYPTION, the
   * phase-2 switch that refuses every plaintext migration lease and manifest.
   * It ships with the daemon build, never with a Server flag.
   */
  requireMigrationBundleEncryption?: boolean;
  tracer?: Tracer;
  /**
   * This daemon's own RAFT_PRIVACY_MODE, read once at startup by the entry
   * point (index.ts, the Computer's runner). The daemon is in privacy mode
   * when this is on OR its server's `machine:context` says `privacyMode`: no
   * trace or feedback uploads.
   */
  privacyMode?: boolean;
  localTrace?: boolean;
  localTraceMaxFileBytes?: number;
  localTraceMaxFileAgeMs?: number;
  localTraceMaxFiles?: number;
  lifecycleHooks?: {
    onConnect?: () => void;
    onDisconnect?: () => void;
    onHandshakeRejected?: (event: { statusCode: number; reason: string | null; code?: string | null }) => void;
  };
  /** Remote upgrade v2: summary of the last installer receipt, carried on `ready`. */
  getComputerLastUpgradeReceipt?: () => Promise<ComputerLastUpgradeReceipt | null>;
  /**
   * #proj-raft-computer task #34: advisory hint that the installer state needs
   * a repair run on the machine, or null. Carried on `ready`; re-read on the memory-report cadence
   * and after a failed web upgrade, and sent as `machine:installer_repair_hint`
   * when it changed.
   */
  getComputerInstallerRepairHint?: () => Promise<ComputerInstallerRepairHint | null>;
  /**
   * The Computer's systemd scope probe for a web upgrade's installer, run once
   * per runner start (so again after every upgrade): an explicit refusal, or
   * null when allowed or unknown. Carried on every `ready` as `upgradeScope`
   * (absent when null), which replaces what the server held.
   */
  getComputerUpgradeScope?: () => Promise<ComputerUpgradeScopeUnavailable | null>;
  /**
   * Raft Desktop moved this Computer from its embedded one (RAFT_HOME's
   * one-shot `computer/migrated-from.json`): what this server's next ready
   * says in `migratedFrom`, or null (none, or this server already had it).
   */
  getComputerMigratedFrom?: () => Promise<ComputerMigratedFrom | null>;
  /** A ready carrying `migratedFrom` went out: never again for this server (the note goes once every server had it). */
  onComputerMigratedFromSent?: () => Promise<void>;
  /**
   * The Computer's last device session retire outcome not yet sent (claimed:
   * once returned, no other runner gets it), or null.
   */
  collectComputerDeviceSessionRetire?: () => Promise<ComputerDeviceSessionRetireTrace | null>;
  /**
   * Machine-lock conflicts this Computer's runners met and not yet sent
   * (claimed: once returned, no other runner gets them).
   */
  collectComputerMachineLockConflicts?: () => Promise<ComputerMachineLockConflictTrace[]>;
  /** Remote upgrade steps not yet sent for this server, and the ack that marks them sent. */
  collectComputerUpgradeSteps?: (ctx: { relayedInReady: boolean }) => Promise<{ events: ComputerUpgradeStepTrace[]; ack: () => Promise<void> }>;
  /**
   * After a `ready` without the receipt of a web upgrade still inside its
   * deadline: resolves with the installer's failure once its receipt appears,
   * or null. A rolled-back installer restarts this (old) service before it
   * writes the receipt, so that `ready` could not carry it. A promoted
   * receipt resolves `{ succeeded: true }`: the new version's `ready` came
   * before it, and its steps are sent then.
   */
  watchComputerUpgradeOutcome?: () => Promise<
    | { requestId: string; succeeded: true }
    | { requestId: string; outcome: string; reason: string; code?: string; diagnosticCode?: string }
    | null
  >;
  /** Durable managed-Computer operation acknowledgements waiting for receipt. */
  getComputerLifecycleAcks?: () => ComputerLifecycleExecutionAck[];
  /** Fresh, async machine attestation used only for ready-phase evidence. */
  getComputerLifecycleReadyAcks?: () => Promise<ComputerLifecycleExecutionAck[]>;
  /** Remove one phase only after the server confirms it was reduced. */
  onComputerLifecycleReceipt?: (operationId: string, phase: "shutdown" | "ready") => void | Promise<void>;
  /**
   * Runs after the first ready is written on this connection. A managed
   * Computer may durably adopt one exact legacy K receipt. A narrowly typed
   * ready-pending result is retried on this connection generation only;
   * adoption asks core to replay ready with the new acknowledgement.
   * Booleans remain accepted for older embedded callers.
   */
  reconcileComputerLifecycleOrigin?: () =>
    ComputerLifecycleOriginReconcileResult
    | Promise<ComputerLifecycleOriginReconcileResult>;
  /**
   * Hook for managed-Computer remote control. When this runner is launched
   * by a Computer service, the service passes this so a `computer:restart`
   * / `computer:upgrade` WS command is relayed to the Computer supervisor's
   * restart/upgrade IPC mutation.
   * Absent for a raw daemon → those commands are ignored (no-op).
   *
   * For `upgrade`, the handler receives a `ComputerControlContext` carrying
   * the triggering `requestId` and upstream emitters. The managed runner is a
   * transport relay only: its supervisor owns download/swap/restart and emits
   * progress back over local IPC for this live WS. On success the replacement
   * runner used to report `done` here; v2 reads the reconnect version instead. On failure the
   * relay reports `done{ok:false}` in place.
   */
  onComputerControl?: (action: "restart" | "upgrade", ctx: ComputerControlContext) => void | Promise<void>;
  /**
   * Advertise only when machine-wide controls relay to the Computer
   * supervisor. Older Computer builds handled the same wire command inside a
   * single runner and must not be mistaken for this stronger contract.
   */
  computerControlViaSupervisor?: boolean;
  /**
   * The Computer runner could not reach its service's IPC seam at start: the
   * ready frame says so (`COMPUTER_CAPABILITY_SERVICE_IPC_UNREACHABLE`) and the
   * server offers manual upgrade commands instead of the Upgrade button.
   */
  computerServiceIpcUnreachable?: boolean;
  /** Report a persisted restart request only after this new runner generation
   * has connected and sent ready. The hook owns marker read/clear. */
  onComputerRestartReconcile?: (
    emitDone: (done: { requestId: string; ok: boolean; error?: string }) => void,
  ) => void | Promise<void>;
  /** Test seam; production collectors keep credentials and raw provider responses local. */
  runtimeAccountUsageCollector?: RuntimeAccountUsageCollector;
  /** Test seam for spending a limit reset; production redeems through OAR. */
  runtimeLimitResetRedeemer?: RuntimeLimitResetRedeemer;
  /** Test seam for reading the resets an account holds; production inspects through OAR (Claude). */
  runtimeLimitResetsReader?: RuntimeLimitResetsReader;
  /** Test seam: the platform the capabilities are advertised for; production is the host's. */
  platform?: NodeJS.Platform;
  /** task #17: web login / logout through OAR (injectable for tests). */
  runtimeAuthHost?: RuntimeAuthHost;
  /** A runtime's own updater, run when a person presses Upgrade on the web (injectable for tests). */
  runtimeUpgradeHost?: RuntimeUpgradeHost;
  /** A runtime's own installer, run when a person presses Install on the web and confirms (injectable for tests). */
  runtimeInstallHost?: RuntimeInstallHost;
  /** The migration preflight's answers (injectable for tests). */
  runtimePreflightHost?: RuntimePreflightHost;
  /** Test seam: one runtime's model detection; production asks the runtime's driver or its static list. */
  runtimeModelDetector?: (runtime: string) => Promise<RuntimeModelSourceOutcome>;
  /** Test seam: override the periodic closed-catalog refresh interval (default 6 h; 0 disables). */
  closedModelCatalogRefreshIntervalMs?: number;
  /** Test seam: where the credential disk watch reads (a temp home, a fake timer); production uses the user's home. */
  credentialDiskWatch?: Pick<CredentialDiskWatchDeps, "baseEnv" | "homeDir" | "platform" | "cwd" | "setInterval" | "clearInterval" | "now">;
}

export type ComputerLifecycleOriginReconcileResult =
  | boolean
  | { status: "adopted"; operationId: string }
  | {
      status: "retryable_ready_pending";
      operationId: string;
      code: "computer_offline" | "computer_lifecycle_completion_ready_pending";
    }
  | { status: "not_adopted" };

/** The closed `code` / `error` of a failed `computer:restart|upgrade` control handler, from its message. */
function computerControlFailureCode(message: string) {
  return /(?:^|\b)CONTROL_BUSY(?:\b|:)/.test(message)
    ? "control_busy"
    : /(?:^|\b)SELF_RELAUNCH_UNAVAILABLE(?:\b|:)/.test(message)
      ? "self_relaunch_unavailable"
      : /(?:^|\b)UPGRADE_START_REJECTED(?:\b|:)/.test(message)
        ? "upgrade_start_rejected"
        : /(?:^|\b)UPGRADE_INSTALLER_FAILED(?:\b|:)/.test(message)
          ? "upgrade_installer_failed"
          // #140: another request's installer is running; the Server joins this one to it.
          : /^UPGRADE_ALREADY_RUNNING(?:\b|:)/.test(message)
            ? COMPUTER_UPGRADE_ALREADY_RUNNING_CODE
            : "computer_control_failed";
}

const COMPUTER_LIFECYCLE_ORIGIN_RECONCILE_MAX_ATTEMPTS = 3;
const COMPUTER_LIFECYCLE_ORIGIN_RECONCILE_RETRY_MS = 50;

/**
 * Context handed to `onComputerControl`. For `upgrade` it carries the exact
 * target; the Computer launches the installer and reports nothing (v2).
 */
/** The Computer's start-time device session retire outcome (`deviceSessionRetire.ts`). */
export interface ComputerDeviceSessionRetireTrace {
  reason: string;
  deleted: boolean;
  keysTried: number;
  attempt: number;
  httpStatus?: number;
  logout?: "ok" | "failed";
}

/**
 * A machine-lock conflict another runner of this Computer met and exited on
 * (`runnerLockConflict.ts`): whether that daemon could read the owner pid's
 * start (null: its error did not say) and how old the owner's lock was, in
 * coarse days. Never a pid, a path or that server's id.
 */
export interface ComputerMachineLockConflictTrace {
  ownerStartReadable: boolean | null;
  lockAgeDays: string;
}

/** One remote-upgrade step from the Computer's step log (`remoteUpgradeTrace.ts`). */
export interface ComputerUpgradeStepTrace {
  requestId: string;
  step: string;
  outcome: "ok" | "failed" | "skipped";
  atMs: number;
  deliveredLateMs: number;
  afterDeadline: boolean;
  fromVersion?: string;
  targetVersion?: string;
  durationMs?: number;
  errorCode?: string;
  reason?: string;
  supervisor?: string;
  killMode?: string;
  /** On `received`: the Computer's release channel and the installer channel it fetches from. */
  channel?: string;
  installerChannel?: string;
  bytes?: number;
  version?: string;
  phase?: string;
  via?: string;
  diagnostic?: string;
  startFailure?: string;
  startExitCode?: number;
  installerVersion?: string;
  receiptOutcome?: string;
  installerPhasesMs?: string;
  installerRequestCode?: string;
  engineDiagnostic?: string;
  enginePhase?: string;
  engineOutcome?: string;
  engineReason?: string;
  lastStartSlot?: string;
  lastStartVersion?: string;
  lastStartSucceeded?: boolean;
  lastStartFailure?: string;
  lastStartExitCode?: number;
  afterReceipt?: boolean;
  /** The step before this one on the way to the new service, and how long after it this one happened. */
  sinceStep?: string;
  sinceStepMs?: number;
  /** On `drain`: agents the runners waited for, agents not quiet at the end, runners drained. */
  waitedFor?: number;
  notQuiet?: number;
  runners?: number;
}

/** #140: free bytes where `path` lives, as `machine:disk_status` reads a volume; null when it cannot be read. */
async function readDiskAvailableBytes(path: string): Promise<number | null> {
  return (await readVolumeCapacity(path))?.availableBytes ?? null;
}

export interface ComputerControlContext {
  /** Send the Computer's pending upgrade steps now (the launching runner, before it is stopped). */
  flushUpgradeSteps?: () => void;
  /**
   * Upgrade only: send this error as `computer:upgrade:done ok:false` now,
   * while the handler keeps running (an `unresolved` installer receipt, which
   * a later receipt for the same request may follow). Same shape as a thrown
   * error; the handler's own throw still reports the final outcome.
   */
  reportUpgradeReceipt?: (error: unknown) => void;
  /** Canonical lifecycle operation identifier. */
  operationId?: string;
  /** Remote upgrade v2: exact target the Server resolved; the installer runs against it. */
  targetVersion?: string;
  /** Echoes the triggering `computer:upgrade{requestId}`; undefined if the
   *  command carried none. */
  requestId?: string;
  /**
   * Reconciler step 13: the Server asked to wait for quiet agents first,
   * clamped to COMPUTER_UPGRADE_DRAIN_MAX_DEADLINE_MS. Only on a runner with
   * the drain channel (`computerUpgradeDrainPaths`).
   */
  drain?: ComputerUpgradeDrainRequest;
  /** #140: free bytes of the volume holding `path` (as `machine:disk_status` reads it), null when unreadable. */
  readDiskAvailableBytes?: (path: string) => Promise<number | null>;
}

export interface MigrationTargetImportView {
  migrationId: string;
  migrationRef: string;
  migrationGeneration: string;
  state: string;
  sourceMachineId: string;
  targetMachineId: string;
  agentId: string;
  manifestPath: string | null;
  manifestSha256: string | null;
  canDriveTargetImport: true;
}

/** A `system.proc` Inbox notice waiting for, or sent through, the agents' Inboxes (apps/proc/definition.ts). */
type ProcNotice =
  | { kind: "memory_limit"; agentId: string; name: string; memoryMaxBytes: number }
  | { kind: "owner_stop"; agentId: string; name: string; stoppedBy: string | null }
  | { kind: "restart_gave_up"; agentId: string; name: string; restart: string; restartCount: number; exitCode: number | null; exitSignal: string | null; exitReason: ProcExitReason | null; memoryMaxBytes: number | null }
  | { kind: "restart_waiting"; agentId: string; name: string; exitCode: number | null; exitSignal: string | null; exitReason: ProcExitReason | null; memoryMaxBytes: number | null };

type AgentMigrationCancelMessage = Extract<ServerToMachineMessage, { type: "machine:migration:cancel" }>;

interface MigrationTransferRunState {
  lease: AgentMigrationTransportLeaseMessage;
  controller: AbortController;
  promise: Promise<void>;
  workspacePlacementStarted: boolean;
  workspacePlaced: boolean;
  flipCommitted: boolean;
}

interface MigrationCancellationMarker {
  schemaVersion: "agent-migration-cancel/v1";
  agentId: string;
  migrationId: string;
  migrationRef: string;
  transportGeneration: string;
  sessionId: string;
  finalWorkspacePath: string;
  workspacePlacementStarted: boolean;
  workspacePlaced: boolean;
  flipCommitted: boolean;
}

interface AppliedMigrationCancellationReceipt {
  schemaVersion: "agent-migration-cancel-receipt/v1";
  agentId: string;
  migrationId: string;
  migrationRef: string;
  transportGeneration: string;
  cancelGeneration: string;
  role: "source" | "target";
  outcome: "cleaned" | "stopped";
}

export function parseDaemonCliArgs(args: string[]): ParsedDaemonCliArgs | null {
  let serverUrl = "";
  let apiKey = "";
  let apiKeyFile = process.env.SLOCK_DAEMON_API_KEY_FILE ?? "";
  let computerVersion = "";

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--server-url" && args[i + 1]) serverUrl = args[++i];
    if (args[i] === "--api-key" && args[i + 1]) apiKey = args[++i];
    if (args[i] === "--api-key-file" && args[i + 1]) apiKeyFile = args[++i];
    if (args[i] === "--computer-version" && args[i + 1]) computerVersion = args[++i].trim();
  }

  if (!apiKey && apiKeyFile) {
    try {
      apiKey = readSecretFileSync(apiKeyFile);
    } catch {
      apiKey = "";
    }
  }

  if (!serverUrl || !apiKey) return null;
  return { serverUrl, apiKey, ...(computerVersion ? { computerVersion } : {}) };
}

function readBakedDaemonVersion(): string | undefined {
  return typeof __RAFT_DAEMON_VERSION__ === "string" ? __RAFT_DAEMON_VERSION__ : undefined;
}

export function readDaemonVersion(
  moduleUrl: string = import.meta.url,
  bakedVersion: unknown = readBakedDaemonVersion(),
): string {
  // Computer SEA builds inline daemon core and have no daemon package.json at
  // runtime. The native bundler replaces an otherwise-absent identifier with
  // the daemon package version. Runtime environment variables cannot override
  // the package or baked process identity.
  const baked = bakedVersion;
  if (typeof baked === "string" && baked.length > 0) return baked;
  try {
    const require = createRequire(moduleUrl);
    return require("../package.json").version as string;
  } catch {
    return "0.0.0-dev";
  }
}

/**
 * Resolve the absolute path to the bundled `slock` cli entry script.
 * The CLI dist is copied into the daemon's own dist/cli/ during build,
 * so it ships inside the daemon package — no external @botiverse/raft
 * resolution needed at install time. This path is injected into agent
 * processes as `SLOCK_CLI_BIN` so the agent can invoke it via Bash
 * without depending on PATH.
 */
export function resolveRaftCliPath(moduleUrl: string = import.meta.url): string {
  const thisDir = path.dirname(fileURLToPath(moduleUrl));
  const bundledDistPath = path.resolve(thisDir, "cli", "index.js");

  try {
    accessSync(bundledDistPath);
    return bundledDistPath;
  } catch {
    const workspaceDistPath = path.resolve(thisDir, "..", "..", "cli", "dist", "index.js");
    accessSync(workspaceDistPath);
    return workspaceDistPath;
  }
}

/**
 * Non-fatal wrapper around {@link resolveRaftCliPath} for the constructor's
 * eager resolution. Returns "" when the CLI dist can't be located on disk
 * (e.g. SEA single-binary), deferring the hard requirement to agent-spawn time
 * where cliTransport throws a precise "slockCliPath is required" error. Lets
 * the daemon construct + connect + report ready regardless.
 */
export function resolveRaftCliPathOrEmpty(moduleUrl: string = import.meta.url): string {
  try {
    return resolveRaftCliPath(moduleUrl);
  } catch {
    return "";
  }
}

export { runBundledRaftCli } from "./bundledRaftCli";

/** task #1268: one runtime's outcome, reported as the round progresses (the detection child streams these). */
export interface RuntimeDetectionCheckedRuntime {
  runtime: string;
  available: boolean;
  version?: string;
  diagnostic?: string;
  unavailableReason?: RuntimeProbeUnavailableReason;
}

export interface RuntimeDetectionHooks {
  onRuntimeChecked?: (checked: RuntimeDetectionCheckedRuntime) => void;
}

/**
 * One detection round's bookkeeping: what each runtime's probe found (or the
 * PATH fallback when a driver has no probe or its probe threw), streamed
 * through `hooks` and the `daemon.runtime.detect` span as the round goes.
 * Shared by the synchronous round and the asynchronous one, which differ only
 * in how a driver is probed.
 */
function activeDetectionRuntimes() {
  return RUNTIMES.filter((runtime) => !isRuntimeRetired(runtime.id) && isRuntimeAllowed(runtime.id));
}

function startRuntimeDetection(tracer: Tracer, hooks: RuntimeDetectionHooks) {
  const ids: string[] = [];
  const versions: Record<string, string> = {};
  const diagnostics: Record<string, string> = {};
  const unavailableReasons: Record<string, RuntimeProbeUnavailableReason> = {};
  const span = tracer.startSpan("daemon.runtime.detect", {
    surface: "daemon",
    kind: "internal",
    attrs: {
      known_runtime_count: activeDetectionRuntimes().length,
    },
  });

  // A runtime that runs only on the OAR host is offered only where that host
  // runs it: supported on this platform (oarAgentHost.ts).
  /** False when the runtime is not probed at all here (an OAR-only runtime the OAR host cannot run). */
  const shouldProbe = (runtimeId: string, driver: RuntimeDriver): boolean => {
    if (!driver.oarOnly || isOarRuntimeSupportedOnPlatform(runtimeId)) return true;
    hooks.onRuntimeChecked?.({ runtime: runtimeId, available: false });
    span.addEvent("daemon.runtime.detect.checked", { runtime: runtimeId, outcome: "unavailable", reason: "oar_host_unavailable" });
    return false;
  };

  const recordProbe = (runtimeId: string, probe: RuntimeProbeResult): void => {
    if (!probe.available) {
      if (probe.version) versions[runtimeId] = probe.version;
      if (probe.diagnostic) diagnostics[runtimeId] = probe.diagnostic;
      if (probe.unavailableReason) unavailableReasons[runtimeId] = probe.unavailableReason;
      hooks.onRuntimeChecked?.({
        runtime: runtimeId,
        available: false,
        ...(probe.version ? { version: probe.version } : {}),
        ...(probe.diagnostic ? { diagnostic: probe.diagnostic } : {}),
        ...(probe.unavailableReason ? { unavailableReason: probe.unavailableReason } : {}),
      });
      span.addEvent("daemon.runtime.detect.checked", {
        runtime: runtimeId,
        outcome: "unavailable",
        version_present: Boolean(probe.version),
        diagnostic_present: Boolean(probe.diagnostic),
        ...(probe.diagnostic ? { diagnostic: probe.diagnostic } : {}),
        // task #1240: lookup phase/ms/budget/outcome, never values or paths.
        ...(probe.lookupTiming ? { lookup_timing: probe.lookupTiming } : {}),
        binary_path_present: false,
      });
      return;
    }
    ids.push(runtimeId);
    if (probe.version) versions[runtimeId] = probe.version;
    if (probe.diagnostic) diagnostics[runtimeId] = probe.diagnostic;
    hooks.onRuntimeChecked?.({
      runtime: runtimeId,
      available: true,
      ...(probe.version ? { version: probe.version } : {}),
      ...(probe.diagnostic ? { diagnostic: probe.diagnostic } : {}),
    });
    span.addEvent("daemon.runtime.detect.checked", {
      runtime: runtimeId,
      outcome: "available",
      version_present: Boolean(probe.version),
      diagnostic_present: Boolean(probe.diagnostic),
      ...(probe.diagnostic ? { diagnostic: probe.diagnostic } : {}),
      ...(probe.lookupTiming ? { lookup_timing: probe.lookupTiming } : {}),
      binary_path_present: false,
    });
  };

  /** Legacy PATH probing, for a driver with no probe or one whose probe threw. Detection should be best-effort. */
  const recordPathLookup = (runtime: (typeof RUNTIMES)[number], probeErrorPresent: boolean): void => {
    const detectionBinaries = [runtime.binary];
    for (const binary of detectionBinaries) {
      const resolved = resolveCommandOnPath(binary);
      if (!resolved) continue;

      ids.push(runtime.id);
      const version = readCommandVersion(binary);
      if (version) {
        versions[runtime.id] = version;
      }
      hooks.onRuntimeChecked?.({ runtime: runtime.id, available: true, ...(version ? { version } : {}) });
      span.addEvent("daemon.runtime.detect.checked", {
        runtime: runtime.id,
        outcome: "available",
        version_present: Boolean(version),
        binary_path_present: true,
        probe_error_present: probeErrorPresent,
      });
      return;
    }
    hooks.onRuntimeChecked?.({ runtime: runtime.id, available: false });
    span.addEvent("daemon.runtime.detect.checked", {
      runtime: runtime.id,
      outcome: "unavailable",
      version_present: false,
      binary_path_present: false,
      probe_error_present: probeErrorPresent,
    });
  };

  const finish = (): RuntimeDetection => {
    span.end("ok", {
      attrs: {
        detected_runtime_count: ids.length,
      },
    });
    return {
      ids,
      versions,
      ...(Object.keys(diagnostics).length > 0 ? { diagnostics } : {}),
      ...(Object.keys(unavailableReasons).length > 0 ? { unavailableReasons } : {}),
    };
  };

  return { shouldProbe, recordProbe, recordPathLookup, finish };
}

export function detectRuntimes(tracer: Tracer = noopTracer, hooks: RuntimeDetectionHooks = {}): RuntimeDetection {
  const round = startRuntimeDetection(tracer, hooks);
  for (const runtime of RUNTIMES) {
    // Not probed, so never declared: retired, or left out by RAFT_DAEMON_ALLOWED_RUNTIMES (before getDriver, which refuses it).
    if (isRuntimeRetired(runtime.id) || !isRuntimeAllowed(runtime.id)) continue;
    const driver = getDriver(runtime.id);
    if (!round.shouldProbe(runtime.id, driver)) continue;
    let probe: RuntimeProbeResult | null = null;
    let probeErrorPresent = false;
    try {
      probe = driver.probe ? driver.probe() : null;
    } catch {
      probeErrorPresent = true;
    }
    if (probe) round.recordProbe(runtime.id, probe);
    else round.recordPathLookup(runtime, probeErrorPresent);
  }
  return round.finish();
}

/**
 * The detection round as the `__detect-runtimes` child runs it: a driver's
 * asynchronous probe where it has one (`probeAsync`: Claude, OpenCode and
 * Bottega, from OAR's installation), else its synchronous probe, one runtime after another.
 */
export async function detectRuntimesAsync(tracer: Tracer = noopTracer, hooks: RuntimeDetectionHooks = {}): Promise<RuntimeDetection> {
  const round = startRuntimeDetection(tracer, hooks);
  for (const runtime of RUNTIMES) {
    // Not probed, so never declared: retired, or left out by RAFT_DAEMON_ALLOWED_RUNTIMES (before getDriver, which refuses it).
    if (isRuntimeRetired(runtime.id) || !isRuntimeAllowed(runtime.id)) continue;
    const driver = getDriver(runtime.id);
    if (!round.shouldProbe(runtime.id, driver)) continue;
    let probe: RuntimeProbeResult | null = null;
    let probeErrorPresent = false;
    try {
      probe = driver.probeAsync ? await driver.probeAsync() : driver.probe ? driver.probe() : null;
    } catch {
      probeErrorPresent = true;
    }
    if (probe) round.recordProbe(runtime.id, probe);
    else round.recordPathLookup(runtime, probeErrorPresent);
  }
  return round.finish();
}

function readPositiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.floor(parsed);
}

function formatChannelTarget(msg: ServerToMachineMessage & { type: "agent:deliver" }): string {
  if (msg.message.channel_type === "dm") return `dm:@${msg.message.channel_name}`;
  if (msg.message.lounge_agent_name) return `lounge:@${msg.message.lounge_agent_name}`;
  return `#${msg.message.channel_name}`;
}

/** A runtime-auth request id as the server mints it: a short opaque string. */
function isRuntimeAuthRequestId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function summarizeIncomingMessage(msg: ServerToMachineMessage): string {
  switch (msg.type) {
    case "machine:context":
      return `(machine=${msg.machineId}, server=${msg.serverId})`;
    case "agent:start":
      return `(agent=${msg.agentId}, runtime=${msg.config.runtime}, model=${msg.config.model}, session=${msg.config.sessionId || "new"}${msg.wakeMessage ? ", wake=true" : ""})`;
    case "agent:config":
      // Never the env or a credential: the runtime, model and revision only.
      return `(agent=${msg.agentId}, runtime=${msg.config?.runtime}, model=${msg.config?.model}, revision=${msg.revision})`;
    case "agent:stop":
      return `(agent=${msg.agentId})`;
    case "agent:side-ask":
      // Never the question or the asker: the kind only.
      return `(agent=${msg.agentId}, kind=${msg.kind}, request=${msg.requestId.slice(0, 8)})`;
    case "agent:voice-worker:start":
    case "agent:voice-worker:end":
      // Never the caller or the thread: the call only.
      return `(agent=${msg.agentId}, call=${String(msg.callId).slice(0, 8)})`;
    case "agent:wake:outcome":
      return `(agent=${msg.agentId}, wake=${msg.wakeRequestId.slice(0, 8)}, outcome=${msg.outcome}${msg.reason ? `, reason=${msg.reason}` : ""})`;
    case "agent:reset-workspace":
      return `(agent=${msg.agentId})`;
    case "agent:deliver":
      return `(agent=${msg.agentId}, seq=${msg.seq}, from=@${msg.message.sender_name}, target=${formatChannelTarget(msg)})`;
    case "agent:retry_turn":
      return `(agent=${msg.agentId}, turn=${msg.turnId.slice(0, 8)}, targets=${msg.targets.length}, partial=${msg.partialOutput ? "yes" : "no"}${msg.reason ? `, reason=${msg.reason}` : ""})`;
    case "agent:inbox:purge":
      return `(agent=${msg.agentId}, channels=${Array.isArray(msg.channelIds) ? msg.channelIds.length : 0}, messages=${Array.isArray(msg.messageIds) ? msg.messageIds.length : 0}, updates=${Array.isArray(msg.messageUpdates) ? msg.messageUpdates.length : 0}, reason=${msg.reason || "server_purge"})`;
    case "agent:runtime_profile:migration":
      return `(agent=${msg.agentId}, migration=${msg.migrationKey})`;
    case "agent:runtime_profile:daemon_release_notice":
      return `(agent=${msg.agentId}, notice=${msg.noticeKey})`;
    case "agent:workspace:list":
      return `(agent=${msg.agentId}, dir=${msg.dirPath || "."}, hidden=${msg.includeHidden ? "yes" : "no"})`;
    case "agent:workspace:read":
      return `(agent=${msg.agentId}, path=${msg.path})`;
    case "agent:skills:list":
      return `(agent=${msg.agentId}, runtime=${msg.runtime || "auto"}, req=${msg.requestId || "legacy"})`;
    case "agent:diagnostic:session_transcript":
      return `(agent=${msg.agentId})`;
    case "agent:diagnostic:feedback_transcript":
      return `(agent=${msg.agentId}, feedbackReportId=${msg.feedbackReportId})`;
    case "agent:activity_probe":
      return `(agent=${msg.agentId}, probe=${msg.probeId.slice(0, 8)}, purpose=${msg.purpose})`;
    case "agent:context_view_request":
      return `(agent=${msg.agentId}, request=${String(msg.requestId).slice(0, 12)})`;
    case "machine:workspace:delete":
      return `(directory=${msg.directoryName})`;
    case "machine:runtime_models:detect":
      return `(runtime=${msg.runtime}, req=${msg.requestId})`;
    case "machine:runtime_account_usage:refresh":
      return `(provider=${msg.provider}, reason=${msg.reason}, req=${msg.requestId})`;
    case "machine:runtime_account_usage:limit_reset:redeem":
      // Type only: the fields are checked after this line; the key is not logged.
      return "";
    case "machine:runtime_account_usage:limit_resets:read":
      return "";
    case "machine:runtimes:rescan":
      return "(rescan runtimes)";
    case "machine:runtime:upgrade":
    case "machine:runtime:install_plan":
    case "machine:runtime:install":
    case "machine:runtime:preflight":
      // Type only: the fields are checked after this line.
      return "";
    case "machine:runtime_auth:login:start":
    case "machine:runtime_auth:login:code":
    case "machine:runtime_auth:login:cancel":
    case "machine:runtime_auth:logout":
    case "machine:runtime_auth:providers":
    case "machine:runtime_auth:connect_provider":
      // Type only: the fields are checked after this line, and a code or a key is never written anywhere.
      return "";
    case "machine:migration:source_workspace_archive":
      return `(agent=${msg.agentId}, migration=${msg.migrationId})`;
    case "machine:migration_transport:lease":
      return `(agent=${msg.agentId}, migration_ref=${msg.migrationRef}, session=${msg.sessionId}, provider=${msg.provider}, role=${msg.role}, kind=${msg.transferKind})`;
    case "machine:migration:cancel":
      return `(agent=${msg.agentId}, migration_ref=${msg.migrationRef}, role=${msg.role}, disposition=${msg.disposition})`;
    case "reminder.upsert":
      return `(agent=${msg.agentId}, id=${msg.reminder.reminderId}, v${msg.reminder.version}, fireAt=${msg.reminder.fireAt})`;
    case "reminder.cancel":
      return `(agent=${msg.agentId}, id=${msg.reminderId}, v${msg.version})`;
    case "reminder.snapshot":
      return `(agent=${msg.agentId}, count=${msg.reminders.length})`;
    default:
      return "";
  }
}

type AgentStartMessage = Extract<ServerToMachineMessage, { type: "agent:start" }>;
type AgentDeliverMessage = Extract<ServerToMachineMessage, { type: "agent:deliver" }>;
type AgentStartAckMessage = Extract<MachineToServerMessage, { type: "agent:start:ack" }>;

/**
 * Why this daemon must not start with this environment (the message says what
 * to change), or null. The constructor throws it; the Computer's runner checks
 * first and exits EX_CONFIG, so the service marks the server degraded instead
 * of restarting it.
 */
export function daemonStartupConfigRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  return oarHostSwitchStartupRefusal(env);
}

/** RFC 071 outbox: the daemon refused this start locally; no process was created. */
class LocalStartRefusedError extends Error {
  constructor(readonly reason: AgentStartNotSpawnedReason) {
    super(reason === "terminal_failure_outcome_storage_blocked"
      ? RUNTIME_OUTCOME_STORAGE_BLOCKED_TEXT
      : AUTOMATIC_START_REFUSAL_TEXT);
    this.name = "LocalStartRefusedError";
  }
}

/**
 * Which buffered delivery may be promoted to the START WAKE MESSAGE, or -1 for none.
 *
 * A mention delivery must NEVER be chosen. The chosen delivery is SPLICED OUT of the replay list,
 * so it never passes through handleMessage — and handleMessage is where the mention occurrence
 * transitions (daemon_received / daemon_pending / daemon_drained) are emitted. A mention promoted
 * to wake message would therefore complete delivery while its occurrence stayed at
 * "recorded, never delivered": precisely the unrecoverable state this whole spine exists to remove.
 * Excluding mentions here is what keeps them on the instrumented path, not what withholds them —
 * they are still replayed, and the agent still starts, because agent:start is what triggers the
 * start, not the presence of a wake message.
 *
 * Extracted as a pure exported function on 2026-08-20 so it can be tested at all. @Hipp found
 * during review of #6700 that this clause was load-bearing and had NO test: deleting
 * `&& !delivery.mentionDelivery` would silently make mentions unrecoverable and nothing would go
 * red. It was untestable in place because reaching it needs a timing race against agent start,
 * and a flaky test here would be worse than none.
 */
export function selectWakeDeliveryIndex(deliveries: readonly AgentDeliverMessage[]): number {
  // task #26: server context is held, never a wake; it rides the start's first prompt.
  return deliveries.findIndex((delivery) => delivery.transient !== true && !delivery.mentionDelivery && !isServerContextMessage(delivery.message));
}

/** SLOCK_HOME values a DaemonCore set itself (it was not given one), so a later core does not take them as chosen. */
const slockHomesSetByDaemon = new Set<string>();

function raftHomeEnvIsExplicit(): boolean {
  if (process.env[RAFT_HOME_ENV]?.trim()) return true;
  const slockHome = process.env[SLOCK_HOME_ENV]?.trim();
  return Boolean(slockHome) && !slockHomesSetByDaemon.has(slockHome!);
}

/**
 * Whether a migration source may add `excludedIgnoredBySource` to its transfer
 * summary. Both ends must accept it: the Server (capability
 * `migration:backup-ignore-sources-v1`) and the target Computer, which parses the
 * control manifest with the same strict schema (the source lease's
 * `targetAcceptsIgnoreSources`; absent means an older target, so no).
 */
export function migrationSummaryMayReportIgnoreSources(
  serverAccepts: boolean,
  lease: Pick<AgentMigrationTransportLeaseMessage, "targetAcceptsIgnoreSources">,
): boolean {
  return serverAccepts && lease.targetAcceptsIgnoreSources === true;
}

/**
 * Whether a migration source may mark its ignored totals partial
 * (`excludedIgnoredPartial`). Both ends must accept it, as with
 * migrationSummaryMayReportIgnoreSources: the Server (capability
 * `migration:ignored-partial-v1`) and the target (the source lease's
 * `targetAcceptsIgnoredPartial`).
 */
export function migrationSummaryMayReportIgnoredPartial(
  serverAccepts: boolean,
  lease: Pick<AgentMigrationTransportLeaseMessage, "targetAcceptsIgnoredPartial">,
): boolean {
  return serverAccepts && lease.targetAcceptsIgnoredPartial === true;
}

/**
 * Whether a migration source may name the paths it could not read
 * (`skippedUnreadable`). Both ends must accept it, as with
 * migrationSummaryMayReportIgnoreSources: the Server (capability
 * `migration:skipped-unreadable-v1`) and the target (the source lease's
 * `targetAcceptsSkippedUnreadable`). The paths are skipped either way.
 */
export function migrationSummaryMayReportSkippedUnreadable(
  serverAccepts: boolean,
  lease: Pick<AgentMigrationTransportLeaseMessage, "targetAcceptsSkippedUnreadable">,
): boolean {
  return serverAccepts && lease.targetAcceptsSkippedUnreadable === true;
}

/**
 * Whether a migration source may name the ignore-file lines it did not apply
 * (`ignoreLinesNotApplied`). Both ends must accept it, as with
 * migrationSummaryMayReportSkippedUnreadable: the Server (capability
 * `migration:ignore-lines-not-applied-v1`) and the target (the source lease's
 * `targetAcceptsIgnoreLinesNotApplied`). The lines are not applied either way.
 */
export function migrationSummaryMayReportIgnoreLinesNotApplied(
  serverAccepts: boolean,
  lease: Pick<AgentMigrationTransportLeaseMessage, "targetAcceptsIgnoreLinesNotApplied">,
): boolean {
  return serverAccepts && lease.targetAcceptsIgnoreLinesNotApplied === true;
}

/**
 * Whether a migration source may name the largest paths it moved
 * (`includedLargest`). Both ends must accept it, as with
 * migrationSummaryMayReportSkippedUnreadable: the Server (capability
 * `migration:included-largest-v1`) and the target (the source lease's
 * `targetAcceptsIncludedLargest`).
 */
export function migrationSummaryMayReportIncludedLargest(
  serverAccepts: boolean,
  lease: Pick<AgentMigrationTransportLeaseMessage, "targetAcceptsIncludedLargest">,
): boolean {
  return serverAccepts && lease.targetAcceptsIncludedLargest === true;
}

/**
 * Whether a migration source measures, and reports, the Phase 0 measures
 * (`changeMeasure`, `classBytes`, `hashMeasure`; #wg-agent-migration:#32).
 * Both ends must accept them, as with migrationSummaryMayReportIncludedLargest:
 * the Server (capability `migration:phase0-measure-v1`) and the target (the
 * source lease's `targetAcceptsPhase0Measure`).
 */
export function migrationSummaryMayReportPhase0Measure(
  serverAccepts: boolean,
  lease: Pick<AgentMigrationTransportLeaseMessage, "targetAcceptsPhase0Measure">,
): boolean {
  return serverAccepts && lease.targetAcceptsPhase0Measure === true;
}

/**
 * Whether a migration source runs pass 1 of a two-pass move
 * (#wg-agent-migration:#32 §C, PLAN-twopass PR 3): its lease carries
 * `precopy` with no `endedAt` (the Server offered it: flag on, both Computers
 * capable, and pass 1 not already over), the lease has a drain deadline (the
 * Server only offers precopy to a draining source), and the Server has the
 * precopy routes (SERVER_CAPABILITY_MIGRATION_PRECOPY_V1). Anything else is a
 * single-pass move, as before.
 */
export function migrationSourceRunsPrecopy(
  serverAccepts: boolean,
  lease: Pick<AgentMigrationTransportLeaseMessage, "role" | "precopy" | "sourceDrainUntil">,
): boolean {
  return serverAccepts
    && lease.role === "source"
    && lease.precopy !== undefined
    && lease.precopy.endedAt === undefined
    && Number.isFinite(Date.parse(lease.precopy.deadlineAt))
    && lease.sourceDrainUntil !== undefined
    && Number.isFinite(Date.parse(lease.sourceDrainUntil));
}

/**
 * Whether a migration target stages pass 1 of a two-pass move
 * (#wg-agent-migration:#32 §C4, PLAN-twopass PR 4): its lease carries
 * `precopy` with no `endedAt` and a readable deadline, and the Server has the
 * precopy routes. The Server sends `precopy` to a target only when it
 * advertises AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY (since PR 5, with pass
 * 2's merge into the staging).
 */
export function migrationTargetStagesPrecopy(
  serverAccepts: boolean,
  lease: Pick<AgentMigrationTransportLeaseMessage, "role" | "precopy">,
): boolean {
  return serverAccepts
    && lease.role === "target"
    && lease.precopy !== undefined
    && lease.precopy.endedAt === undefined
    && Number.isFinite(Date.parse(lease.precopy.deadlineAt));
}

/**
 * The summary's `precopy` (§C9) of a move whose source ran pass 1, when both
 * ends accept it: the lease's `precopy` (its target advertises
 * target-precopy, whose strict summary schema has the field) and the Server
 * (SERVER_CAPABILITY_MIGRATION_PRECOPY_V1). `used: true` when this bundle is
 * a delta of the staged pass 1 (`delta`: its planner's counts once the walk
 * is over), with what pass 2 came to (PLAN-twopass PR 6: kept from pass 1,
 * sent again, deleted); `used: false` and why when pass 1 was given up, or
 * staged but pass 2 could not build on it (its manifest unreadable: `error`,
 * the bundle is whole).
 */
export function migrationSummaryPrecopy(
  serverAccepts: boolean,
  lease: Pick<AgentMigrationTransportLeaseMessage, "precopy">,
  precopy: Pick<AgentMigrationPrecopyResult, "abandonedReason" | "staged"> | null,
  delta: Pick<AgentMigrationPrecopyDeltaCounts, "sentByReason" | "keptCount" | "keptBytes" | "deletedCount" | "finalFileBytes"> | null = null,
): AgentMigrationTransferSummary["precopy"] | undefined {
  if (!serverAccepts || lease.precopy === undefined || !precopy) return undefined;
  if (precopy.abandonedReason) return { used: false, abandonedReason: precopy.abandonedReason };
  if (!precopy.staged) return undefined;
  if (!delta) return { used: false, abandonedReason: "error" };
  return {
    used: true,
    keptFileCount: delta.keptCount,
    keptBytes: delta.keptBytes,
    resentFileCount: Object.values(delta.sentByReason).reduce((sum, count) => sum + count, 0),
    // The final manifest's file bytes are the kept ones plus the ones sent again.
    resentBytes: Math.max(0, delta.finalFileBytes - delta.keptBytes),
    deletedCount: delta.deletedCount,
  };
}

/**
 * The lease the drain reads after pass 1: the drain deadline pass 1 left (the
 * Server's answer to /precopy/end or a CLOSED begin; with the end not
 * recorded, min(the lease's, now + the ordinary drain window)) replaces the
 * lease's, which ran to the pass-1 budget's end; null there means stop at
 * once (no `sourceDrainUntil`). Undefined: the lease as it is.
 */
export function migrationLeaseAfterPrecopy(
  lease: AgentMigrationTransportLeaseMessage,
  precopy: Pick<AgentMigrationPrecopyResult, "sourceDrainUntil"> | null,
): AgentMigrationTransportLeaseMessage {
  if (!precopy || precopy.sourceDrainUntil === undefined) return lease;
  const { sourceDrainUntil: _previous, ...rest } = lease;
  return precopy.sourceDrainUntil === null ? rest : { ...rest, sourceDrainUntil: precopy.sourceDrainUntil };
}

/**
 * A feedback request's `sessionLookup`, read as untrusted JSON: null unless
 * it names a runtime and a model; a session id that is not a string, and any
 * env var the runtime's session directory does not depend on, is dropped.
 * Exported for tests.
 */
export function feedbackTranscriptSessionLookupFromFrame(value: unknown): FeedbackTranscriptSessionLookup | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const frame = value as Record<string, unknown>;
  if (typeof frame.runtime !== "string" || !frame.runtime || typeof frame.model !== "string") return null;
  // Only the keys the runtime's session directory depends on, whatever was sent.
  const sessionHomeEnv = frame.sessionHomeEnv && typeof frame.sessionHomeEnv === "object" && !Array.isArray(frame.sessionHomeEnv)
    ? runtimeSessionHomeEnvVars(frame.runtime, frame.sessionHomeEnv as Record<string, unknown>)
    : null;
  return {
    runtime: frame.runtime,
    model: frame.model,
    sessionHomeEnv,
    sessionId: typeof frame.sessionId === "string" && frame.sessionId ? frame.sessionId : null,
  };
}

export class DaemonCore {
  private readonly options: DaemonCoreOptions;
  private readonly daemonVersion: string;
  private readonly daemonInstanceId = randomUUID();
  // When this runner is launched by a managed Computer service, the service
  // passes the Computer bundle version explicitly. Reported in `ready` so the
  // server can surface it distinctly from the underlying daemonVersion.
  private readonly computerVersion: string | null;
  private readonly computerBuildSha: string | null;
  private readonly slockCliPath: string;
  private readonly slockHome: string;
  private readonly raftHomeExplicit: boolean;
  /**
   * Archive requests are retried by the server (and a cross-disk copy can
   * outlive the server's 15s wait), so a retry for the same agent joins the
   * in-flight run instead of starting a second copy beside it.
   */
  private readonly migrationSourceArchiveRuns = new Map<string, {
    migrationId: string;
    run: Promise<AgentMigrationWorkspaceArchiveOutcome>;
  }>();
  private readonly agentsDataDir: string;
  // One-shot guard: rewrite stale per-agent opencli wrappers to the current
  // self-healing form on the first connect of this daemon process (a SEA
  // computer switch / daemon upgrade restarts the daemon → triggers this).
  private opencliWrappersRegenerated = false;
  private legacyBridgeArtifactsMigrated = false;
  private staleAgentTokensRemoved = false;
  private readonly runtimeDetector: () => RuntimeDetection;
  private readonly runtimeModelDetector: ((runtime: string) => Promise<RuntimeModelSourceOutcome>) | null;
  private readonly agentManager: AgentProcessManager;
  /**
   * Agent lifecycle (start, stop, deliver, probe, running/session queries):
   * the process manager alone, or it and the OAR host behind the RFC 060
   * router. Workspace, skills, diagnostics and profile surfaces stay on the
   * process manager.
   */
  private readonly agentHosts: AgentLifecycleHost;
  /** Worker v1: the agents' Workers and their delegations, beside the OAR host their parents run on; null without it. */
  readonly workerHost: WorkerHost | null = null;
  /** #proj-raft-computer:#180: voice calls answered by the agent's voice Worker (with the OAR host's Workers only). */
  private voiceWorkers: VoiceWorkers | null = null;
  private uninstallRunnerCredentialRenewer: (() => void) | null = null;
  private uninstallDormantLaunches: (() => void) | null = null;
  /** Reconciler step 13: a Computer runner's half of a drained web upgrade. */
  private readonly upgradeDrain: ComputerUpgradeDrainChannel | null;
  /** #140: the pushed upgrade this runner waits to prefetch (null without onComputerUpgradePrefetch). */
  private readonly upgradePrefetch: ComputerUpgradePrefetchWaiter | null;
  /** RFC 060: this daemon runs OAR launches and advertises `runtime-host:oar`. */
  private readonly oarHostEnabled: boolean;
  /** #116: the OAR host's agents waiting for the SEA's Cursor SDK install (set once the host exists). */
  private cursorSdkWaitingAgents: CursorSdkWaitingAgents | null = null;
  /** S-8: the Codex access of the config an agent took on the OAR host but has not restarted into (`raft proc` starts stay within it). */
  private oarTakenCodexAccess: ((agentId: string) => CodexAccessSide | null) | null = null;
  private readonly connection: DaemonConnection;
  private readonly runtimeOutcomeOutbox: RuntimeOutcomeOutbox;
  /** RFC 071 outbox: whether the current connection's server acknowledges outbox frames. */
  private serverAcksRuntimeOutcomes = false;
  /** RFC 071 outbox: `breakerGeneration` per accepted launch, echoed as `generation` (bounded per agent). */
  private readonly launchGenerations = new Map<string, Map<string, number>>();
  private readonly appScheduleClock: Clock;
  private readonly lifecycleOriginClock: Clock;
  private lifecycleOriginConnectionGeneration = 0;
  /** Runtimes from the last `ready`; the catalog push covers exactly these. */
  private lastReadyRuntimes: readonly string[] = [];
  /** Runtime ids + versions from the last `ready`; a change lifts the reconnect throttle. */
  private lastReadyRuntimeSignature = "";
  /** task #1268: capabilities from this connection's `machine:context` (authoritative); null until it arrives. */
  private serverContextCapabilities: Set<string> | null = null;
  /** #proj-runtime:#144 PR 2: monotonic epoch + abort controller + active agents for fail-closed disconnect/reconnect revalidation. */
  private inboxReconnectEpoch = 0;
  private inboxReconnectAbortController: AbortController | null = null;
  private readonly reconnectRevalidatingAgents = new Set<string>();
  /** task #1268: the in-flight detection round, bound to the connection generation that started it. */
  private detectionRound: DetectionRoundRecord | null = null;
  private detectionRoundSeq = 0;
  /**
   * task #1268: every ready publication (synchronous inventory, pending, final
   * round result) claims a ticket BEFORE its first await; `sendReadyFrame`
   * re-checks the ticket right before `connection.send`, so a frame prepared
   * earlier can never be sent after a newer inventory (a pending held by
   * lifecycle acks while a synchronous rescan completes would otherwise leave
   * the server pending forever).
   */
  private readyPublicationSeq = 0;
  /** task #1268: a rescan asked for while a round was running; one more round follows, never a parallel one. */
  private detectionRescanRequested = false;
  /**
   * Runtimes whose next catalog detection follows a sign-in change made from
   * the web (Pi's): its result replaces the server's list even when empty.
   */
  private readonly authoritativeCatalogRuntimes = new Set<string>();
  /** Runtime CLI versions from the last ready frame, by runtime id (for start traces). */
  private lastReadyRuntimeVersions: Record<string, string> = {};
  /** Serializes the runtime CLI version record writes (one detection at a time). */
  private runtimeCliVersionWrite: Promise<void> = Promise.resolve();
  private catalogPublishInFlight = false;
  private catalogPublishQueued: { force: boolean; runtimes: string[] | null } | null = null;
  private lastCatalogPublish: { atMs: number; runtimeSignature: string } | null = null;
  private lastCatalogRoundStartMs: number | null = null;
  /** Latest configured runtime seen for each agent on this Computer (for failure-triggered catalog refreshes). */
  private readonly knownAgentRuntimes = new Map<string, string>();
  /** Per-runtime throttle for `model_unsupported`-triggered catalog refreshes. */
  private readonly lastModelUnsupportedRefreshAtMs = new Map<string, number>();
  private closedCatalogRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private voiceSessionSweepTimer: ReturnType<typeof setInterval> | null = null;
  private voiceSessionStartSweepTimer: ReturnType<typeof setTimeout> | null = null;
  private lifecycleOriginRetryTimer: unknown = null;
  private readonly localScheduleRuntime: ReturnType<typeof createBuiltInLocalScheduleRuntime>;
  private readonly appInboxes = new Map<string, AgentAppInboxStore>();
  private migrationTransferLease: AgentMigrationTransportLeaseMessage | null = null;
  private readonly migrationTransferRuns = new Map<string, MigrationTransferRunState>();
  /**
   * #wg-agent-migration:#44 (mig_gjRanQwjpZpz4-64-BEJXA): agents being moved
   * off this Computer, from the move's stop (`stopMovingAgent`) on, by the
   * source runs that stopped them. While an agent is here:
   * - a `released` delivery hold frame (either host's) is kept, not sent. The
   *   stop ended the hold, the Server sent the held messages again, the
   *   stopping agent refused one (`no_process`), the Server started it here
   *   again, and the quiesce failed (MIGRATION_SOURCE_QUIESCE_FAILED);
   * - a delivery to it is neither taken nor refused (the Server sends it
   *   again where the agent runs next), so no host starts it for it.
   * A run that fails (or a stop that fails) ends this at once. A run that
   * uploaded does not know the cutover: the entry stays (no run left,
   * `cutoverWait`) until the agent is started here, the move is cancelled, or
   * MIGRATION_SOURCE_CUTOVER_WAIT_MS passed. Every end sends the kept release:
   * the agent may stay here, and a hold nothing here states any more must not
   * keep holding it; after the cutover the Server drops a release from the
   * Computer the agent left.
   */
  private readonly migrationSourceMoving = new Map<string, {
    runs: Set<string>;
    release: Extract<MachineToServerMessage, { type: "agent:delivery:hold" }> | null;
    cutoverWait: ReturnType<typeof setTimeout> | null;
    /** The run that uploaded (`migrationSourceRunKey`), while the cutover is awaited: only its cancel lets the agent go. */
    uploadedRun: string | null;
  }>();
  /**
   * #wg-agent-migration:#44 (Tenny): a kept release sent when its agent was let
   * go, until the next `ready`. `sentOn`: the hold connection it went out on
   * (`migrationSourceHoldConnection`), null when it could not be sent (no
   * connection, or one not reading holds yet). After the next `ready` one not
   * sent on that connection is sent again, once, as the hosts do with their own
   * releases (`unsentReleases`): a release sent while disconnected, or into a
   * socket that was already dead, still reaches the Server. A later hold frame
   * of the agent supersedes it; a new move keeps it again.
   */
  private readonly migrationSourceUnsentReleases = new Map<string, {
    release: Extract<MachineToServerMessage, { type: "agent:delivery:hold" }>;
    sentOn: number | null;
  }>();
  /** Counts the connections that read delivery holds (each `machine:context` that turns them on). */
  private migrationSourceHoldConnection = 0;
  private tracer: Tracer;
  private readonly injectedTracer: boolean;
  private machineLock: DaemonMachineLockHandle | null = null;
  private observedServerId: string | null = null;
  private observedMachineId: string | null = null;
  private authenticatedMachineContext: { serverId: string; machineId: string } | null = null;
  private scopedAppStorageFactory: ScopedAppStorageFactory | null = null;
  private scopedAppStorageObserver: ScopedAppStorageObserver | null = null;
  private machineContextConflict = false;
  private localTraceSink: LocalRotatingTraceSink | null = null;
  private traceBundleUploader: DaemonTraceBundleUploader | null = null;
  /** Flushes telemetry shortly after an agent start fails (see `routeAgentManagerFrame`). */
  private readonly startFailureFlush = new StartFailureFlushScheduler({
    flush: () => this.traceBundleUploader?.flushNow("agent_start_failure") ?? Promise.resolve(),
  });
  /**
   * The trace upload URL the attached server named in `machine:context`, when
   * it passed the allowlist (traceUploadUrl.ts); null otherwise. One daemon
   * serves one server, so this is per server by construction.
   */
  private serverTraceUploadUrl: string | null = null;
  /** The server's `machine:context` said `privacyMode: true` (RAFT_PRIVACY_MODE on the server). */
  private serverPrivacyMode = false;
  /** Last rejection warned about, so a reconnect loop logs it once. */
  private warnedServerTraceUploadUrlRejection: ServerTraceUploadUrlRejection | null = null;
  private diskJanitor: { stop(): void } | null = null;
  /** Reconciler step 15: releases an invalid credential that changed on disk (credentialDiskWatch.ts). */
  private credentialDiskWatch: CredentialDiskWatch | null = null;
  /** #proj-raft-computer:#68: persisted login facts, opened with the machine lock (runtimeReadinessStore.ts). */
  private runtimeReadiness: RuntimeReadinessStore | null = null;
  /** The server reads `machine:runtime_readiness` (SERVER_CAPABILITY_RUNTIME_READINESS_V1). */
  private serverReadsRuntimeReadiness = false;
  private processMemoryReporter: { stop(): void } | null = null;
  /**
   * `system.proc` notices (memory limit, a person's stop) found before the
   * agents' Inboxes exist (adoption at startup, before the machine context):
   * sent once it is bound.
   */
  private procNoticesWaiting: ProcNotice[] = [];

  private noticeProcJob(input: ProcNotice): void {
    if (!this.scopedAppStorageFactory) {
      if (this.procNoticesWaiting.length < 64) this.procNoticesWaiting.push(input);
      return;
    }
    const sent = input.kind === "memory_limit"
      ? this.localScheduleRuntime.notifyProcMemoryLimit({ agentId: input.agentId, name: input.name, memoryMaxBytes: input.memoryMaxBytes })
      : input.kind === "owner_stop"
        ? this.localScheduleRuntime.notifyProcOwnerStop({ agentId: input.agentId, name: input.name, stoppedBy: input.stoppedBy })
        : input.kind === "restart_gave_up"
          ? this.localScheduleRuntime.notifyProcRestartGaveUp(input)
          : this.localScheduleRuntime.notifyProcRestartWaiting(input);
    void sent
      .catch(() => false)
      .then((notified) => {
        this.recordDaemonEvent(`daemon.proc.${input.kind}_notice`, { agentId: input.agentId, notified }, notified ? "ok" : "error");
      });
  }

  private procJobsSnapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private procJobsSnapshotDueAtMs = 0;

  /**
   * Send `machine:proc_jobs:snapshot` in `delayMs`, unless one is already due
   * sooner (a burst of job changes sends one); each send schedules the next
   * in PROC_JOBS_SNAPSHOT_INTERVAL_MS.
   */
  private scheduleProcJobsSnapshot(delayMs: number): void {
    if (!this.machineStatusReportsEnabled) return;
    const dueAtMs = Date.now() + delayMs;
    if (this.procJobsSnapshotTimer !== null) {
      if (this.procJobsSnapshotDueAtMs <= dueAtMs) return;
      clearTimeout(this.procJobsSnapshotTimer);
    }
    this.procJobsSnapshotDueAtMs = dueAtMs;
    this.procJobsSnapshotTimer = setTimeout(() => {
      this.procJobsSnapshotTimer = null;
      void this.sendProcJobsSnapshot().finally(() => this.scheduleProcJobsSnapshot(PROC_JOBS_SNAPSHOT_INTERVAL_MS));
    }, delayMs);
    this.procJobsSnapshotTimer.unref?.();
  }

  /** Every job of every agent, without commands, directories, environments or log paths (procJobToSnapshot). */
  private async sendProcJobsSnapshot(): Promise<void> {
    const manager = this.procJobManager;
    if (!manager || !this.connection.connected) return;
    await manager.ready;
    if (this.procJobManager !== manager || !this.connection.connected) return;
    const jobs = manager.snapshotJobs();
    this.connection.send({
      type: "machine:proc_jobs:snapshot",
      snapshot: { protocolVersion: PROC_JOBS_SNAPSHOT_PROTOCOL_VERSION, reportedAt: new Date().toISOString(), jobs },
    });
    this.recordDaemonEvent("daemon.proc.snapshot_sent", { job_count: jobs.length, running_count: jobs.filter((job) => job.state === "running").length });
  }

  private workersSnapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private workersSnapshotDueAtMs = 0;

  /**
   * Worker v1 (docs/contracts/worker-snapshot.md): send
   * `machine:workers:snapshot` in `delayMs`, unless one is already due
   * sooner (changes in a burst send one, within WORKERS_SNAPSHOT_CHANGE_DELAY_MS
   * of the first); each send schedules the next: every 15 s while any Worker
   * lives (the panel's heartbeat), else every 5 minutes.
   */
  private scheduleWorkersSnapshot(delayMs: number): void {
    if (!this.machineStatusReportsEnabled || !this.workerHost) return;
    const dueAtMs = Date.now() + delayMs;
    if (this.workersSnapshotTimer !== null) {
      if (this.workersSnapshotDueAtMs <= dueAtMs) return;
      clearTimeout(this.workersSnapshotTimer);
    }
    this.workersSnapshotDueAtMs = dueAtMs;
    this.workersSnapshotTimer = setTimeout(() => {
      this.workersSnapshotTimer = null;
      this.sendWorkersSnapshot();
      this.scheduleWorkersSnapshot(this.workerHost?.hasLiveWorkers() ? WORKERS_SNAPSHOT_LIVE_INTERVAL_MS : WORKERS_SNAPSHOT_IDLE_INTERVAL_MS);
    }, delayMs);
    this.workersSnapshotTimer.unref?.();
  }

  /** Every live Worker of every agent (WorkerHost.snapshotRows): in privacy mode without rules, progress lines or task titles. */
  private sendWorkersSnapshot(): void {
    const host = this.workerHost;
    if (!host || !this.connection.connected) return;
    // The observability fields only to a server that accepts them: an older one's strict parse drops the whole snapshot.
    const observability = this.serverReadsWorkerEvents;
    const workers = host.snapshotRows(this.privacyModeOn(), observability, this.workerServerCapabilities);
    const waiting = observability ? host.snapshotWaiting() : null;
    // What the daemon saw (the Computer's cores and load) only to a server that reads it (SERVER_CAPABILITY_WORKER_OBSERVED_V1).
    const computer = observability && serverReadsWorkerObserved(this.workerServerCapabilities) ? host.snapshotComputer() : null;
    this.connection.send({
      type: "machine:workers:snapshot",
      snapshot: { protocolVersion: WORKERS_SNAPSHOT_PROTOCOL_VERSION, reportedAt: new Date().toISOString(), workers, ...(waiting ? { waiting } : {}), ...(computer ? { computer } : {}) },
    });
    this.recordDaemonEvent("daemon.worker.snapshot_sent", { worker_count: workers.length, ...(waiting ? { waiting_count: waiting.length } : {}) });
  }

  /** A person's Stop of one Worker from its Workers panel (`agent:worker:stop`); never rejects. */
  private async stopWorkerForPerson(msg: { requestId: string; agentId: string; worker: string; stoppedBy: string | null }): Promise<void> {
    let outcome: "stopped" | "not_found" = "not_found";
    try {
      const stoppedBy = typeof msg.stoppedBy === "string" && WORKER_STOPPED_BY_PATTERN.test(msg.stoppedBy) ? msg.stoppedBy : null;
      outcome = this.workerHost ? await this.workerHost.stopByPerson(msg.agentId, msg.worker, stoppedBy) : "not_found";
    } catch (error) {
      logger.warn(`[Agent ${msg.agentId}] Stopping a Worker for a person failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.connection.send({ type: "agent:worker:stop:result", requestId: msg.requestId, agentId: msg.agentId, worker: msg.worker, outcome });
    this.recordDaemonEvent("daemon.worker.person_stop_answered", { agentId: msg.agentId, outcome });
    // A fresh snapshot after every answer, not_found too: it resyncs the server's copy (a Worker it still
    // listed had ended), so the panel reads the Worker's end at once, not at the next heartbeat.
    this.scheduleWorkersSnapshot(0);
  }

  /** A person's Stop of one job from the Computer page (`machine:proc_job:stop`); never rejects. */
  private async stopProcJobForOwner(msg: { requestId: string; agentId: string; name: string; stoppedBy: string | null }): Promise<void> {
    const manager = this.procJobManager;
    let outcome: ProcJobStopOutcome = "failed";
    try {
      outcome = manager ? await manager.stopByOwner(msg.agentId, msg.name, msg.stoppedBy) : "failed";
    } catch (error) {
      logger.warn(`[Agent ${msg.agentId}] Stopping a raft proc job for its owner failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.connection.send({ type: "machine:proc_job:stop:result", requestId: msg.requestId, agentId: msg.agentId, name: msg.name, outcome });
    this.recordDaemonEvent("daemon.proc.owner_stop", { agentId: msg.agentId, outcome }, outcome === "failed" ? "error" : "ok");
    // The Computer page reads the job's end at once, not at the next change.
    if (outcome === "stopped" || outcome === "already_exited") this.scheduleProcJobsSnapshot(0);
  }

  /** `raft proc` jobs of this runner's agents (procJobs.ts); null on Windows (v1) or before the lock. */
  private procJobManager: ProcJobManager | null = null;
  /** #166: removes the launch-layer listener that runs a manager's waiting restarts. */
  private stopProcLaunchListener: (() => void) | null = null;

  /**
   * `raft proc` at stop: the manager's sweep ends and it writes the ledger no
   * more (the jobs keep running); the next start opens a new one, which adopts
   * them.
   */
  private async closeProcJobs(): Promise<void> {
    const manager = this.procJobManager;
    if (!manager) return;
    this.procJobManager = null;
    this.stopProcLaunchListener?.();
    this.stopProcLaunchListener = null;
    setAgentProcJobManager(null);
    await manager.close();
  }

  /**
   * Task #113: an agent that now runs Codex in Auto or this Computer's Codex
   * config may not keep `raft proc` jobs it started with full access (they
   * run unsandboxed, as the daemon's user): they are stopped, logged.
   */
  private stopProcJobsOutsideCodexAccess(agentId: string, config: AgentConfig | null | undefined): void {
    if (!config) return;
    let access: string | undefined;
    try {
      access = runtimeConfigCodexAccess(hydrateRuntimeConfig(config));
    } catch {
      return;
    }
    if (!access) return;
    void this.stopProcJobsForAgent(agentId, "codex_access");
  }

  /** Stop every running `raft proc` job of the agent; never rejects. */
  private async stopProcJobsForAgent(agentId: string, reason: ProcStopReason): Promise<void> {
    const manager = this.procJobManager;
    if (!manager) return;
    await manager.stopAllForAgent(agentId, reason).then(
      (stopped) => {
        if (stopped > 0) logger.info(`[Agent ${agentId}] Stopped ${stopped} raft proc job(s) (${reason})`);
      },
      (error: unknown) => {
        logger.warn(`[Agent ${agentId}] Stopping raft proc jobs (${reason}) failed: ${error instanceof Error ? error.message : String(error)}`);
      },
    );
  }
  private startedAtMs: number | null = null;
  private raftDiskFootprint: { atMs: number; value: Promise<RaftDiskFootprint> } | null = null;
  private diskStatusTimer: ReturnType<typeof setTimeout> | null = null;
  private machineStatusReportsEnabled = true;
  private memoryStatusTimer: ReturnType<typeof setTimeout> | null = null;
  /** Reconciler step 15: one pending re-detection after a local restart found a runtime missing. */
  private runtimeRedetectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly runtimeAbsentRedetectDelayMs: number;
  /** The quiet runtime version check (RUNTIME_VERSION_RECHECK_INTERVAL_MS): its timer, and its detection child while one runs. */
  private runtimeVersionRecheckTimer: ReturnType<typeof setTimeout> | null = null;
  private runtimeVersionRecheckHandle: RuntimeDetectionRoundHandle | null = null;
  private readonly runtimeVersionRecheckIntervalMs: number;
  /** The detection a quiet check last rescanned for: the same one again does not rescan again. */
  private runtimeVersionRecheckTriggerSignature: string | null = null;
  private readonly coreStartingAgentIds = new Set<string>();
  /** Reconciler step 11: the order of the configs the server sends each agent (shared with both hosts). */
  private readonly configRevisions: AgentConfigRevisions;
  /** The per-agent session state both agent hosts share (agentSessionState.ts). */
  private readonly sessionState: AgentSessionState;
  private readonly runtimeProcessLedgerService: RuntimeProcessLedgerService;
  /** #proj-raft-computer:#46: the provider-limit ledger every agent host shares (providerLimitLedgerService.ts). */
  private readonly providerLimitLedgerService: ProviderLimitLedgerService;
  /** RFC 071 / task #1103: the server starts every agent host shares (serverStartLedgerService.ts). */
  private readonly serverStartLedgerService: ServerStartLedgerService;
  /** The agent workspaces every agent host shares: scan, delete, reset, files and skills (agentWorkspaceService.ts). */
  private readonly agentWorkspaceService: AgentWorkspaceService;
  /** The reads of an agent's session every agent host shares: transcript, feedback transcript, View Context (agentTranscriptService.ts). */
  private readonly agentTranscriptService: AgentTranscriptService;
  /** The reports about the agents every agent host shares: idle sessions, runtime profiles, limits re-send, live CLI versions (agentReportsService.ts). */
  private readonly agentReportsService: AgentReportsService;
  /** Where feedback attachments are signed and uploaded, for every host (feedbackUploadService.ts). */
  private readonly feedbackUploadService: FeedbackUploadService;
  /** View Context v0 for every host (agentContextView/agentContextViewService.ts); the legacy host binds what it knows of the agents. */
  private readonly agentContextViewService: AgentContextViewService;
  private readonly coreStartPendingDeliveries = new Map<string, AgentDeliverMessage[]>();
  /** #proj-runtime:#144 PR 2: start-in-flight replay deliveries & wakeBehindHandBack kept visible to purge and reconnect revalidation while `await startPromise` runs. */
  private readonly coreInFlightStartReplayDeliveries = new Map<string, AgentDeliverMessage[]>();
  private readonly coreInFlightWakeBehindHandBack = new Map<string, AgentMessage>();
  private readonly recentlyAckedDeliveryIds = new RecentDeliveryIds();
  private readonly acceptedStartDispatches = new Map<string, AgentStartAckMessage>();
  private readonly acceptingStartDispatches = new Map<string, Promise<AgentStartAckMessage>>();
  private readonly handledComputerControlOperationIds = new Set<string>();
  /** Serializes step-log flushes so one step is never sent twice. */
  private computerUpgradeStepFlush: Promise<void> = Promise.resolve();
  private computerUpgradeOutcomeWatch: Promise<void> | null = null;
  private lastReadyCarriedUpgradeReceipt = false;
  /** JSON of the installer repair hint this connection last told the server (`ready` or its own message). */
  private reportedInstallerRepairHint = "null";
  /** The late looks at the device session retire outcome (flushComputerDeviceSessionRetire), scheduled once per process. */
  private deviceSessionRetireFlushTimers = new Set<NodeJS.Timeout>();
  private deviceSessionRetireLateFlushesScheduled = false;
  /** This process already sent `ready.migratedFrom` (getComputerMigratedFrom). */
  private migratedFromSent = false;
  /** One change report at a time, so a stale read can never be sent after a newer one. */
  private installerRepairHintReport: Promise<void> = Promise.resolve();
  private readonly runtimeAccountUsageCollector: RuntimeAccountUsageCollector;
  private readonly runtimeLimitResetRedeemer: RuntimeLimitResetRedeemer;
  private readonly runtimeLimitResetsReader: RuntimeLimitResetsReader;
  private readonly platform: NodeJS.Platform;
  private readonly runtimeAuth: RuntimeAuthHost;
  /** Upgrade on the web: the runtime's own updater through OAR, one per runtime at a time (runtimeUpgrade.ts). */
  private readonly runtimeUpgrade: RuntimeUpgradeHost;
  /** Install on the web: the runtime's own installer through OAR, one per runtime at a time (runtimeInstall.ts). */
  private readonly runtimeInstall: RuntimeInstallHost;
  /** #proj-raft-computer:#135: whether an agent moved here could answer, read only (runtimePreflight.ts). */
  private readonly runtimePreflight: RuntimePreflightHost;
  /**
   * task #17: the runtimes whose auth status the server reads
   * (SERVER_CAPABILITY_RUNTIME_AUTH_V1: Claude Code and Codex; _V2: all), or
   * null when it reads none.
   */
  private serverRuntimeAuthRuntimes: readonly RuntimeAuthRuntime[] | null = null;
  /** The server answers `server:features:request` (SERVER_CAPABILITY_SERVER_FEATURES_V1). */
  private serverFeaturesCapable = false;
  /** #431: scope attestations over this connection's socket, HTTP otherwise (scopeAttestationSocket.ts). */
  private scopeAttestationSocket!: ScopeAttestationSocket;
  /** Worker observability: the server reads `agent:worker:events` and the snapshot's new fields (SERVER_CAPABILITY_WORKER_EVENTS_V1). */
  private serverReadsWorkerEvents = false;
  /**
   * #22: the connected server's capabilities, for the Worker holdings gate and the snapshot's rows
   * (SERVER_CAPABILITY_WORKER_HOLDINGS_V1); null until its `machine:context` (or one for another server):
   * the gate then refuses, and the snapshot takes back nothing.
   */
  private workerServerCapabilities: readonly string[] | null = null;
  /**
   * #136: this connection's server reads delivery holds
   * (SERVER_CAPABILITY_DELIVERY_HOLD_V1): deliveries go to the hosts with
   * `ackOnTake`, the OAR host states its holds and hands held deliveries back.
   */
  private serverReadsDeliveryHolds = false;
  /** Asks the server for its current flag-derived agent config fields (serverFeaturesRefresh.ts). */
  private readonly serverFeaturesRefresh: ServerFeaturesRefresh;
  /** "On this computer" checks for this runner's server (computerChecks/README.md). */
  private readonly computerChecks: ComputerChecksService;
  /** The last ready inventory's runtime ids, for a status report once the server says it reads one. */
  private runtimeAuthInventory: string[] | null = null;
  /** Reconciler step 15: the server reads `machine:runtime_credentials:changed` (SERVER_CAPABILITY_RUNTIME_CREDENTIALS_CHANGED_V1). */
  private serverReadsRuntimeCredentialsChanged = false;
  /** Upgrade on the web: the server reads `upgradable` in a status report (SERVER_CAPABILITY_RUNTIME_UPGRADE_V1). */
  private serverReadsRuntimeUpgradable = false;
  /** Upgrade on the web: the server reads `kind: "broken"` on `machine:runtime:upgrade:result` (SERVER_CAPABILITY_RUNTIME_UPGRADE_BROKEN_V1). */
  private serverReadsRuntimeUpgradeBroken = false;
  /** Upgrade on the web: the server reads `reason` on `kind: "failed"` (SERVER_CAPABILITY_RUNTIME_UPGRADE_FAILED_REASON_V1). */
  private serverReadsRuntimeUpgradeFailedReason = false;
  /** Install on the web: the server reads `installable` in a status report (SERVER_CAPABILITY_RUNTIME_INSTALL_V1). */
  private serverReadsRuntimeInstallable = false;
  /** Upgrade on the web: the server reads `updates` in a status report (SERVER_CAPABILITY_RUNTIME_UPDATE_CHECK_V1). */
  private serverReadsRuntimeUpdates = false;
  /** Remembered last account on `logged_out`: the server reads `lastAccount` in a status report (SERVER_CAPABILITY_RUNTIME_AUTH_LAST_ACCOUNT_V1). */
  private serverReadsRuntimeLastAccount = false;
  /** Overlapping model / usage probes for the same key join one run instead of each spawning a CLI (probeGate.ts). Uncapped across keys so no probe waits past the server's request budget. */
  private readonly probeGate = new ProbeGate();
  private readonly runtimeModelCache = new RuntimeModelSourceCache(currentTimeMs);
  private static readonly START_DISPATCH_RECEIPT_CACHE_SIZE = 1_024;

  constructor(options: DaemonCoreOptions) {
    // Before anything starts: e.g. a switch that looks like a rollback and is
    // not one (RAFT_DAEMON_OAR_HOST_DISABLED) stops startup with the reason.
    const startupRefusal = daemonStartupConfigRefusal();
    if (startupRefusal) throw new Error(startupRefusal);
    this.runtimeAbsentRedetectDelayMs = options.runtimeAbsentRedetectDelayMs ?? RUNTIME_ABSENT_REDETECT_DELAY_MS;
    this.runtimeVersionRecheckIntervalMs = options.runtimeVersionRecheckIntervalMs ?? RUNTIME_VERSION_RECHECK_INTERVAL_MS;
    this.options = options;
    this.daemonVersion = options.daemonVersion ?? readDaemonVersion();
    this.computerVersion = options.computerVersion?.trim() || null;
    this.computerBuildSha = options.computerBuildSha?.trim() || null;
    // Resolve eagerly but NON-FATALLY: the slock CLI path is only needed when
    // an agent actually spawns (cliTransport injects it + throws a clear error
    // if empty). A daemon must still be able to construct + connect + report
    // ready when the CLI dist isn't a resolvable sidecar file — e.g. a SEA
    // single-binary where the CLI is bundled into the executable, not on disk.
    // Crashing the whole runner at construction (pre-connect) was wrong.
    this.slockCliPath = options.slockCliPath ?? resolveRaftCliPathOrEmpty();
    // The runtime CLI record is machine state: write it only to a Raft home
    // someone chose (option or RAFT_HOME/SLOCK_HOME, as the Computer service
    // sets), never to a fallback a test or ad-hoc run landed on.
    this.raftHomeExplicit = Boolean(options.slockHome) || raftHomeEnvIsExplicit();
    this.slockHome = options.slockHome ? path.resolve(options.slockHome) : resolveRaftHome();
    if (!options.slockHome) {
      process.env[SLOCK_HOME_ENV] = this.slockHome;
      if (!this.raftHomeExplicit) slockHomesSetByDaemon.add(this.slockHome);
    }
    // #raft-feature-flag:#82 / OAR #1332: let OAR spill private temp files under
    // `<RAFT_HOME>/tmp/oar` if `os.tmpdir()` and `/tmp` hit EDQUOT/ENOSPC.
    configureOarFallbackTempDirEnv(this.slockHome);
    this.injectedTracer = Boolean(options.tracer);
    this.tracer = this.withDaemonTraceScope(options.tracer ?? noopTracer);
    this.runtimeDetector = options.runtimeDetector ?? (() => detectRuntimes(this.tracer));
    this.runtimeModelDetector = options.runtimeModelDetector ?? null;
    this.runtimeAccountUsageCollector = options.runtimeAccountUsageCollector
      ?? createRuntimeAccountUsageCollector({
        localAccountSlot: this.slockHome,
        collectorVersion: this.daemonVersion,
        now: currentTimeMs,
        // Without the Kimi Code CLI, Kimi Code's usage is read on the SDK its agents run on (#triage:#253).
        oar: {
          kimiSdkUsage: () => {
            const home = resolveKimiHome(ambientProcessEnv());
            return readKimiSdkUsage({
              status: () => readKimiCodeSignInStatus(home),
              getManagedUsage: async () => (await loadKimiSdkAuth(home)).getManagedUsage(),
            });
          },
        },
      });
    // OAR runs Claude Code's /limit-reset (one session at a time per process,
    // idempotency keys in memory) and reads usage itself right before a
    // command that could spend Claude's older 5-hour reset. When it refuses a
    // redeem for consent, usage read again here (a key of its own, so it never
    // joins an earlier read) tells the 5-hour wall from a kind the account
    // cannot use here yet.
    this.platform = options.platform ?? process.platform;
    let fiveHourChecks = 0;
    this.runtimeLimitResetRedeemer = options.runtimeLimitResetRedeemer ?? createRuntimeLimitResetRedeemer({
      fiveHourLimit: async () => {
        fiveHourChecks += 1;
        const snapshot = await this.probeGate.run(`runtime_account_usage_after_limit_reset_refusal:claude:${fiveHourChecks}`, () => this.runtimeAccountUsageCollector("claude"));
        return claudeFiveHourLimitOf(snapshot);
      },
    });
    this.runtimeLimitResetsReader = options.runtimeLimitResetsReader ?? createRuntimeLimitResetsReader();
    this.computerChecks = new ComputerChecksService({
      raftHome: this.slockHome,
      runnerKey: () => this.authenticatedMachineContext?.machineId ?? this.observedMachineId,
      send: (report) => {
        if (this.connection.connected) this.connection.send({ type: "computer:checks:report", report });
      },
      trace: (name, attrs) => this.recordDaemonEvent(name, attrs),
    });
    this.serverFeaturesRefresh = new ServerFeaturesRefresh({
      ...options.serverFeaturesRefresh,
      send: (requestId) => {
        logger.info(`[Daemon] Asking the server for its current features (request ${requestId.slice(0, 8)})`);
        this.connection.send({ type: "server:features:request", requestId });
      },
    });
    this.runtimeAuth = options.runtimeAuthHost ?? new RuntimeAuthHost({
      // Every runtime loads through OAR (including external `pi` CLI for
      // installation probing, install/upgrade, and update checks; Pi's per-
      // provider sign-ins still use `loadPiAuth`).
      loadRuntime: (id) => loadOarRuntime(id),
      // Kimi Code signs in on the SDK its agents run on, not OAR's kimi (no Kimi Code CLI needed), in
      // the home they read. Its status reads the stored tokens: the SDK loads for a login or logout only.
      kimiStatus: () => readKimiCodeSignInStatus(resolveKimiHome(ambientProcessEnv())),
      loadKimiAuth: () => loadKimiSdkAuth(resolveKimiHome(ambientProcessEnv())),
      // The one runtime OAR has a provider settings facade for.
      loadProviderAuth: async (id) => (id === "qwen" ? loadOarQwenProviderAuth() : null),
      // Pi's sign-ins in the daemon's own Pi agent dir: the auth.json the Pi runtime's agents read
      // unless one sets its own PI_CODING_AGENT_DIR. Never Built-in Pi's (per agent).
      loadPiAuth: () => loadOarPiProviderAuth(piSignInPaths()),
      // External official Pi CLI sign-ins (OAR 0.151 `createPiCliProviderAuth`, #proj-runtime:#163):
      // uses the probed external `pi` installation and ambient daemon environment so RPC and login
      // share the exact same credential store. Built-in Pi is never passed here.
      loadPiCliAuth: (installation) => loadOarPiCliProviderAuth(installation, {
        env: Object.fromEntries(Object.entries(ambientProcessEnv()).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
      }),
      piDeviceId: piSignInDeviceId,
      // OpenCode 2's sign-ins through its own server, in the daemon's environment (the store its agents
      // read): one facade for the daemon's life, closed in stop(). `loopback: "refuse"`: the person signs
      // in from another machine, so a sign-in only a browser on this one could finish is refused up front.
      opencode: new OpencodeSignIn({
        loadRuntime: () => loadOarRuntime("opencode"),
        create: (installation) => loadOarOpencodeProviderAuth(installation, {
          timeoutMs: OPENCODE_SIGN_IN_TIMEOUT_MS,
          loginTimeoutMs: OPENCODE_LOGIN_TIMEOUT_MS,
          idleMs: OPENCODE_SIGN_IN_IDLE_MS,
          loopback: "refuse",
        }),
        now: currentTimeMs,
      }),
      // Pi's (and OpenCode's) models are those of the providers it can sign in to, and
      // Antigravity's are the account's: the picker follows a sign-in change (runtimeAuthHost).
      // Authoritative: for per-provider runtimes, signing out the last provider clears the
      // server's model list (the server ignores it for Antigravity).
      rescanModels: (runtime) => this.rescanRuntimes(runtime),
      send: (message) => this.connection.send(message),
      recordEvent: (name, attrs) => this.recordDaemonEvent(name, attrs),
      now: currentTimeMs,
      // A report runs only while a server that reads it is connected.
      serverReads: () => (this.connection.connected ? this.serverRuntimeAuthRuntimes : null),
      serverReadsUpgradable: () => this.serverReadsRuntimeUpgradable,
      serverReadsInstallable: () => this.serverReadsRuntimeInstallable,
      serverReadsUpdates: () => this.serverReadsRuntimeUpdates,
      serverReadsLastAccount: () => this.serverReadsRuntimeLastAccount,
      // #proj-raft-computer:#46 stop-gap: agents on the machine-shared login
      // stop waiting on the old account. The sign-in's provider limit is
      // released in the ledger both hosts share (as the legacy host, which
      // ends its own waits), which ends the OAR host's waits too; the OAR
      // host keeps no auth state.
      onCredentialsChanged: (runtime, reason) => this.providerLimitLedgerService.noteRuntimeCredentialsChanged(runtime, reason),
    });
    this.runtimeUpgrade = options.runtimeUpgradeHost ?? new RuntimeUpgradeHost({
      // The same OAR runtimes the sign-ins load; Kimi Code answers unsupported before loading.
      loadRuntime: (id) => loadOarRuntime(id),
      send: (message) => this.connection.send(message),
      // The same work as the server's `machine:runtimes:rescan`: versions, sign-in status and models re-reported.
      rescan: () => this.rescanRuntimes(),
      // The update check kept for this runtime is stale after an updater ran; `current` keeps the check it ran (the rescan that follows reports it).
      forgetUpdateCheck: (runtime) => this.runtimeAuth.forgetUpdateChecks(runtime),
      keepUpdateCheck: (runtime, installation, check) => this.runtimeAuth.keepUpdateCheck(runtime, installation, check),
      serverReadsBroken: () => this.serverReadsRuntimeUpgradeBroken,
      serverReadsFailedReason: () => this.serverReadsRuntimeUpgradeFailedReason,
      recordEvent: (name, attrs) => this.recordDaemonEvent(name, attrs),
      now: currentTimeMs,
    });
    this.runtimeInstall = options.runtimeInstallHost ?? new RuntimeInstallHost({
      // The same OAR runtimes the sign-ins and Upgrade load; Kimi Code answers unsupported before loading.
      loadRuntime: (id) => loadOarRuntime(id),
      send: (message) => this.connection.send(message),
      // Installed: re-detected and re-reported, so the card leaves "not installed" (sign-in stays the person's).
      rescan: () => this.rescanRuntimes(),
      recordEvent: (name, attrs) => this.recordDaemonEvent(name, attrs),
      now: currentTimeMs,
      runsHere: (id) => runtimeAuthRunsOn(id, this.platform),
    });
    this.runtimePreflight = options.runtimePreflightHost ?? new RuntimePreflightHost({
      readStatus: (id, raftRuntime) => this.runtimeAuth.readStatus(id, raftRuntime),
      ledger: () => this.providerLimitLedgerService.ledger,
      send: (message) => this.connection.send(message),
      recordEvent: (name, attrs) => this.recordDaemonEvent(name, attrs),
      now: currentTimeMs,
    });
    // The pinned native Kimi build: its installs and start failures land in the
    // same runtime-install diagnostics (daemon.runtime.install) as the web Install.
    // When readiness flips (after background install, startup verify, or start failure),
    // re-emit `ready` while connected so `ready.runtimeCapabilities["kimi-sdk"].oar` stays current.
    configureKimiNative({
      raftHome: this.slockHome,
      recordEvent: (name, attrs, status) => this.recordDaemonEvent(name, attrs, status),
      onReadyChange: () => {
        if (this.oarHostEnabled) this.emitReadyIfConnected();
      },
    });
    // #116: the single-file Computer's pinned Cursor SDK (Linux): installs and
    // load failures in the same diagnostics; readiness re-emits `ready` (the
    // Cursor route's claims wait for it), and a settled install (ready or
    // failed) wakes agents that failed a start for it with work waiting
    // (cursorSdkWiring.ts).
    configureCursorSdk({
      raftHome: this.slockHome,
      recordEvent: (name, attrs, status) => this.recordDaemonEvent(name, attrs, status),
      ...cursorSdkDaemonHooks({
        oarHostEnabled: () => this.oarHostEnabled,
        emitReady: () => this.emitReadyIfConnected(),
        agents: () => this.cursorSdkWaitingAgents,
      }),
    });
    this.appScheduleClock = options.reminderClock ?? systemClock;
    this.lifecycleOriginClock = options.connectionOptions?.clock ?? systemClock;

    let connection!: DaemonConnection;

    this.agentsDataDir = options.dataDir ?? resolveRaftHomePath("agents", this.slockHome);
    // RFC 071 outbox: one gate for every agent host's spawns and rebinds.
    const runtimeProcessGate: RuntimeProcessGate = {
      openProcess: (agentId: string, processInstanceId: string, spawnLaunchId: string | null) =>
        this.runtimeOutcomeOutbox.openProcess(agentId, processInstanceId, spawnLaunchId),
      processExitedLocally: (agentId: string, processInstanceId: string) =>
        this.runtimeOutcomeOutbox.processExitedLocally(agentId, processInstanceId),
      processNotStarted: (agentId: string, processInstanceId: string) =>
        this.runtimeOutcomeOutbox.processNotStarted(agentId, processInstanceId),
      startRefusal: (agentId: string, launchId: string | null, recoveryGrant: RecoveryGrant | null) =>
        this.runtimeOutcomeOutbox.startDecision(agentId, launchId, recoveryGrant),
      restoreRecoveryGrant: (grant: RecoveryGrant | null | undefined) =>
        this.runtimeOutcomeOutbox.restoreRecoveryGrant(grant),
      waitForCapability: () => this.runtimeOutcomeOutbox.waitForCapability(),
    };
    // One per-agent session state for both hosts (agentSessionState.ts): an
    // agent's session specs, config revisions, last session, exit and
    // stalled-replacement streaks and client sequence hold on either host
    // (reconciler step 10b: its exits on either host count into the same
    // streaks). The legacy host gives it its clock.
    const sessionState = new AgentSessionState({ dataDir: this.agentsDataDir });
    this.sessionState = sessionState;
    // Reconciler step 5: one runtime process ledger and orphan sweep for
    // every host (runtimeProcessLedgerService.ts): the legacy host's
    // runtimes, OAR's and Workers'. Started with the machine lock; the legacy
    // host gives it its stop grace and trace.
    const runtimeProcessLedgerService = new RuntimeProcessLedgerService();
    this.runtimeProcessLedgerService = runtimeProcessLedgerService;
    // #proj-raft-computer:#46: one provider-limit ledger for every host and
    // the daemon's credential checks (providerLimitLedgerService.ts), on the
    // shared sticky records. The legacy host gives it its clock, waits and trace.
    const providerLimitLedgerService = new ProviderLimitLedgerService({ sticky: sessionState.exitStreaks.sticky });
    this.providerLimitLedgerService = providerLimitLedgerService;
    // RFC 071 / task #1103: one record of accepted launches owing a result
    // and of parked server wakes for every host (serverStartLedgerService.ts),
    // with the current connection's epoch (task #365, set from
    // `machine:context`) and the failed start each agent keeps showing.
    // The legacy host gives it its server channel, frame counter, clock,
    // trace and status frame.
    const serverStartLedgerService = new ServerStartLedgerService();
    this.serverStartLedgerService = serverStartLedgerService;
    // One view of the agent workspaces for every host (agentWorkspaceService.ts):
    // scan, delete and full reset, file browsing and skills. The legacy host
    // gives it what it holds of each agent and its trace.
    const agentWorkspaceService = new AgentWorkspaceService({
      dataDir: this.agentsDataDir,
      slockHome: this.slockHome,
      connectedServerId: () => this.localServerId(),
      oarSkills: new OarSkillCatalog(),
      sessionState,
    });
    this.agentWorkspaceService = agentWorkspaceService;
    // One reader of the agents' sessions for every host (agentTranscriptService.ts):
    // the diagnostic and feedback transcripts and View Context. The legacy host
    // gives it the sessions it holds (its own and the OAR host's), its
    // settings and its context view.
    const agentTranscriptService = new AgentTranscriptService({ dataDir: this.agentsDataDir, slockHome: this.slockHome });
    this.agentTranscriptService = agentTranscriptService;
    // One source of the reports about the agents for every host
    // (agentReportsService.ts): the ready frame's idle sessions and runtime
    // profiles, the limits re-send and the live CLI versions. The legacy host
    // gives it its processes, restart snapshots and the OAR host's sessions it holds.
    const agentReportsService = new AgentReportsService();
    this.agentReportsService = agentReportsService;
    // One runtime profile for every host (agentRuntimeProfileService.ts): how
    // one is built for an agent, and its pushes, the OAR host's sessions
    // included. The legacy host gives it the sessions it holds, its runtime
    // session home, its server connection and its tracer.
    const agentRuntimeProfileService = new AgentRuntimeProfileService({ dataDir: this.agentsDataDir, slockHome: this.slockHome });
    // One place feedback attachments are signed and uploaded for every host
    // (feedbackUploadService.ts): the transcript outcome, the agent event
    // tail, the diagnostics bundle and the transcript service's target.
    // Feedback evidence uploads keep env > default (not the server's choice).
    // Local privacy mode only; a server's arrives later and is refused per request (feedback_transcript).
    const feedbackWorkerUrl = resolveMachineTraceUploadUrl(process.env, options.serverUrl, options.privacyMode === true) ?? undefined;
    const feedbackUploadService = new FeedbackUploadService({
      serverUrl: options.serverUrl,
      daemonApiKey: options.apiKey,
      workerUrl: feedbackWorkerUrl,
      tracer: this.tracer,
    });
    this.feedbackUploadService = feedbackUploadService;
    // One View Context for every host (agentContextView/): the send index,
    // availability reports and context view requests. Core reports
    // availability after each ready; the OAR host hands it its sessions and
    // the sends the Server accepted. The legacy host binds what it knows of
    // the agents (its processes, restart snapshots and the OAR host's
    // sessions) and feeds it its own starts, sends and server features.
    // View Context keeps each server's data apart on a Raft home several
    // per-server daemons share; fail closed after a context conflict.
    const agentContextViewService = new AgentContextViewService({
      raftHome: this.slockHome,
      connectedServerId: () => this.localServerId(),
      serverUrl: options.serverUrl,
      apiKey: options.apiKey,
      fetchImpl: (url, init) => daemonFetch(url.toString(), init),
      // The agent manager's frames' path (sendAgentFrame, below).
      sendToServer: (frame) => this.routeAgentManagerFrame(frame, connection),
      // As the legacy host's daemon events: `agentId` also as `agent_id`.
      recordTrace: (name, attrs, status) => this.tracer.emitEvent(name, {
        parent: getActiveTraceContext(),
        surface: "daemon",
        attrs: { ...withCanonicalTraceAttributes(attrs, { keys: ["agentId"] }), status: status ?? "ok" },
      }),
    });
    this.agentContextViewService = agentContextViewService;
    const agentManagerOptions = {
      sessionState,
      runtimeProcessLedgerService,
      providerLimitLedgerService,
      serverStartLedgerService,
      agentWorkspaceService,
      agentTranscriptService,
      agentReportsService,
      agentRuntimeProfileService,
      feedbackUploadService,
      agentContextViewService,
      dataDir: this.agentsDataDir,
      serverUrl: options.serverUrl,
      defaultAgentEnvVarsProvider: options.defaultAgentEnvVarsProvider,
      slockCliPath: this.slockCliPath,
      slockHome: this.slockHome,
      tracer: this.tracer,
      daemonVersion: this.daemonVersion,
      daemonInstanceId: this.daemonInstanceId,
      computerVersion: this.computerVersion,
      workerUrl: feedbackWorkerUrl,
      serverConnected: () => connection?.connected ?? false,
      // View Context keeps each server's data apart on a Raft home several
      // per-server daemons share; fail closed after a context conflict.
      connectedServerId: () => this.localServerId(),
      appInboxForAgent: (agentId: string) => this.getAgentAppInbox(agentId),
      // Lazy: the local app runtime is created after the agent manager.
      onAgentWorkingToIdle: (agentId: string) => this.localScheduleRuntime?.onAgentWorkingToIdle(agentId),
      onRuntimeAbsentLocalStop: (runtime: string) => this.scheduleRuntimeRedetectAfterAbsent(runtime),
      detectedRuntimeCliVersion: (runtimeId: string) => this.lastReadyRuntimeVersions[runtimeId],
      cachedRuntimeModels: (runtimeId: string) => this.runtimeModelCache.peek(runtimeId),
      runningProcJobs: (agentId: string) => this.procJobManager?.runningJobsForAgent(agentId) ?? [],
      // RFC 071 outbox: every spawn/rebind first durably records the process as open.
      runtimeProcessGate,
      activitySnapshotPath: options.turnActivitySnapshotPath ?? null,
      readAccountUsageForQuotaReset: ({ provider, config }: { provider: RuntimeAccountUsageProvider; config: AgentConfig }) =>
        readLegacyAccountUsageForQuotaReset(provider, config),
    };

    this.runtimeOutcomeOutbox = new RuntimeOutcomeOutbox({
      dir: options.runtimeOutcomeOutboxDir ?? path.join(this.agentsDataDir, RUNTIME_OUTCOME_OUTBOX_DIR_NAME),
      daemonInstanceId: this.daemonInstanceId,
      send: (msg, onLeave) => connection.send(msg, onLeave),
      fs: options.runtimeOutcomeOutboxFs,
      trace: (name, attrs, status) => this.recordDaemonEvent(name, attrs, status),
    });
    // RFC 071: the agent manager's evidence frames go through the durable
    // outbox (write-ahead, stop-and-wait); everything else is sent directly.
    const sendAgentFrame = (msg: MachineToServerMessage) => this.routeAgentManagerFrame(msg, connection);
    const agentManager = options.agentManagerFactory
      ? options.agentManagerFactory(sendAgentFrame, options.apiKey, agentManagerOptions)
      : new AgentProcessManager(sendAgentFrame, options.apiKey, agentManagerOptions);
    this.agentManager = agentManager;
    this.configRevisions = sessionState.configRevisions;
    this.oarHostEnabled = options.oarHost ?? true;
    if (this.oarHostEnabled) {
      const oarHost = new OarAgentHost({
        dataDir: this.agentsDataDir,
        stopProcJobsForAgent: (agentId, reason) => this.stopProcJobsForAgent(agentId, reason),
        workspaceOwnerServerId: () => this.localServerId(),
        detectedRuntimeCliVersion: (runtimeId: string) => this.lastReadyRuntimeVersions[runtimeId],
        serverUrl: options.serverUrl,
        daemonApiKey: options.apiKey,
        slockCliPath: this.slockCliPath,
        slockHome: this.slockHome,
        daemonVersion: this.daemonVersion,
        computerVersion: this.computerVersion,
        sendToServer: sendAgentFrame,
        nextClientSeq: (agentId) => sessionState.nextClientSeq(agentId),
        daemonInstanceId: () => this.daemonInstanceId,
        // Track A: the spawn config both hosts launch with (agentSessionState.ts; the legacy host binds its runner credential mint).
        buildSpawnConfig: (agentId, config) => sessionState.buildSpawnConfig(agentId, config),
        // Reconciler step 5: an OAR launch starts after the agent's stopped legacy process has exited.
        legacyRuntimeExited: (agentId, signal) => agentManager.runtimeExited?.(agentId, signal) ?? Promise.resolve(),
        runtimeProcesses: {
          opened: (agentId, launchId) => runtimeProcessLedgerService.noteOarRuntimeOpened(agentId, launchId),
          closed: (agentId) => runtimeProcessLedgerService.noteOarRuntimeClosed(agentId),
        },
        isStaleClaim: (claimed) => serverStartLedgerService.isStaleClaim(claimed),
        gate: runtimeProcessGate,
        // #116: an agent that failed a start while the SEA's Cursor SDK was being set up, started again once it is ready.
        requestRuntimeInstalledWake: (agentId, runtimeId, version) => { serverStartLedgerService.requestRuntimeInstalledWake(agentId, runtimeId, version); },
        launches: {
          take: (agentId) => serverStartLedgerService.takeAcceptedLaunches(agentId),
          settleNotSpawned: (agentId, launchId, reason) => serverStartLedgerService.settleServerStartNotSpawned(agentId, launchId, reason),
          settleRebound: (agentId, launchId, processInstanceId) => serverStartLedgerService.settleServerStartRebound(agentId, launchId, processInstanceId),
        },
        appInboxForAgent: (agentId) => this.getAgentAppInbox(agentId),
        // The same idle hook as the legacy host's (built-in apps, created below).
        onAgentWorkingToIdle: (agentId) => this.localScheduleRuntime?.onAgentWorkingToIdle(agentId),
        contextView: {
          sessionStarted: (agentId, session, enabled) => agentContextViewService.onHostedSessionStart(agentId, session, enabled),
          messageCommitted: (agentId, input) => agentContextViewService.onMessageCommitted(agentId, input.messageId, input.route),
        },
        sendRuntimeProfileReport: (agentId, session, source) => agentRuntimeProfileService.sendHosted(agentId, session, source),
        recordEvent: (name, attrs, status, parent) => this.recordDaemonEvent(name, attrs, status, parent),
        // #proj-raft-computer:#46: one provider-limit ledger for both hosts.
        providerLimits: providerLimitLedgerService.ledger,
        // Reconciler step 7: one memory of the runtime each session started on, for both hosts.
        sessionSpecs: sessionState.sessionSpecs,
        // #wg-ax:#3: one failed-recycle memory across hosts so a fallback or retry resumes the prior session.
        wakeRecycleFailures: sessionState.wakeRecycleFailures,
        // #proj-runtime:#80: shared last-session hint and interrupted-turn handoff on disk.
        lastSessions: sessionState.lastSessions,
        interruptedTurns: sessionState.interruptedTurns,
        // Reconciler step 11: one order of pushed configs (and held pushes), for both hosts.
        configRevisions: this.configRevisions,
        // Reconciler step 11c: an OAR spec stop's handback, read by the legacy host's refusal.
        specHandbacks: sessionState.specHandbacks,
        // Reconciler step 9: one stalled-replacement streak per agent, for both hosts.
        stalledReplacements: sessionState.stalledReplacementStreaks,
        // Reconciler step 10b: the same exit streaks (planExit.ts), for both hosts.
        exitStreaks: sessionState.exitStreaks,
        // Worker v1: a parent's launch given up ends its Workers (they run on its credential).
        onAgentReleased: (agentId, release) => this.workerHost?.parentReleased(agentId, release),
        // S-8: a new config with a Codex access choice ends the Workers that run outside it at once.
        onAgentConfigTaken: (agentId, config) => this.workerHost?.parentConfigChanged(agentId, config),
        // Worker v1: a parent's new session takes what its Workers handed back, and lets go of
        // the Focus a crash left behind.
        // #200: leftovers the Worker host's start left alone (not known as this server's agent) are taken at its first launch here.
        // The launch waits for them (never rejects: WorkerHost.parentLaunching).
        onAgentWorkspaceOwned: (agentId) => this.workerHost?.parentLaunching(agentId),
        onAgentCommitted: (agentId) => {
          this.workerHandBack.flush(agentId);
          void this.workerFocus?.flush(agentId);
        },
        // Worker v1: a whole message of an object reached the parent's model: a Worker's note for it was seen.
        onMessagesShownWhole: (agentId, messages) => {
          for (const message of messages) if (message.worker_note) this.workerHost?.parentInbox.noteSeen(agentId, formatAgentMessageVisibleTarget(message));
        },
        // A live Worker keeps its parent from being idle: no recycle or idle stop takes it back.
        liveWorkerCount: (agentId) => this.workerHost?.liveWorkerCount(agentId) ?? 0,
        liveCrossRuntimeWorkerCount: (agentId) => this.workerHost?.liveCrossRuntimeWorkerCount(agentId) ?? 0,
        runningWorkers: (agentId) => this.workerHost?.runningWorkersOf(agentId) ?? [],
        holdingWorkers: (agentId) => this.workerHost?.holdingWorkersOf(agentId) ?? [],
        runningProcJobs: (agentId) => this.procJobManager?.runningJobsForAgent(agentId) ?? [],
        ...(options.openOarSession ? { openSession: options.openOarSession } : {}),
      });
      this.workerItemWake = new WorkerItemWake({
        inbox: () => this.workerHost?.parentInbox ?? null,
        running: (agentId) => this.agentHosts.getRunningAgentIds().includes(agentId),
        deliver: (agentId, text) => oarHost.deliverWorkerItem(agentId, text),
        recordEvent: (name, attrs) => this.recordDaemonEvent(name, attrs),
      });
      this.workerFocus = new WorkerFocus({
        dataDir: this.agentsDataDir,
        holds: (agentId, worker, target) => this.workerHost?.holdsObject(agentId, worker, target) ?? false,
        focusOn: (agentId) => oarHost.workerParent(agentId)?.serverFeatures.agentFocus,
        post: (agentId, pathname, body) => fetchAgentApiAsAgent(agentId, pathname, { method: "POST", body }),
        recordEvent: (name, attrs, status) => this.recordDaemonEvent(name, attrs, status),
      });
      this.workerHost = new WorkerHost({
        dataDir: this.agentsDataDir,
        // #200: only the agents whose workspace owner marker names this runner's server (known from its start for a
        // managed runner) are this one's to hand back, keep or remove at its start (`ownsAgentState`).
        ownsAgentState: (agentId) => this.ownsAgentState(agentId),
        slockHome: this.slockHome,
        slockCliPath: this.slockCliPath,
        daemonApiKey: options.apiKey,
        daemonVersion: this.daemonVersion,
        computerVersion: this.computerVersion,
        parent: (agentId) => oarHost.workerParent(agentId),
        // Worker v1 step 2 (`--runtime`): what this Computer has installed, its own sign-in for each runtime (the
        // preflight's one read per runtime at a time, runtimePreflight.ts), and the ledger on the Worker's key.
        readyRuntimes: () => this.lastReadyRuntimes,
        signInStatus: async (runtimeId) => {
          const authRuntime = runtimeAuthRuntimeFor(runtimeId);
          if (!authRuntime) return "unknown";
          const status = await this.runtimePreflight.signInStatus(authRuntime);
          return status.kind === "logged_in" ? "signed_in" : status.kind === "logged_out" ? "not_signed_in" : "unknown";
        },
        quotaUsedUp: (agentId, config) => oarHost.workerQuotaUsedUp(agentId, config),
        credentialInvalid: (agentId, config) => oarHost.workerCredentialInvalid(agentId, config),
        // A Worker's --model and --effort are checked against the list this Computer last read (none read: taken as given).
        runtimeModels: (runtimeId) => this.runtimeModelCache.peek(runtimeId),
        // A --model that list lacks: it is read once more before the refusal (not a runtime whose listing is costly to repeat).
        // `raft worker runtimes` with no list read for the parent's own OAR-only runtime (dsh with its key only in the
        // agent's Environment Variables): one listing with that env, on the full OAR deadline (the Worker host waits 5 s,
        // and a later answer serves its next read). The span names the runtime and outcome, never the env.
        listRuntimeModelsWithEnv: async (runtimeId, env) => {
          const driver = tryGetDriver(runtimeId);
          if (!driver?.detectModelsTakesEnv || typeof driver.detectModels !== "function") return null;
          const span = this.tracer.startSpan("daemon.runtime_models.worker_env", { surface: "daemon", kind: "internal", attrs: { runtime: runtimeId } });
          try {
            const outcome = await driver.detectModels({ tracer: this.tracer, span, env });
            span.end("ok", { attrs: { outcome: outcome.kind } });
            return outcome.kind === "live" ? outcome.value : null;
          } catch (err) {
            span.end("error", { attrs: { outcome: "error", error_class: errorClassOf(err) } });
            return null;
          }
        },
        refreshRuntimeModels: async (runtimeId) => {
          if (RUNTIME_MODEL_CACHE_FRESH_MS_BY_RUNTIME[runtimeId] !== undefined) return;
          const span = this.tracer.startSpan("daemon.runtime_models.refresh", { surface: "daemon", kind: "internal", attrs: { runtime: runtimeId, reason: "worker_model_unlisted" } });
          try {
            const { outcome } = await this.readRuntimeModelOutcome(runtimeId, span, true);
            span.end("ok", { attrs: { outcome: outcome.kind } });
          } catch (err) {
            span.end("error", { attrs: { outcome: "error", error_class: errorClassOf(err) } });
          }
        },
        // A Worker's used-up quota or rejected sign-in: the parent's ledger, under its id, in the Worker's own provider's pool.
        onWorkerTurnFailed: (agentId, outcome, launchConfig, worker) => { oarHost.recordWorkerTurnFailure(agentId, outcome, launchConfig, worker); },
        onHandBack: (agentId) => this.workerHandBack.flush(agentId),
        onParentItem: (agentId) => this.workerHandBack.flush(agentId),
        // Its object is in the parent's Focus while it holds it (workerFocus.ts).
        onDelegated: (agentId, worker, object) => { void this.workerFocus?.delegated(agentId, worker, object); },
        onDelegationEnded: (agentId, worker, target) => {
          void this.workerFocus?.ended(agentId);
          // A voice call's thread given back by its Worker ends the call's grace.
          this.voiceWorkers?.onDelegationEnded(agentId, worker, target);
        },
        // A voice Worker that ended ends its open calls; the next call's start says why it is new.
        onWorkerEnded: (ended) => this.voiceWorkers?.onWorkerEnded(ended),
        // #22: what the server advertises, for the holdings gate (a Worker with none, or with several).
        serverCapabilities: () => this.workerServerCapabilities,
        // The Workers panel's rows changed: one snapshot within 2 s (coalesced).
        onWorkersChanged: () => this.scheduleWorkersSnapshot(WORKERS_SNAPSHOT_CHANGE_DELAY_MS),
        parentOnLegacyHost: (agentId) => agentManager.agentHostState(agentId) !== "none",
        onParentWorkersEnded: (agentId) => oarHost.workersEnded(agentId),
        onParentWorkersChanged: (agentId) => oarHost.workersChanged(agentId),
        // Reconciler step 5: the same orphan sweep as the agents' runtimes.
        runtimeProcesses: {
          opened: (key, launchId) => runtimeProcessLedgerService.noteOarRuntimeOpened(key, launchId),
          closed: (key) => runtimeProcessLedgerService.noteOarRuntimeClosed(key),
        },
        // Its CPU and memory: only a runtime root the ledger recorded for this Worker alone (a host other sessions share
        // was recorded under whoever opened it first, so a Worker on it has none: no sum of every session is shown).
        runtimeRootOf: (key) => {
          const roots = runtimeProcessLedgerService.proxyCallerLaunchRoots().filter((root) => root.owner === key);
          return roots.length === 1 ? roots[0]!.pid : null;
        },
        privacyMode: () => this.privacyModeOn(),
        recordEvent: (name, attrs, status) => this.recordDaemonEvent(name, attrs, status),
        ...(options.openOarSession ? { openSession: options.openOarSession } : {}),
      });
      // Worker v1, phase 1c: the proxy scopes each Worker to its object and keeps parents out of delegated ones.
      const workerHost = this.workerHost;
      this.voiceWorkers = new VoiceWorkers({
        workers: workerHost,
        usageLimited: (agentId) => oarHost.voiceUsageLimited(agentId),
        agentOf: (agentId) => {
          const parent = oarHost.workerParent(agentId);
          return parent ? { handle: parent.launchConfig.name, runtime: parent.runtimeId } : null;
        },
        computerVersion: this.computerVersion,
        recordEvent: (name, attrs, status) => this.recordDaemonEvent(name, attrs, status),
      });
      // Worker observability: the timeline goes to this connection's server once it says it reads it.
      workerHost.events.setTransport({
        send: (frame, onLeave) => {
          if (!this.connection.connected) return false;
          // #185: held until this socket's ready; the log's ack wait starts when it leaves the hold.
          return this.connection.send({ type: "agent:worker:events", frame }, onLeave) === "held" ? "held" : true;
        },
        privacy: () => this.privacyModeOn(),
      });
      setAgentProxyWorkerScope(workerProxyScopeProvider(workerHost, () => this.workerFocus));
      agentManager.setHostedSessions?.({
        get: (agentId) => oarHost.hostedSession(agentId),
        agentIds: () => oarHost.hostedAgentIds(),
      });
      this.cursorSdkWaitingAgents = oarHost;
      this.oarTakenCodexAccess = (agentId) => oarHost.takenCodexAccess(agentId);
      this.agentHosts = new AgentHostRouter(agentManager, oarHost, {
        specHandbacks: sessionState.specHandbacks,
        recordEvent: (name, attrs, status) => this.recordDaemonEvent(name, attrs, status),
        settleNotSpawned: (agentId, launchId, reason) => serverStartLedgerService.settleServerStartNotSpawned(agentId, launchId, reason),
        releaseUnusedCredential: (agentId, config, launchId) => agentManager.releaseUnheldRunnerCredential(agentId, config, launchId),
        restoreRecoveryGrant: (grant) => this.runtimeOutcomeOutbox.restoreRecoveryGrant(grant),
        serverWakes: {
          take: (agentId) => serverStartLedgerService.takePendingServerWake(agentId),
          restore: (agentId, pending) => serverStartLedgerService.restorePendingServerWake(agentId, pending),
        },
      });
    } else {
      this.agentHosts = agentManager;
    }
    // #154: an idle end keeps the launch's credential for the agent's running
    // `raft proc` jobs (agentDormantLaunch.ts).
    this.uninstallDormantLaunches = installDormantLaunches({
      hasRunningJob: (agentId) => this.procJobManager?.hasRunningJobs(agentId) ?? false,
      recordEvent: (name, attrs, status) => this.recordDaemonEvent(name, attrs, status),
    });
    // #wg-rbac:#27: renews the runner credentials both hosts' launches hold
    // (runnerCredentialRenewal.ts); a refused renewal mints as a start does.
    this.uninstallRunnerCredentialRenewer = installRunnerCredentialRenewer({
      serverUrl: options.serverUrl,
      computerKey: () => this.options.apiKey,
      fetch: (url, init) => daemonFetch(url, init),
      freshMint: (agentId, runtime) => this.requestRunnerCredentialOnce(agentId, { runtime }),
      revoke: (agentId, credentialId) => revokeRunnerCredentialById({
        serverUrl: options.serverUrl,
        daemonApiKey: this.options.apiKey,
        agentId,
        launchId: null,
        fetchImpl: (url, init) => daemonFetch(url, init),
        recordEvent: (name, attrs, status) => this.recordDaemonEvent(name, attrs, status),
      }, credentialId),
      // #154: a dormant launch's too, renewed only while it lasts (a running job here).
      isHeld: (rootId) => this.agentHosts.getHeldRunnerCredentialIds().includes(rootId) || isDormantRunnerCredential(rootId),
      isDormant: isDormantRunnerCredential,
      retireDormant: (rootId) => endDormancyForRefusedCredential(rootId, "refused_renewal"),
      recordEvent: (name, attrs, status) => this.recordDaemonEvent(name, attrs, status),
      // #proj-o11y:#47: the owner sees, as the agent's status, that its key is refused.
      showRefusedNotice: (agentId, launchId, text) => this.agentHosts.showAgentCredentialRefusedNotice?.(agentId, launchId, text) ?? false,
      clearRefusedNotice: (agentId, launchId) => this.agentHosts.clearAgentCredentialRefusedNotice?.(agentId, launchId),
    });
    // Reconciler step 15: a terminal sign-in releases a held credential as a
    // web login does (B7 / B8 / B9). Runs only while a credential is held.
    this.credentialDiskWatch = new CredentialDiskWatch({
      ledger: providerLimitLedgerService.ledger,
      recordEvent: (name, attrs) => this.recordDaemonEvent(name, attrs),
      baseEnv: ambientProcessEnv,
      runSecurity: runSecurityCommand,
      ...options.credentialDiskWatch,
      // PR 3: a terminal sign-in lifts the server's sign-in pauses that no
      // held record here knows of any more (after a daemon restart).
      onSharedCredentialsChanged: (runtime) => { void this.reportSharedCredentialsChanged(runtime); },
    });
    // A machine login held invalid is tried with the default account's
    // usage read, before any agent on it runs (credentialTrials.ts).
    credentialTrialsFor(providerLimitLedgerService.ledger).addProber((key) => this.sharedCredentialTrialProbe(key), 0);
    const upgradeDrainPaths = options.computerUpgradeDrainPaths ?? null;
    this.upgradeDrain = upgradeDrainPaths
      ? new ComputerUpgradeDrainChannel({
          paths: upgradeDrainPaths,
          hosts: this.agentHosts,
          connected: () => this.connection.connected,
          send: (frame) => this.connection.send(frame),
          recordEvent: (name, attrs) => this.recordDaemonEvent(name, attrs),
        })
      : null;
    const prefetch = options.onComputerUpgradePrefetch;
    this.upgradePrefetch = prefetch
      ? new ComputerUpgradePrefetchWaiter({
          quietNow: () => this.agentHosts.quietNow?.() ?? null,
          prefetch: (targetVersion) => prefetch(targetVersion, { readDiskAvailableBytes: readDiskAvailableBytes }),
          recordEvent: (name, attrs) => this.recordDaemonEvent(name, attrs),
          now: currentTimeMs,
          setTimeout: (fn, ms) => setClockTimeout(fn, ms),
          clearTimeout: (timer) => clearClockTimeout(timer as ReturnType<typeof setClockTimeout>),
          privacyMode: () => this.privacyModeOn(),
        })
      : null;

    this.localScheduleRuntime = createBuiltInLocalScheduleRuntime({
      agentsDataDir: this.agentsDataDir,
      clock: this.appScheduleClock,
      getInbox: (agentId) => this.getAgentAppInbox(agentId),
      notifyInbox: (agentId, item, notice) =>
        this.agentHosts.notifyAgentAppInbox(agentId, item, notice),
      cleanerMeasureRaftDiskFootprint: () => this.measureRaftDiskFootprintCached(),
      cleanerProviderQuota: (agentId) => this.cleanerProviderQuota(agentId),
      idleNoticeFacts: (agentId) => this.agentHosts.idleNoticeFacts(agentId),
      deliverIdleNotice: (agentId, text) => this.agentHosts.deliverIdleNotice(agentId, text),
      send: (message) => connection.send(message),
      trace: (name, attrs, status) =>
        this.recordDaemonEvent(name, { ...attrs }, status),
      // Lazy lookup: this.tracer is replaced once the local trace sink is
      // installed, so the runtime must not capture the startup tracer.
      tracer: {
        startSpan: (name, spanOptions) => this.tracer.startSpan(name, spanOptions),
        emitEvent: (name, eventOptions) => this.tracer.emitEvent(name, eventOptions),
      },
    });
    // The Cleaner's .raftbackupignore reminder: an agent's own credential hit
    // a provider usage limit (a shared credential's hit is not attributed).
    providerLimitLedgerService.ledger.subscribe((change) => {
      if (change.kind === "recorded" && change.source.agentId) {
        this.localScheduleRuntime.noteProviderLimitHit(change.source.agentId);
      }
    });

    const connectionFactory = options.connectionFactory ?? ((connOptions: ConnectionOptions) => new DaemonConnection(connOptions));

    connection = connectionFactory({
      serverUrl: options.serverUrl,
      apiKey: options.apiKey,
      ...(this.computerVersion ? { computerVersion: this.computerVersion } : {}),
      ...options.connectionOptions,
      onMessage: (msg) => this.handleMessage(msg),
      onConnect: () => this.handleConnect(),
      onDisconnect: () => this.handleDisconnect(),
      onHandshakeRejected: (event) => this.handleHandshakeRejected(event),
      onTraceEvent: (name, attrs, status, parent) => this.recordDaemonEvent(name, attrs, status, parent),
      // Lazy lookup for the same reason as the app runtime tracer above.
      tracer: {
        startSpan: (name, spanOptions) => this.tracer.startSpan(name, spanOptions),
        emitEvent: (name, eventOptions) => this.tracer.emitEvent(name, eventOptions),
      },
    });

    this.connection = connection;
    this.scopeAttestationSocket = new ScopeAttestationSocket({
      serverUrl: options.serverUrl,
      apiKey: options.apiKey,
      send: (msg) => this.connection.send(msg),
      readySent: () => this.connection.readySent,
      trace: (name, attrs) => this.recordDaemonEvent(name, attrs),
    });
    setScopeAttestationSocket(this.scopeAttestationSocket);
    this.localScheduleRuntime.start();
  }

  private getAgentAppInbox(agentId: string): AgentAppInboxStore {
    if (this.machineContextConflict) {
      this.recordDaemonEvent("daemon.app_storage.access_denied", {
        app_id: "system.agent-inbox",
        outcome: "denied",
        reason: "machine_context_conflict",
      }, "error");
      throw new Error("agent app inbox unavailable after authenticated machine context conflict");
    }
    const storageFactory = this.scopedAppStorageFactory;
    if (!storageFactory) {
      this.recordDaemonEvent("daemon.app_storage.access_denied", {
        app_id: "system.agent-inbox",
        outcome: "denied",
        reason: "machine_context_missing",
      }, "error");
      throw new Error("agent app inbox unavailable before authenticated machine context");
    }
    let store = this.appInboxes.get(agentId);
    if (!store) {
      const legacyDisposition = storageFactory.quarantineLegacyFile(
        `agent-inbox/${agentId}.json`,
        "system.agent-inbox",
      );
      if (legacyDisposition === "quarantined") {
        this.recordDaemonEvent("daemon.app_storage.legacy_quarantined", {
          app_id: "system.agent-inbox",
          owner_agent_id_present: true,
          reason: "unscoped_owner_unknown",
        }, "error");
      }
      store = createAgentAppInboxStore({
        registry: this.localScheduleRuntime.inboxRegistry,
        storage: storageFactory.open({
          appId: "system.agent-inbox",
          agentId,
        }),
        beforeAck: (item) => this.localScheduleRuntime.beforeAck(agentId, item),
        beforeServerAuthorizedAck: (item) => this.localScheduleRuntime.beforeServerAuthorizedAck(agentId, item),
        ownerAgentId: agentId,
        trace: (name, attrs, status) =>
          this.recordDaemonEvent(name, attrs, status),
      });
      this.appInboxes.set(agentId, store);
    }
    return store;
  }

  /**
   * The Cleaner's read of an agent's provider quota. Quota is read from
   * Claude's rate_limit_event on the legacy host only, which observes into the
   * provider-limit ledger core hands it (providerLimitLedgerService.ts);
   * agents on the OAR host have no reading (undefined).
   */
  private cleanerProviderQuota(agentId: string): ReturnType<ProviderLimitLedgerService["quotaFor"]> {
    return this.providerLimitLedgerService.quotaFor(agentId);
  }

  /** The process memory sample's running agents (`daemon.process.memory`). */
  private runningAgentLoad(): { agents_running: number; agents_in_process: number } {
    return {
      // RFC 060: agents on the OAR host count too (their runtimes are daemon children).
      agents_running: this.agentHosts.getRunningAgentIds().length,
      // Only the legacy host runs a runtime inside this process (SDK transport); it binds the count to the session state.
      agents_in_process: this.sessionState.inProcessAgentCount(),
    };
  }

  private resolveMachineStateRoot(): string {
    if (this.options.machineStateDir) return this.options.machineStateDir;
    if (this.options.dataDir) return path.join(path.dirname(this.options.dataDir), "machines");
    return resolveDefaultMachineStateRoot();
  }

  private shouldEnableLocalTrace(): boolean {
    if (this.injectedTracer) return false;
    if (!this.options.localTrace) return false;
    return process.env.SLOCK_DAEMON_LOCAL_TRACE !== "0";
  }

  private resolveTraceJitter(): TraceJitter {
    if (process.env.SLOCK_DAEMON_TRACE_JITTER_DISABLED === "1") return NO_JITTER;
    const lockId = this.machineLock?.lockId;
    return lockId ? computeTraceJitter(lockId) : NO_JITTER;
  }

  /**
   * Where the Computer redirects this daemon's stdout/stderr
   * (`<home>/computer/servers/<serverId>/runner.log`, legacy
   * `server-runner.log`; see packages/computer/src/paths.ts). Mirrored here
   * rather than imported: the daemon must not depend on the Computer package,
   * and deployed Computers already write these paths, so tier 2 works without
   * a Computer release. Empty until the server has told us which server we
   * are attached to.
   */
  private runnerLogPathCandidates(): string[] {
    const serverId = this.authenticatedMachineContext?.serverId ?? this.observedServerId;
    if (!serverId || !/^[A-Za-z0-9_-]{1,128}$/.test(serverId)) return [];
    const serverDir = path.join(this.slockHome, "computer", "servers", serverId);
    return [path.join(serverDir, "runner.log"), path.join(serverDir, "server-runner.log")];
  }

  private installLocalTraceSink(machineDir: string): void {
    if (!this.shouldEnableLocalTrace()) return;
    const jitter = this.resolveTraceJitter();
    this.localTraceSink = new LocalRotatingTraceSink({
      machineDir,
      maxFileBytes: this.options.localTraceMaxFileBytes ?? readPositiveIntegerEnv("SLOCK_DAEMON_TRACE_MAX_FILE_BYTES", 5 * 1024 * 1024),
      maxFileAgeMs: this.options.localTraceMaxFileAgeMs ?? readPositiveIntegerEnv("SLOCK_DAEMON_TRACE_MAX_FILE_AGE_MS", 5 * 60 * 1000),
      maxFileAgeJitterMs: jitter.maxFileAgeJitterMs,
      maxFiles: this.options.localTraceMaxFiles ?? readPositiveIntegerEnv("SLOCK_DAEMON_TRACE_MAX_FILES", 8),
    });
    this.tracer = this.withDaemonTraceScope(createTraceClient({
      source: "daemon",
      sinks: [this.localTraceSink],
    }));
    this.agentHosts.setTracer(this.tracer);
    this.agentHosts.setCliTransportTraceDir(path.join(machineDir, "traces"));
    this.agentManager.setMachineDir(machineDir);
    // Set here, not only through the legacy host (which also passes them on).
    this.feedbackUploadService.setTracer(this.tracer);
    this.feedbackUploadService.setMachineDir(machineDir);
  }

  private installTraceBundleUploader(machineDir: string): void {
    if (!this.shouldEnableLocalTrace()) return;
    if (this.traceBundleUploader) return;

    // DISABLED=1 > SLOCK_DAEMON_TRACE_UPLOAD_URL > allowlisted server URL >
    // the attached server's default (traceUploadUrl.ts). `workerUrl` is the machine-level URL (env >
    // default) for the Computer's diagnostics markers; this runner's own
    // bundles follow the server it is attached to.
    if (process.env.SLOCK_DAEMON_TRACE_UPLOAD_DISABLED === "1") return;
    // Null on a server that is not Raft's (traceUploadUrl.ts): the uploader is
    // still installed, since that server may name an allowlisted receiver
    // later (`machine:context`); until then nothing is uploaded.
    const workerUrl = resolveMachineTraceUploadUrl(process.env, this.options.serverUrl, this.privacyModeOn());
    this.traceBundleUploader = new DaemonTraceBundleUploader({
      machineDir,
      serverUrl: this.options.serverUrl,
      apiKey: this.options.apiKey,
      workerUrl,
      runnerWorkerUrl: () => this.runnerTraceUploadTarget() ?? { url: workerUrl, serverProvided: false },
      privacyMode: () => this.privacyModeOn(),
      tracer: this.tracer,
      currentFileProvider: () => this.localTraceSink?.getCurrentFile() ?? null,
      rotateCurrentFile: () => this.localTraceSink?.rotateNow() ?? null,
      sinkReportProvider: {
        drain: () => this.localTraceSink?.drainSinkReport() ?? null,
        noteUndelivered: () => this.localTraceSink?.noteAttrDropReportUndelivered(),
      },
      jitter: this.resolveTraceJitter(),
    });
    this.traceBundleUploader.start();
  }

  /** Upload target for this runner's own trace bundles (null when disabled). */
  private runnerTraceUploadTarget(): { url: string; serverProvided: boolean } | null {
    const resolved = resolveTraceUploadUrl({
      env: process.env,
      serverTraceUploadUrl: this.serverTraceUploadUrl,
      serverUrl: this.options.serverUrl,
      privacyMode: this.privacyModeOn(),
    });
    return resolved.url === null ? null : { url: resolved.url, serverProvided: resolved.source === "server" };
  }

  /** RAFT_PRIVACY_MODE: this daemon's own (DaemonCoreOptions.privacyMode) or its server's (`machine:context`). */
  private privacyModeOn(): boolean {
    return this.options.privacyMode === true || this.serverPrivacyMode;
  }

  /**
   * Take the server's `traceUploadUrl` from `machine:context`. Absent (older
   * server, or none configured) or rejected → not used, so the upload goes to
   * SLOCK_DAEMON_TRACE_UPLOAD_URL if set, else the default. A rejected value
   * is warned about once, by reason only.
   */
  private applyServerTraceUploadUrl(raw: unknown): void {
    if (raw === undefined || raw === null || this.machineContextConflict) {
      this.serverTraceUploadUrl = null;
      return;
    }
    const check = acceptServerTraceUploadUrl(raw, { serverUrl: this.options.serverUrl });
    if (check.ok) {
      if (check.url !== this.serverTraceUploadUrl) {
        logger.info(`[Daemon] Server names trace upload receiver ${check.url}`);
      }
      this.serverTraceUploadUrl = check.url;
      this.warnedServerTraceUploadUrlRejection = null;
      return;
    }
    this.serverTraceUploadUrl = null;
    if (this.warnedServerTraceUploadUrlRejection !== check.reason) {
      this.warnedServerTraceUploadUrlRejection = check.reason;
      const fallback = resolveTraceUploadUrl({ env: process.env, serverTraceUploadUrl: null, serverUrl: this.options.serverUrl }).source;
      const using = fallback === "env" ? "SLOCK_DAEMON_TRACE_UPLOAD_URL"
        : fallback === "disabled" ? "nothing (uploads disabled)"
          : fallback === "none" ? "nothing (no receiver for this server)" : "the default receiver";
      logger.warn(`[Daemon] Ignoring the server's trace upload URL (${check.reason}); using ${using}`);
    }
  }

  /**
   * Bounded daily cleanup of Raft Computer's own migration data under
   * SLOCK_HOME (never agent workspaces). Several daemons may share one
   * SLOCK_HOME; every removal is idempotent.
   */
  private installDiskJanitor(): void {
    if (this.diskJanitor || process.env.SLOCK_DAEMON_DISK_JANITOR_DISABLED === "1") return;
    this.diskJanitor = scheduleRaftDiskJanitor({ pass: () => this.runDiskJanitorPass() });
  }

  private async runDiskJanitorPass(): Promise<void> {
    const startedAtMs = currentTimeMs();
    try {
      const result = await runRaftDiskJanitor({ slockHome: this.slockHome });
      for (const removal of result.backupsRemoved) {
        this.recordDaemonEvent("daemon.disk_janitor.backup_removed", {
          owner_agent_id: removal.ownerAgentId,
          backup_id: removal.backupId,
          backup_kind: removal.backupKind,
          age_days: removal.ageDays,
          freed_bytes: removal.freedBytes,
        });
      }
      // Failures never stop the pass (raftDiskJanitor.ts); each failed backup
      // is its own event so stuck backups are countable per agent.
      for (const failure of result.failures) {
        if (failure.kind === "migration_generation") continue;
        this.recordDaemonEvent("daemon.disk_janitor.backup_remove_failed", {
          owner_agent_id: failure.ownerAgentId,
          ...(failure.backupId ? { backup_id: failure.backupId } : {}),
          failure_kind: failure.kind,
          ...(failure.backupKind ? { backup_kind: failure.backupKind } : {}),
          ...(failure.ageDays !== undefined ? { age_days: failure.ageDays } : {}),
          error_code: failure.errorCode,
        }, "error");
      }
      // A fresh measurement after the sweep, so reports compare before/after.
      this.raftDiskFootprint = null;
      const footprint = await this.measureRaftDiskFootprintCached();
      // duration_ms keeps meaning the sweep and the footprint above.
      const durationMs = currentTimeMs() - startedAtMs;
      // #213 (observe-only): runtime CLI session data in the daemon user's
      // homes, its own bounded walk, daily only. Never throws.
      const runtimeHomes = await measureRuntimeHomesDiskFootprintForJanitor(() => ({
        env: ambientProcessEnv(),
        homeDir: os.homedir(),
        platform: process.platform,
        cwd: process.cwd(),
      }));
      this.recordDaemonEvent("daemon.disk_janitor.run", {
        outcome: "ok",
        migration_generations_cleaned: result.migrationGenerationsCleaned,
        migration_transport_keys_removed: result.migrationTransportKeysRemoved,
        migration_precopy_stagings_removed: result.migrationPrecopyStagingsRemoved,
        migration_freed_bytes: result.migrationFreedBytes,
        backups_removed: result.backupsRemoved.length,
        backups_freed_bytes: result.backupsFreedBytes,
        backups_failed: result.failures.filter((failure) => failure.kind !== "migration_generation").length,
        migration_generations_failed: result.failures.filter((failure) => failure.kind === "migration_generation").length,
        ...(result.failures[0] ? {
          first_error_code: result.failures[0].errorCode,
          first_failure_kind: result.failures[0].kind,
          ...(result.failures[0].ownerAgentId ? { first_failed_owner_agent_id: result.failures[0].ownerAgentId } : {}),
          ...(result.failures[0].backupId ? { first_failed_backup_id: result.failures[0].backupId } : {}),
          ...(result.failures[0].migrationId ? { first_failed_migration_id: result.failures[0].migrationId } : {}),
        } : {}),
        sweep_outcome: result.sweepOutcome,
        duration_ms: durationMs,
        ...footprint,
        ...runtimeHomes,
      });
    } catch (error) {
      this.recordDaemonEvent("daemon.disk_janitor.run", {
        outcome: "failed",
        error_class: errorClassOf(error),
        // errno code only (EACCES, ...): never the message, which names paths.
        error_code: fsErrorCode(error),
        duration_ms: currentTimeMs() - startedAtMs,
      }, "error");
    }
  }

  /** One bounded walk per hour at most, shared by every caller. */
  private measureRaftDiskFootprintCached(): Promise<RaftDiskFootprint> {
    const nowMs = currentTimeMs();
    if (this.raftDiskFootprint && nowMs - this.raftDiskFootprint.atMs < 60 * 60 * 1_000) {
      return this.raftDiskFootprint.value;
    }
    const value = measureRaftDiskFootprint(this.slockHome);
    this.raftDiskFootprint = { atMs: nowMs, value };
    value.catch(() => {
      if (this.raftDiskFootprint?.value === value) this.raftDiskFootprint = null;
    });
    return value;
  }

  start() {
    logger.info("[Slock Daemon] Starting...");
    applyDaemonConnectAttemptTimeout();
    void hostFacts();
    // The shared contract schemas stay lazy here (built on first use). Do not
    // warm them: the daemon parses only a handful, and building all of them
    // costs every runner ~38 MB of heap. Broken schemas are caught by
    // shared's lazySchema tests and the server's startup warm.
    // RFC 071: reload un-acked evidence; it is resent with its original identities.
    this.runtimeOutcomeOutbox.load();
    logger.info(`[Slock Daemon] ${SLOCK_HOME_ENV}=${this.slockHome}`);
    // isKimiNativeReady() reflects a native Kimi build already on disk (hashed off the start path; nothing when none).
    void verifyKimiNativeAtStartup();
    // #116: on a single-file Computer, isCursorSdkReady() reflects a pinned Cursor SDK already on disk
    // (every file hashed, off the start path); stale installs and other versions are removed. Downloads nothing.
    if (singleExecutableHost() === true) void verifyCursorSdkAtStartup();
    for (const legacy of listLegacyRaftStatePaths(this.slockHome)) {
      logger.warn(
        `[Slock Daemon] Legacy Slock state exists outside ${SLOCK_HOME_ENV}: ${legacy.path}. ` +
          `This daemon will use ${legacy.destination}; migrate manually if that ${legacy.description} should move with this installation.`,
      );
    }
    assertLegacyDaemonKeyNotAdoptedByComputer({
      slockHome: this.slockHome,
      apiKey: this.options.apiKey,
    });
    let lifecycleSpan: ActiveSpan | null = null;
    if (!this.machineLock) {
      // The trace sink only exists after the lock is taken, so the start time
      // is captured first and given to the span once the sink is ready.
      const startTimeMs = currentTimeMs();
      this.startedAtMs = startTimeMs;
      this.machineLock = acquireDaemonMachineLock({
        apiKey: this.options.apiKey,
        serverUrl: this.options.serverUrl,
        rootDir: this.resolveMachineStateRoot(),
        ownerProvenance: this.options.machineOwnerProvenance,
      });
      logger.info(`[Slock Daemon] Acquired machine lock: ${this.machineLock.lockDir}`);
      // Reconciler step 5: the runtime process ledger and the orphan sweep
      // start with the lock, never behind the local-trace switch: runtimes
      // spawn detached either way, and nothing else reaps a crashed
      // daemon's runtimes. Starts wait for the sweep.
      this.runtimeProcessLedgerService.start(this.machineLock.machineDir);
      // Log-only (`daemon.proxy.caller_check`): does a proxy caller belong to its token's launch?
      setAgentProxyCallerCheck(new ProxyCallerCheck({
        launchRoots: () => this.runtimeProcessLedgerService.proxyCallerLaunchRoots(),
        procJobs: () => this.procJobManager?.runningJobRoots() ?? [],
        record: (name, attrs, status) => this.recordDaemonEvent(name, attrs, status),
        now: () => this.appScheduleClock.now(),
      }));
      this.openRuntimeReadiness(this.machineLock.machineDir);
      // `raft proc` (#proj-raft-computer:#59): the jobs' ledger sits next to
      // the runtime ledger; jobs a previous daemon left running are adopted
      // (the sweep above skips them). Not on Windows in v1.
      if (daemonRunsProcJobs() && !this.procJobManager) {
        this.procJobManager = ProcJobManager.start({
          machineDir: this.machineLock.machineDir,
          trace: (name, attrs, status) => this.recordDaemonEvent(name, attrs, status),
          runtimeRoots: (agentId) => this.runtimeProcessLedgerService.runtimeProcessesForAgent(agentId),
          // S-8: a config the agent took but has not restarted into restricts a start too.
          takenCodexAccess: (agentId) => this.oarTakenCodexAccess?.(agentId) ?? null,
          // The owner's cap (`<Raft home>/computer/proc.json`), read at each start.
          memoryMaxBytes: () => readProcMemoryMaxBytes(this.slockHome),
          onMemoryLimit: (job) => {
            if (job.memoryMaxBytes) this.noticeProcJob({ kind: "memory_limit", agentId: job.agentId, name: job.name, memoryMaxBytes: job.memoryMaxBytes });
          },
          onOwnerStop: (job) => this.noticeProcJob({ kind: "owner_stop", agentId: job.agentId, name: job.name, stoppedBy: job.stoppedBy ?? null }),
          // The Computer page's list (machine:proc_jobs:snapshot) follows every change.
          onChange: () => this.scheduleProcJobsSnapshot(PROC_JOBS_SNAPSHOT_DEBOUNCE_MS),
          // #154: the agent's last job exited: a credential kept for its jobs goes.
          onJobExited: (agentId) => noteProcJobExited(agentId),
          // #166: what this daemon set on the agent's latest launch; a start
          // with a restart policy leaves those variables out of the spec.
          launchEnvLayer: (agentId) => agentLaunchEnvLayer(agentId),
          providerCredentialEnvNames: CLAUDE_CUSTOM_PROVIDER_HOST_ENV_KEYS,
          // #166: a job its policy starts again gets what the daemon sets on
          // the agent's runtime from what it holds now, never from the job's
          // spec file: the agent's latest launch layer (configured env vars,
          // provider credentials, runtime context; PATH stays the job's), its
          // identity, home, server and runtime, and the stable entry whose
          // `raft` reads the agent's current credential at each call.
          restartEnvironment: (agentId) => {
            const runtime = this.knownAgentRuntimes.get(agentId) ?? null;
            const layer = { ...(agentLaunchEnvLayer(agentId) ?? {}) };
            for (const name of Object.keys(layer)) if (name.toUpperCase() === "PATH") delete layer[name];
            return {
              env: {
                ...layer,
                [SLOCK_HOME_ENV]: this.slockHome,
                SLOCK_AGENT_ID: agentId,
                SLOCK_SERVER_URL: this.options.serverUrl,
                ...(runtime ? { [RAFT_CURRENT_RUNTIME_ENV]: runtime } : {}),
              },
              stableEntryDir: buildCliStableEntryDir(this.slockHome, agentId),
              runtime,
            };
          },
          onRestartGaveUp: (job) => this.noticeProcJob({
            kind: "restart_gave_up",
            agentId: job.agentId,
            name: job.name,
            restart: job.restart ?? "on-failure",
            restartCount: job.restartCount ?? 0,
            exitCode: job.exitCode,
            exitSignal: job.exitSignal,
            exitReason: job.exitReason ?? null,
            memoryMaxBytes: job.memoryMaxBytes ?? null,
          }),
          // #166: a due restart waits for the agent's next session: the
          // notice wakes the agent, and that launch runs it (agentLaunched).
          onRestartWaiting: (job) => this.noticeProcJob({
            kind: "restart_waiting",
            agentId: job.agentId,
            name: job.name,
            exitCode: job.exitCode,
            exitSignal: job.exitSignal,
            exitReason: job.exitReason ?? null,
            memoryMaxBytes: job.memoryMaxBytes ?? null,
          }),
        });
        this.runtimeProcessLedgerService.setProcJobPidFilter((pid) => this.procJobManager?.ownsPid(pid) ?? false);
        setAgentProcJobManager(this.procJobManager);
        // #166: the agent's launch layer is known now: restarts waiting for it run.
        const manager = this.procJobManager;
        this.stopProcLaunchListener?.();
        this.stopProcLaunchListener = onAgentLaunchEnvLayerNoted((agentId) => manager.agentLaunched(agentId));
      }
      this.installLocalTraceSink(this.machineLock.machineDir);
      this.installTraceBundleUploader(this.machineLock.machineDir);
      this.installDiskJanitor();
      this.processMemoryReporter = startProcessMemoryReporter({
        clock: this.appScheduleClock,
        trace: (attrs) => this.recordDaemonEvent("daemon.process.memory", attrs),
        context: () => ({
          process_instance_id: this.daemonInstanceId,
          ...this.runningAgentLoad(),
          ...serviceMemoryAttrs(this.options.serviceMemorySamplePath, this.appScheduleClock.now()),
          ...piSessionMemoryAttrs(this.appScheduleClock.now()),
        }),
        samplePath: this.options.processMemorySamplePath ?? null,
        onWriteError: (error) => logger.warn(`[Slock Daemon] Could not write the memory sample: ${String(error)}`),
      });
      lifecycleSpan = this.tracer.startSpan("daemon.lifecycle.start", {
        surface: "daemon",
        kind: "internal",
        startTimeMs,
        attrs: {
          machine_dir_present: true,
          local_trace_enabled: this.shouldEnableLocalTrace(),
        },
      });
      lifecycleSpan.addEvent("daemon.machine_lock.acquired", { machine_dir_present: true });
      lifecycleSpan.addEvent("daemon.system_ca_trust", systemCaTrustTraceAttrs());
      const reclaimed = this.machineLock.reclaimed;
      if (reclaimed) {
        this.recordDaemonEvent("daemon.machine_lock.reclaimed", {
          reason: reclaimed.reason,
          platform: reclaimed.platform,
          ...(reclaimed.identitySource ? { identity_source: reclaimed.identitySource } : {}),
        }, "ok", lifecycleSpan.context);
      }
      reportAllowedRuntimes((name, attrs) => this.recordDaemonEvent(name, attrs, "ok", lifecycleSpan?.context), (line) => logger.info(line));
    }
    this.upgradeDrain?.start();
    this.startClosedModelCatalogRefreshTimer();
    this.startVoiceSessionSweep();
    try {
      this.connection.connect();
    } catch (err) {
      this.stopClosedModelCatalogRefreshTimer();
      this.stopVoiceSessionSweep();
      this.upgradeDrain?.stop();
      lifecycleSpan?.end("error", { attrs: { error_class: errorClassOf(err) } });
      this.traceBundleUploader?.stop();
      this.traceBundleUploader = null;
      this.processMemoryReporter?.stop();
      this.processMemoryReporter = null;
      this.machineLock.release();
      this.machineLock = null;
      throw err;
    }
    lifecycleSpan?.end("ok");
  }

  async stop(options: DaemonStopOptions = {}) {
    const stopStartedAtMs = currentTimeMs();
    // Cancel any in-flight reconnect inbox revalidation so it never outlives shutdown.
    this.holdInboxesOnDisconnect();
    // Every login stopped, and OpenCode's sign-in server with them (its own watchdog is the backstop).
    await this.runtimeAuth.close();
    this.serverFeaturesRefresh.reset();
    // task #1268: a detection child must not outlive the daemon.
    this.abandonDetectionRound("stop");
    // #wg-agent-migration:#44: no cutover wait sends on a stopped daemon (a new instance's ready clears its holds).
    for (const moving of this.migrationSourceMoving.values()) if (moving.cutoverWait) clearTimeout(moving.cutoverWait);
    this.migrationSourceMoving.clear();
    this.migrationSourceUnsentReleases.clear();
    logger.info("[Slock Daemon] Shutting down...");
    const shutdownReason = this.resolveMachineShutdownReason();
    const span = this.tracer.startSpan("daemon.lifecycle.stop", {
      surface: "daemon",
      kind: "internal",
      attrs: {
        machine_lock_present: Boolean(this.machineLock),
        shutdown_reason: shutdownReason,
        // A run of short uptimes is a restart loop (signal-driven exits never
        // reach the Computer's crash budget, so nothing else surfaces it).
        stop_source: options.source ?? "unspecified",
        ...(options.signal ? { stop_signal: options.signal } : {}),
        ...(this.startedAtMs !== null ? { uptime_ms: currentTimeMs() - this.startedAtMs } : {}),
      },
    });
    this.localScheduleRuntime.stop();
    this.stopClosedModelCatalogRefreshTimer();
    this.stopVoiceSessionSweep();
    this.upgradeDrain?.stop();
    this.upgradePrefetch?.stop();
    this.invalidateLifecycleOriginReconcile();
    this.scopedAppStorageObserver?.stop();
    this.scopedAppStorageObserver = null;
    this.startFailureFlush.cancel();
    // No more periodic passes; the shutdown flush runs once the agents stopped.
    this.traceBundleUploader?.stopScheduling();
    this.processMemoryReporter?.stop();
    this.processMemoryReporter = null;
    this.diskJanitor?.stop();
    this.diskJanitor = null;
    this.credentialDiskWatch?.stop();
    this.credentialDiskWatch = null;
    this.runtimeReadiness?.close();
    this.runtimeReadiness = null;
    this.machineStatusReportsEnabled = false;
    if (this.diskStatusTimer !== null) clearTimeout(this.diskStatusTimer);
    this.diskStatusTimer = null;
    if (this.runtimeRedetectTimer !== null) clearTimeout(this.runtimeRedetectTimer);
    this.runtimeRedetectTimer = null;
    this.cancelRuntimeVersionRecheck();
    if (this.memoryStatusTimer !== null) clearTimeout(this.memoryStatusTimer);
    this.memoryStatusTimer = null;
    if (this.procJobsSnapshotTimer !== null) clearTimeout(this.procJobsSnapshotTimer);
    this.procJobsSnapshotTimer = null;
    if (this.workersSnapshotTimer !== null) clearTimeout(this.workersSnapshotTimer);
    this.workersSnapshotTimer = null;
    for (const timer of this.deviceSessionRetireFlushTimers) clearTimeout(timer);
    this.deviceSessionRetireFlushTimers.clear();
    try {
      // #154: no credential kept for a job outlives the daemon that could revoke it.
      endAllDormancy("shutdown");
      // Workers first, so each ends as `daemon_shutdown` rather than with its parent.
      this.voiceWorkers?.dispose();
      await this.workerHost?.stopAll();
      // A graceful stop stores every exit (closing the open-launch records) before the outbox stops.
      await this.agentHosts.stopAll();
      span.addEvent("daemon.agents.stopped");
    } finally {
      this.runtimeOutcomeOutbox.stop();
      // #185: not before this socket's ready. The server drops a
      // machine:shutdown that comes before it (it is off the pre-ready list),
      // and holding it is pointless: the disconnect right below ends the
      // socket. The server sees the close instead.
      if (this.connection.readySent) {
        const lifecycleAcks = this.options.getComputerLifecycleAcks?.()
          .filter((ack) => ack.phase === "shutdown");
        this.connection.send({
          type: "machine:shutdown",
          reason: shutdownReason,
          ...(lifecycleAcks && lifecycleAcks.length > 0 ? { lifecycleAcks } : {}),
        });
        span.addEvent("daemon.connection.shutdown_notice_sent", {
          outcome: "sent",
          shutdown_reason: shutdownReason,
        });
      } else {
        span.addEvent("daemon.connection.shutdown_notice_sent", {
          outcome: "skipped",
          reason: this.connection.connected ? "before_ready" : "not_connected",
          shutdown_reason: shutdownReason,
        });
      }
      this.connection.disconnect();
      span.addEvent("daemon.connection.disconnect_requested");
      this.scopeAttestationSocket.connectionClosed();
      releaseScopeAttestationSocket(this.scopeAttestationSocket);
      // The runtime process ledger is written in the machine dir: its last
      // updates land before the stop resolves and the lock is released.
      await this.runtimeProcessLedgerService.settle();
      await this.closeProcJobs();
      setAgentProxyCallerCheck(null);
      this.uninstallRunnerCredentialRenewer?.();
      this.uninstallRunnerCredentialRenewer = null;
      this.uninstallDormantLaunches?.();
      this.uninstallDormantLaunches = null;
      // In the machine dir like the ledger: before the lock goes.
      await this.flushTelemetryOnStop(options.source, stopStartedAtMs);
      this.machineLock?.release();
      if (this.machineLock) span.addEvent("daemon.machine_lock.released");
      this.machineLock = null;
      span.end("ok");
    }
  }

  /**
   * Best effort, bounded: what this run recorded, including its agents' stop,
   * leaves now rather than at the next start. Runs after the agents stopped,
   * so a slow upload never delays their SIGTERM, and within what is left of
   * the stop budget (`stopFlushBudgetMs`), so the runner still exits before
   * the Computer's SIGKILL. Not on a revoked machine key: that key cannot
   * authorize an upload. Always stops the uploader.
   */
  private async flushTelemetryOnStop(source: DaemonStopSource | undefined, stopStartedAtMs: number): Promise<void> {
    const uploader = this.traceBundleUploader;
    this.traceBundleUploader = null;
    if (!uploader) return;
    this.startFailureFlush.cancel();
    try {
      if (source === "machine_key_revoked") return;
      const budgetMs = stopFlushBudgetMs(currentTimeMs() - stopStartedAtMs);
      const flush = budgetMs > 0
        ? await flushWithinBound(() => uploader.flushNow("daemon_stop"), budgetMs)
        : "no_time";
      if (flush !== "done") this.recordDaemonEvent("daemon.bundle.flush.stop_incomplete", { flush_outcome: flush }, "error");
    } finally {
      uploader.stop();
    }
  }

  private resolveMachineShutdownReason(): MachineShutdownReason {
    return this.computerVersion ? "computer_stop" : "daemon_stop";
  }

  get connected(): boolean {
    return this.connection.connected;
  }

  getRunningAgentIds(): string[] {
    return this.agentHosts.getRunningAgentIds();
  }

  /**
   * The Computer runner bounds its `stop({ source: "machine_key_revoked" })`
   * and exits 77 when it ends or the bound passes; it records how here, just
   * before the exit (the local trace sink writes synchronously).
   */
  recordMachineKeyRevokedStop(trace: MachineKeyRevokedStopTrace): void {
    this.recordDaemonEvent("daemon.machine_key.revoked_stop", {
      reason: trace.reason,
      outcome: trace.outcome,
      agent_count: trace.agentCount,
      remaining_agent_count: trace.remainingAgentCount,
      duration_ms: trace.durationMs,
      deadline_ms: trace.deadlineMs,
    }, trace.outcome === "stopped" ? "ok" : "error");
  }

  // Records a point in time fact as a trace event. The event attaches to the
  // given parent, or to the span that is active right now.
  /**
   * Send the Computer's device session retire outcome, if one waits. The
   * retire runs ~20 s after the service starts (after this runner's first
   * ready, usually) and may retry 10 min later, so this runs at every ready
   * and, once per process, a minute and 11 minutes after the first.
   */
  private flushComputerDeviceSessionRetire(): void {
    const collect = this.options.collectComputerDeviceSessionRetire;
    if (!collect) return;
    const flush = (): void => {
      void collect()
        .then((report) => {
          if (!report) return;
          this.recordDaemonEvent("daemon.computer.device_session_retire", {
            reason: report.reason,
            deleted: report.deleted,
            keys_tried: report.keysTried,
            attempt: report.attempt,
            ...(report.httpStatus !== undefined ? { http_status: report.httpStatus } : {}),
            ...(report.logout !== undefined ? { logout: report.logout } : {}),
          }, report.deleted ? "ok" : "error");
        })
        .catch(() => { /* best effort: the next start reports again */ });
    };
    flush();
    if (this.deviceSessionRetireLateFlushesScheduled) return;
    this.deviceSessionRetireLateFlushesScheduled = true;
    for (const delayMs of DEVICE_SESSION_RETIRE_LATE_FLUSHES_MS) {
      const timer = setTimeout(() => {
        this.deviceSessionRetireFlushTimers.delete(timer);
        flush();
      }, delayMs);
      timer.unref?.();
      this.deviceSessionRetireFlushTimers.add(timer);
    }
  }

  /** Send the machine-lock conflicts other runners of this Computer exited on. */
  private flushComputerMachineLockConflicts(): void {
    const collect = this.options.collectComputerMachineLockConflicts;
    if (!collect) return;
    void collect()
      .then((conflicts) => {
        for (const conflict of conflicts) {
          this.recordDaemonEvent("daemon.machine_lock.conflict", {
            platform: process.platform,
            lock_age_days: conflict.lockAgeDays,
            ...(conflict.ownerStartReadable !== null ? { owner_start_readable: conflict.ownerStartReadable } : {}),
          }, "error");
        }
      })
      .catch(() => { /* best effort: claimed reports are gone, unclaimed ones go at the next ready */ });
  }

  /** Send the Computer's undelivered upgrade steps as trace events, then ack them. */
  private flushComputerUpgradeSteps(relayedInReady: boolean): Promise<void> {
    const collect = this.options.collectComputerUpgradeSteps;
    if (!collect) return Promise.resolve();
    this.computerUpgradeStepFlush = this.computerUpgradeStepFlush
      .then(async () => {
        const { events, ack } = await collect({ relayedInReady });
        for (const event of events) this.recordComputerUpgradeStep(event);
        await ack();
      })
      .catch((err) => {
        this.recordConnectLifecycleError("computer_upgrade_steps", "step_flush_threw", err);
      });
    return this.computerUpgradeStepFlush;
  }

  private recordComputerUpgradeStep(event: ComputerUpgradeStepTrace): void {
    this.recordDaemonEvent("daemon.computer_upgrade.step", {
      request_id: event.requestId,
      step: event.step,
      outcome: event.outcome,
      // When it happened; the event's own time is when it was reported.
      ...(Number.isFinite(event.atMs) ? { at_ms: event.atMs } : {}),
      delivered_late_ms: event.deliveredLateMs,
      after_deadline: event.afterDeadline,
      ...(event.sinceStep !== undefined ? { since_step: event.sinceStep } : {}),
      ...(event.sinceStepMs !== undefined ? { since_step_ms: event.sinceStepMs } : {}),
      ...(event.waitedFor !== undefined ? { waited_for: event.waitedFor } : {}),
      ...(event.notQuiet !== undefined ? { not_quiet: event.notQuiet } : {}),
      ...(event.runners !== undefined ? { runners: event.runners } : {}),
      ...(event.fromVersion !== undefined ? { from_version: event.fromVersion } : {}),
      ...(event.targetVersion !== undefined ? { target_version: event.targetVersion } : {}),
      ...(event.durationMs !== undefined ? { duration_ms: event.durationMs } : {}),
      ...(event.errorCode !== undefined ? { error_code: event.errorCode } : {}),
      ...(event.reason !== undefined ? { reason: event.reason } : {}),
      ...(event.supervisor !== undefined ? { supervisor: event.supervisor } : {}),
      ...(event.killMode !== undefined ? { kill_mode: event.killMode } : {}),
      ...(event.channel !== undefined ? { channel: event.channel } : {}),
      ...(event.installerChannel !== undefined ? { installer_channel: event.installerChannel } : {}),
      ...(event.bytes !== undefined ? { bytes: event.bytes } : {}),
      ...(event.version !== undefined ? { version: event.version } : {}),
      ...(event.phase !== undefined ? { phase: event.phase } : {}),
      ...(event.via !== undefined ? { via: event.via } : {}),
      ...(event.diagnostic !== undefined ? { diagnostic: event.diagnostic } : {}),
      ...(event.startFailure !== undefined ? { start_failure: event.startFailure } : {}),
      ...(event.startExitCode !== undefined ? { start_exit_code: event.startExitCode } : {}),
      ...(event.installerVersion !== undefined ? { installer_version: event.installerVersion } : {}),
      ...(event.receiptOutcome !== undefined ? { receipt_outcome: event.receiptOutcome } : {}),
      ...(event.installerPhasesMs !== undefined ? { installer_phases_ms: event.installerPhasesMs } : {}),
      ...(event.installerRequestCode !== undefined ? { installer_request_code: event.installerRequestCode } : {}),
      ...(event.engineDiagnostic !== undefined ? { engine_diagnostic: event.engineDiagnostic } : {}),
      ...(event.enginePhase !== undefined ? { engine_phase: event.enginePhase } : {}),
      ...(event.engineOutcome !== undefined ? { engine_outcome: event.engineOutcome } : {}),
      ...(event.engineReason !== undefined ? { engine_reason: event.engineReason } : {}),
      ...(event.lastStartSlot !== undefined ? { last_start_slot: event.lastStartSlot } : {}),
      ...(event.lastStartVersion !== undefined ? { last_start_version: event.lastStartVersion } : {}),
      ...(event.lastStartSucceeded !== undefined ? { last_start_succeeded: event.lastStartSucceeded } : {}),
      ...(event.lastStartFailure !== undefined ? { last_start_failure: event.lastStartFailure } : {}),
      ...(event.lastStartExitCode !== undefined ? { last_start_exit_code: event.lastStartExitCode } : {}),
      ...(event.afterReceipt !== undefined ? { after_receipt: event.afterReceipt } : {}),
    }, event.outcome === "failed" ? "error" : "ok");
  }

  /**
   * `computer:upgrade:done ok:false` for a remote upgrade the Computer's
   * control handler reports as failed.
   *
   * task #917: an upgrade that never reached the installer (a supervisor that
   * cannot be upgraded in place, a busy service, an unreachable seam) has no
   * reconnect to read back from. Settle it now. Only the supervisor refusals
   * also write a disk receipt (recordRemoteUpgradeRefusal) that the next
   * `ready` relays if this message is lost; a busy or unreachable seam leaves
   * no receipt, so a lost message there waits out the request deadline. An
   * installer that gave up without stopping the service
   * (UPGRADE_INSTALLER_FAILED) is settled the same way. So is an `unresolved`
   * receipt the Computer relays while it keeps watching for the final one
   * (`reportUpgradeReceipt`): the Server records it without settling.
   */
  private sendComputerUpgradeFailure(requestId: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    const sent = this.connection.connected;
    this.connection.send({
      type: "computer:upgrade:done",
      requestId,
      ok: false,
      code: computerControlFailureCode(message),
      reason: message.replace(/[\u0000-\u001f\u007f]+/gu, " ").slice(0, 2048),
      // An installer receipt relayed by the Computer: its outcome and codes as fixed fields.
      ...computerUpgradeInstallerReportOfError(err),
      // #140: with code upgrade_already_running, the request whose installer runs.
      ...computerUpgradeAlreadyRunningOfError(err),
    });
    this.recordComputerUpgradeReported(requestId, "upgrade_done", sent);
    void this.flushComputerUpgradeSteps(false);
    // The installer may have just left an operation it could not recover.
    void this.reportComputerInstallerRepairHintChange();
  }

  /** The upgrade's terminal frame reached the socket: the last step this side can see. */
  private recordComputerUpgradeReported(requestId: string, via: string, sent: boolean): void {
    this.recordComputerUpgradeStep({
      requestId,
      step: "reported",
      outcome: sent ? "ok" : "failed",
      atMs: Date.now(),
      deliveredLateMs: 0,
      afterDeadline: false,
      via,
      ...(sent ? {} : { errorCode: "socket_not_connected" }),
    });
  }

  /**
   * One watch per process: a restored (rolled-back) service connects before the
   * installer writes its receipt, so report the receipt when it appears.
   */
  private startComputerUpgradeOutcomeWatch(): void {
    const watch = this.options.watchComputerUpgradeOutcome;
    if (!watch || this.computerUpgradeOutcomeWatch) return;
    this.computerUpgradeOutcomeWatch = Promise.resolve()
      .then(() => watch())
      .then((failure) => {
        if (!failure) return;
        // A successful upgrade's receipt came after this version's `ready`:
        // send its steps now, not at the next reconnect (once; the flush
        // acknowledges each step, so a later one sends nothing again). That
        // flush removes the finished log, so the next reconnect's `reported`
        // (via ready) never comes: this one says the success reached a
        // connected runner.
        if ("succeeded" in failure) {
          this.recordComputerUpgradeReported(failure.requestId, "late_receipt", this.connection.connected);
          return this.flushComputerUpgradeSteps(false);
        }
        const sent = this.connection.connected;
        if (sent) {
          this.connection.send({
            type: "computer:upgrade:done",
            requestId: failure.requestId,
            ok: false,
            code: failure.outcome === "rolled_back" ? "upgrade_rolled_back" : "upgrade_installer_failed",
            reason: failure.reason.replace(/[\u0000-\u001f\u007f]+/gu, " ").slice(0, 2048),
            // The receipt's own outcome and codes as fixed fields (validated; absent when malformed).
            ...parseComputerUpgradeInstallerReport({
              installerOutcome: failure.outcome,
              installerCode: failure.code,
              installerDiagnosticCode: failure.diagnosticCode,
            }),
          });
        }
        this.recordComputerUpgradeReported(failure.requestId, "late_receipt", sent);
        return this.flushComputerUpgradeSteps(false);
      })
      .catch((err) => {
        this.recordConnectLifecycleError("computer_upgrade_outcome_watch", "watch_threw", err);
      });
  }

  private recordDaemonEvent(
    name: string,
    attrs?: Record<string, unknown>,
    status: TraceStatus = "ok",
    parent?: TraceContext | null,
  ): void {
    this.tracer.emitEvent(name, {
      parent: parent ?? getActiveTraceContext(),
      surface: "daemon",
      attrs: { ...attrs, status },
    });
  }

  // Error-system boundary: the handleConnect/emitReady lifecycle hooks are
  // best-effort by design — a failed hook must never suppress the ready
  // report — but the failure's bounded identity still exits through a span
  // (closed site/reason + error_class), never only the logger.
  private recordConnectLifecycleError(site: string, reason: string, error: unknown): void {
    this.recordDaemonEvent("daemon.connect.lifecycle_error", {
      site,
      outcome: "error",
      reason,
      error_class: errorClassOf(error),
    }, "error");
  }

  private getMigrationTransportReady(): AgentMigrationTransportReady {
    return { ...this.getMigrationTransportReadyBase(), activeLeases: this.activeMigrationTransferLeases() };
  }

  /** Resumable transfer runs alive in this process; a restart empties this. */
  private activeMigrationTransferLeases(): NonNullable<AgentMigrationTransportReady["activeLeases"]> {
    const leases = new Map<string, NonNullable<AgentMigrationTransportReady["activeLeases"]>[number]>();
    for (const run of this.migrationTransferRuns.values()) {
      if (!run.lease.transportGeneration || run.controller.signal.aborted) continue;
      const entry = {
        migrationId: run.lease.migrationId,
        transportGeneration: run.lease.transportGeneration,
        role: run.lease.role,
      };
      leases.set(`${entry.migrationId}:${entry.transportGeneration}:${entry.role}`, entry);
    }
    return [...leases.values()];
  }

  private getMigrationTransportReadyBase(): AgentMigrationTransportReady {
    const transferLease = this.getActiveMigrationTransferLease();
    const capabilities = [...DAEMON_MIGRATION_TRANSPORT_CAPABILITIES];
    if (transferLease) {
      return {
        provisioned: true,
        endpoint: null,
        leaseSource: "server",
        provider: transferLease.provider,
        role: transferLease.role,
        transferKind: transferLease.transferKind,
        expiresAt: transferLease.expiresAt,
        maxBytes: transferLease.maxBytes,
        capabilities,
        observedAt: currentDate().toISOString(),
      };
    }

    return {
      provisioned: false,
      endpoint: null,
      leaseSource: null,
      capabilities,
      observedAt: currentDate().toISOString(),
    };
  }

  private getActiveMigrationTransferLease(): AgentMigrationTransportLeaseMessage | null {
    const lease = this.migrationTransferLease;
    if (!lease) return null;
    const expiresAtMs = Date.parse(lease.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= currentTimeMs()) return null;
    return lease;
  }

  private validateMigrationTransferLease(lease: AgentMigrationTransportLeaseMessage): void {
    if (!lease.agentId.trim()) throw new Error("migration transfer lease agent id is required");
    if (!lease.migrationId.trim()) throw new Error("migration transfer lease migration id is required");
    if (!/^mig_[A-Za-z0-9_-]{22}$/.test(lease.migrationRef)) throw new Error("migration transfer lease migrationRef is invalid");
    if (!lease.migrationGeneration.trim()) throw new Error("migration transfer lease migrationGeneration is required");
    if (!lease.sessionId.trim()) throw new Error("migration transfer lease session id is required");
    if (lease.provider !== "object_store") throw new Error(`unsupported migration transfer provider: ${lease.provider}`);
    if (lease.leaseSource !== "server") throw new Error(`unsupported migration transfer lease source: ${lease.leaseSource}`);
    if (lease.role !== "source" && lease.role !== "target") throw new Error(`unsupported migration transfer role: ${lease.role}`);
    if (lease.transferKind !== "upload" && lease.transferKind !== "download") {
      throw new Error(`unsupported migration transfer kind: ${lease.transferKind}`);
    }
    if (!lease.bearerToken.trim()) throw new Error("migration transfer lease bearer token is required");
    const expiresAtMs = Date.parse(lease.expiresAt);
    if (!lease.expiresAt.trim() || !Number.isFinite(expiresAtMs) || expiresAtMs <= currentTimeMs()) {
      throw new Error("migration transfer lease expiresAt must be a future timestamp");
    }
    if (!Number.isInteger(lease.maxBytes) || lease.maxBytes <= 0) {
      throw new Error("migration transfer lease maxBytes must be a positive integer");
    }
    if (
      !lease.controlUrl.trim()
      || !lease.leaseId.trim()
      || !lease.transportGeneration.trim()
      || !lease.sourceMachineId.trim()
      || !lease.targetMachineId.trim()
      || !Number.isSafeInteger(lease.expectedMigrationRevision)
    ) {
      throw new Error("MIGRATION_TRANSFER_LEASE_INVALID");
    }
    // A scheme this daemon does not know is refused rather than sent plaintext.
    if (
      lease.bundleEncryption !== undefined
      && (
        !lease.bundleEncryption
        || typeof lease.bundleEncryption !== "object"
        || lease.bundleEncryption.scheme !== AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME
      )
    ) {
      throw new Error("MIGRATION_TRANSFER_LEASE_INVALID");
    }
  }

  /** The phase-2 switch (DAEMON_REQUIRES_MIGRATION_BUNDLE_ENCRYPTION); options only in tests. */
  private migrationBundleEncryptionRequired(): boolean {
    return this.options.requireMigrationBundleEncryption ?? DAEMON_REQUIRES_MIGRATION_BUNDLE_ENCRYPTION;
  }

  /**
   * Phase 2 (§6.2): a plaintext lease or manifest fails with
   * MIGRATION_BUNDLE_ENCRYPTION_REQUIRED, decided here alone. The lease's word
   * about the other Computer only picks the log line's wording and the trace
   * attribute; it never lets a plaintext migration through.
   */
  private refusePlaintextMigration(lease: AgentMigrationTransportLeaseMessage, what: "lease" | "manifest"): Error {
    const peer = lease.peerAcceptsBundleEncryption;
    logger.warn(
      `[Daemon] Migration ${lease.migrationRef}: refused a plaintext ${what}; this Computer requires an encrypted bundle`
      + (peer === false ? " (the other Computer needs a Raft update)" : ""),
    );
    this.recordDaemonEvent("daemon.migration_transport.resumable", {
      ...migrationTraceIdentityAttrs(lease, "transfer"),
      outcome: "plaintext_refused",
      bundle_encryption: "none",
      ...(typeof peer === "boolean" ? { peer_accepts_bundle_encryption: peer } : {}),
    }, "error");
    return new Error("MIGRATION_BUNDLE_ENCRYPTION_REQUIRED");
  }

  private handleMigrationTransportLease(lease: AgentMigrationTransportLeaseMessage): void {
    const span = this.tracer.startSpan("daemon.migration_transport.lease", {
      surface: "daemon",
      kind: "internal",
    });
    try {
      const outcomeAttrs = this.applyMigrationTransferLease(lease, span.context);
      span.end("ok", { attrs: outcomeAttrs });
    } catch (err) {
      logger.error("[Slock Daemon] Failed to apply migration transport lease", err);
      span.end("error", {
        attrs: {
          outcome: "failed",
          lease_present: true,
          error_class: errorClassOf(err),
        },
      });
    }
  }

  // Applies the lease and returns the trace attrs that describe the outcome.
  private applyMigrationTransferLease(
    lease: AgentMigrationTransportLeaseMessage,
    leaseSpan: TraceContext,
  ): Record<string, unknown> {
    this.validateMigrationTransferLease(lease);
    if (
      this.migrationTransferLease?.agentId === lease.agentId
      && this.migrationTransferLease?.migrationId === lease.migrationId
      && this.migrationTransferLease?.migrationGeneration === lease.migrationGeneration
      && this.migrationTransferLease?.sessionId === lease.sessionId
      && this.migrationTransferLease?.role === lease.role
    ) {
      this.migrationTransferLease = lease;
      this.emitReadyIfConnected();
      this.startMigrationTransferRun(lease, leaseSpan);
      return {
        ...migrationTraceIdentityAttrs(lease, "lease"),
        outcome: "unchanged",
        agent_id_present: true,
        migration_id_present: true,
        session_id_present: true,
        migration_generation: lease.migrationGeneration,
        provider: lease.provider,
        role: lease.role,
        transfer_kind: lease.transferKind,
      };
    }

    this.migrationTransferLease = lease;
    this.emitReadyIfConnected();
    this.startMigrationTransferRun(lease, leaseSpan);
    return {
      ...migrationTraceIdentityAttrs(lease, "lease"),
      outcome: "applied",
      agent_id_present: true,
      migration_id_present: true,
      session_id_present: true,
      migration_generation: lease.migrationGeneration,
      provider: lease.provider,
      role: lease.role,
      transfer_kind: lease.transferKind,
      bearer_token_present: Boolean(lease.bearerToken),
    };
  }

  private startMigrationTransferRun(lease: AgentMigrationTransportLeaseMessage, leaseSpan: TraceContext): void {
    const key = [
      lease.agentId,
      lease.migrationId,
      lease.migrationGeneration,
      lease.sessionId,
      lease.role,
      lease.transportGeneration,
    ].join(":");
    if (this.migrationTransferRuns.has(key)) return;
    const controller = new AbortController();
    const run: MigrationTransferRunState = {
      lease,
      controller,
      promise: Promise.resolve(),
      workspacePlacementStarted: false,
      workspacePlaced: false,
      flipCommitted: false,
    };
    // The transfer runs longer than the lease message that started it, so it
    // gets its own span. Stage events inside the transfer attach to it.
    const span = this.tracer.startSpan("daemon.migration_transport.transfer", {
      parent: leaseSpan,
      surface: "daemon",
      kind: "internal",
      attrs: {
        ...migrationTraceIdentityAttrs(lease, "transfer"),
        ...(lease.role === "target" ? { download_concurrency: MIGRATION_TARGET_CHUNK_DOWNLOAD_CONCURRENCY } : {}),
      },
    });
    const promise = runWithActiveSpan(span, () => this.runMigrationTransferLease(lease, run))
      .then(() => {
        span.end("ok");
      })
      .catch(async (err: unknown) => {
        if (controller.signal.aborted) {
          span.end("cancelled", { attrs: { outcome: "canceled" } });
          this.recordDaemonEvent("daemon.migration_transport.object_store", {
            ...migrationTraceIdentityAttrs(lease, "transfer"),
            outcome: "canceled",
          }, "ok", span.context);
          return;
        }
        span.end("error", { attrs: { outcome: "failed", error_class: errorClassOf(err) } });
        logger.error("[Slock Daemon] Migration object-store transfer failed", err);
        this.recordDaemonEvent("daemon.migration_transport.object_store", {
          ...migrationTraceIdentityAttrs(lease, "transfer"),
          outcome: "failed",
          agent_id_present: Boolean(lease.agentId),
          migration_id_present: Boolean(lease.migrationId),
          session_id_present: Boolean(lease.sessionId),
          error_class: errorClassOf(err),
          ...migrationObjectStoreFailureTraceAttrs(err),
        }, "error", span.context);
        try {
          await this.reportMigrationTransportLost(lease, err);
          if (lease.role === "target" && lease.bundleEncryption) {
            // Only once the report landed: the Server then fails the migration
            // and never re-issues this generation, so the key has nothing left
            // to open. An undelivered report leaves the migration active, and
            // a reconnect re-issues the same generation (reissue_target_lease),
            // which needs this key; the janitor removes it if that never comes.
            await removeAgentMigrationTargetKey(
              agentMigrationTransportKeyPath(this.slockHome, lease.migrationId, lease.transportGeneration),
            ).catch(() => undefined);
          }
        } catch (reportErr) {
          logger.error("[Slock Daemon] Failed to report migration transport loss", reportErr);
          this.recordDaemonEvent("daemon.migration_transport.object_store", {
            ...migrationTraceIdentityAttrs(lease, "transport_lost_report"),
            outcome: "transport_lost_report_failed",
            migration_id_present: Boolean(lease.migrationId),
            error_class: errorClassOf(reportErr),
          }, "error", span.context);
        }
      })
      .finally(() => {
        if (this.migrationTransferRuns.get(key) === run) this.migrationTransferRuns.delete(key);
      });
    run.promise = promise;
    this.migrationTransferRuns.set(key, run);
    void promise;
  }

  private async runMigrationTransferLease(
    lease: AgentMigrationTransportLeaseMessage,
    run: MigrationTransferRunState,
  ): Promise<void> {
    // Before anything else: a source refused here has not stopped its agent.
    if (!lease.bundleEncryption && this.migrationBundleEncryptionRequired()) {
      throw this.refusePlaintextMigration(lease, "lease");
    }
    if (lease.role === "source") {
      let uploaded = false;
      try {
        await this.uploadResumableMigrationBundle(lease, run.controller.signal);
        uploaded = true;
      } finally {
        this.endMigrationSourceRun(lease, uploaded);
      }
      return;
    }
    await this.downloadAndCommitResumableMigrationBundle(lease, run);
  }

  private migrationResumableControlUrl(
    lease: AgentMigrationTransportLeaseMessage,
    suffix: string,
  ): URL {
    // These requests carry the machine key: an absolute controlUrl on another
    // origin would send it there, so only this Computer's own server is used.
    const resolved = new URL(lease.controlUrl, this.options.serverUrl);
    if (resolved.origin !== new URL(this.options.serverUrl).origin) {
      throw new Error("MIGRATION_CONTROL_URL_CROSS_ORIGIN");
    }
    const base = resolved.toString().replace(/\/$/, "");
    return new URL(`${base}${suffix}`, this.options.serverUrl);
  }

  private migrationResumableControlHeaders(lease: AgentMigrationTransportLeaseMessage): Record<string, string> {
    return {
      ...this.internalComputerHeaders(),
      "X-Raft-Migration-Token": lease.bearerToken,
    };
  }

  /**
   * Throttled, fire-and-forget bundle-build progress for the server. Reports
   * never overlap and never fail the migration; a server without the endpoint
   * (404) disables reporting for this run. A report skipped by the throttle is
   * sent once the interval ends, so the latest counts are not lost before a
   * long quiet stretch.
   *
   * A user-ignore receipt rides the reports until one gets a non-5xx answer, and only to
   * a Server that advertises SERVER_CAPABILITY_MIGRATION_USER_IGNORE_RECEIPT_V1
   * (read per report; an older Server's strict schema rejects the field). For
   * such a Server the first report goes out at once, so the receipt does not
   * wait out the interval; any other Server gets exactly the old reports.
   */
  private createMigrationSourceProgressReporter(
    lease: AgentMigrationTransportLeaseMessage,
    signal: AbortSignal,
    userIgnoreReceipt: AgentMigrationUserIgnoreAdditionsReceipt | null = null,
  ): (progress: AgentMigrationExportProgress) => void {
    let unsentReceipt = userIgnoreReceipt;
    let lastSentAt = currentDate().getTime();
    let inFlight = false;
    let disabled = false;
    let pending: AgentMigrationExportProgress | null = null;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const clearFlush = () => {
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = null;
    };
    signal.addEventListener("abort", clearFlush, { once: true });
    const send = (progress: AgentMigrationExportProgress) => {
      lastSentAt = currentDate().getTime();
      pending = null;
      clearFlush();
      inFlight = true;
      const receipt = unsentReceipt && this.serverAcceptsMigrationUserIgnoreReceipt() ? unsentReceipt : null;
      void daemonFetch(this.migrationResumableControlUrl(lease, "/source-progress"), {
        method: "POST",
        headers: {
          ...this.migrationResumableControlHeaders(lease),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          migrationGeneration: lease.transportGeneration,
          ...progress,
          ...(receipt ? { userIgnoreAdditions: receipt } : {}),
        }),
        signal,
      }).then((response) => {
        // refusal-ok: the route's only 404 is migration_missing (final), so any
        // 404 ends this run's reports. A Server older than the route answers
        // 401 auth_policy_unregistered_path, which keeps reporting: one
        // ignored request per interval, harmless.
        if (response.status === 404) disabled = true;
        // Any answer but a 5xx settles it; a Server that refuses the body must
        // not cost the run its progress reports. Network errors and 5xx retry.
        if (receipt && response.status < 500) {
          unsentReceipt = null;
          if (!response.ok) {
            this.recordDaemonEvent("daemon.migration_transport.user_ignore", {
              ...migrationTraceIdentityAttrs(lease, "user_ignore"),
              outcome: "receipt_refused",
              http_status: response.status,
              written_count: receipt.written,
              already_present_count: receipt.alreadyPresent,
              rejected_count: receipt.rejected.length,
            }, "error");
          }
        }
      }, () => undefined).finally(() => {
        inFlight = false;
      });
    };
    const report = (progress: AgentMigrationExportProgress) => {
      if (disabled || signal.aborted) return;
      const waitMs = lastSentAt + MIGRATION_SOURCE_PROGRESS_INTERVAL_MS - currentDate().getTime();
      if (inFlight || waitMs > 0) {
        pending = progress;
        if (!flushTimer) {
          flushTimer = setTimeout(() => {
            flushTimer = null;
            if (pending) report(pending);
          }, Math.max(waitMs, 1_000));
          flushTimer.unref?.();
        }
        return;
      }
      send(progress);
    };
    if (unsentReceipt && this.serverAcceptsMigrationUserIgnoreReceipt()) {
      send({ phase: "scanning", files: 0, bytes: 0 });
    }
    return report;
  }

  private async uploadResumableMigrationBundle(
    lease: AgentMigrationTransportLeaseMessage,
    signal: AbortSignal,
  ): Promise<void> {
    if (lease.transferKind !== "upload") throw new Error("MIGRATION_RESUMABLE_SOURCE_LEASE_INVALID");
    signal.throwIfAborted();
    const launchId = this.agentHosts.getAgentLaunchId(lease.agentId) ?? "none";
    const sessionId = this.agentHosts.getAgentSessionId(lease.agentId) ?? "none";
    const workspacePath = path.join(this.agentsDataDir, lease.agentId);
    // Two-pass move: /precopy/begin is the first step on the lease (the
    // Server ends a pass 1 not begun within the ordinary prep window). A
    // result here already means single pass (closed, not offered, restarted).
    const precopyDeps = migrationSourceRunsPrecopy(this.serverAcceptsMigrationPrecopy(), lease)
      ? this.migrationSourcePrecopyDeps(lease, workspacePath)
      : null;
    let precopy: AgentMigrationPrecopyResult | null = null;
    // Phase 0 (#wg-agent-migration:#32), measuring only: the size check's
    // listing goes to the generation's state directory, outside the workspace,
    // and is removed when this run ends (with the generation otherwise).
    const phase0ChangeListingPath = migrationSummaryMayReportPhase0Measure(this.serverAcceptsMigrationPhase0Measure(), lease)
      ? path.join(agentMigrationGenerationRootPath(this.slockHome, lease.migrationId, lease.transportGeneration), AGENT_MIGRATION_CHANGE_LISTING_FILE)
      : undefined;
    let phase0Measure: AgentMigrationPhase0MeasureStart | undefined;
    let sealer: AgentMigrationBundleSealer | null = null;
    let precopyDelta: AgentMigrationPrecopyDeltaPlanner | null = null;
    try {
      if (precopyDeps) precopy = await beginAgentMigrationPrecopy(precopyDeps, signal);
      // Before the export reads the ignore files (and before the size check
      // below), so it applies the new lines.
      const userIgnoreReceipt = await this.writeMigrationUserIgnoreAdditions(lease, workspacePath);
      signal.throwIfAborted();
      // A move that cannot fit fails here, while the agent still runs, instead of
      // after the stop and a long pack. Same error and wire format as the checks
      // while packing (the largest paths for the "leave out" choice included).
      phase0Measure = await this.checkMigrationWorkspaceMayFit(lease, workspacePath, signal, phase0ChangeListingPath);
      // Pass 1 (§C2): after the size check, before the drain, with the agent
      // running and its messages delivered. It never fails the move; given
      // up, the move is single pass.
      if (precopyDeps && !precopy) precopy = await runAgentMigrationPrecopyPass1(precopyDeps, signal);
      // Encrypted generation: the target's public key comes first, while the
      // agent still runs; a target that never posts one, or a key that cannot
      // be wrapped to, fails the move here with the agent untouched. Pass 2
      // gets its own DK and runSalt (§00.6 (2)), to the same target key.
      sealer = lease.bundleEncryption ? await this.createMigrationBundleSealer(lease, signal) : null;
      // Pass 2 of a two-pass move whose target staged pass 1 is a delta of
      // it, with every file hashed after the stop (§00.6 (1)). Its planner
      // opens here, before the stop: it reads pass 1's whole manifest and
      // checks that the deletion list cannot outgrow what the target takes
      // (Archer, #17755 3 and 4). A manifest it cannot vouch for makes the
      // bundle whole (no `precopy` ref): the target then drops its staging
      // and places it as a single pass.
      precopyDelta = precopy?.staged && precopy.manifestPath && precopy.controlSha256
        ? await this.openMigrationPrecopyDelta(lease, workspacePath, precopy.manifestPath, precopy.controlSha256)
        : null;
      // A delta packs only part of the workspace, so the Phase 0 measure
      // (measuring only) cannot run beside it and the bundle refuses both:
      // pass 2 drops it (Archer, #17755 1).
      if (precopyDelta && phase0Measure) {
        phase0Measure.regenerable?.stop.abort();
        phase0Measure = undefined;
      }
      await this.stopMigrationSourceAgent(migrationLeaseAfterPrecopy(lease, precopy), signal);
      if (this.agentHosts.getRunningAgentIds().includes(lease.agentId)) {
        throw new Error("MIGRATION_SOURCE_QUIESCE_FAILED");
      }
      const quiesceResponse = await daemonFetch(
        this.migrationResumableControlUrl(lease, "/source-quiesced"),
        {
          method: "POST",
          headers: {
            ...this.migrationResumableControlHeaders(lease),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            receipt: {
              schemaVersion: "agent-migration-quiesce/v1",
              migrationId: lease.migrationId,
              migrationGeneration: lease.transportGeneration,
              agentId: lease.agentId,
              sourceMachineId: lease.sourceMachineId,
              sourceRuntimeState: "stopped",
              stoppedAt: currentDate().toISOString(),
              actor: "migration",
              launchSessionIdentity: `launch:${launchId}:session:${sessionId}`,
              expectedRuntimeRevision: String(lease.expectedMigrationRevision),
            },
          }),
          signal,
        },
      );
      if (!quiesceResponse.ok) {
        throw await migrationStepResponseError(
          "MIGRATION_SOURCE_QUIESCE_REPORT_FAILED",
          quiesceResponse,
          "source_quiesce",
        );
      }

      signal.throwIfAborted();
      const streamed = await streamAgentMigrationResumableBundle({
        agentId: lease.agentId,
        migrationId: lease.migrationId,
        migrationGeneration: lease.transportGeneration,
        leaseId: lease.leaseId,
        sourceMachineId: lease.sourceMachineId,
        targetMachineId: lease.targetMachineId,
        workspacePath,
        maxBytes: lease.maxBytes,
        signal,
        onProgress: this.createMigrationSourceProgressReporter(lease, signal, userIgnoreReceipt),
        reportIgnoredBySource: () => migrationSummaryMayReportIgnoreSources(this.serverAcceptsMigrationIgnoreSources(), lease),
        reportIgnoredPartial: () => migrationSummaryMayReportIgnoredPartial(this.serverAcceptsMigrationIgnoredPartial(), lease),
        reportSkippedUnreadable: () => migrationSummaryMayReportSkippedUnreadable(this.serverAcceptsMigrationSkippedUnreadable(), lease),
        reportIgnoreLinesNotApplied: () => migrationSummaryMayReportIgnoreLinesNotApplied(this.serverAcceptsMigrationIgnoreLinesNotApplied(), lease),
        reportIncludedLargest: () => migrationSummaryMayReportIncludedLargest(this.serverAcceptsMigrationIncludedLargest(), lease),
        ...(phase0Measure ? { phase0Measure } : {}),
        reportPhase0Measure: () => migrationSummaryMayReportPhase0Measure(this.serverAcceptsMigrationPhase0Measure(), lease),
        // Read once the packing walk is over (the planner has finished: every count is final).
        precopySummary: () => migrationSummaryPrecopy(this.serverAcceptsMigrationPrecopy(), lease, precopy, precopyDelta?.summary() ?? null),
        ...(precopyDelta ? { precopyDelta } : {}),
        ...(sealer ? { encryption: sealer } : {}),
        uploadChunk: (chunk, bytes) => this.uploadStreamedMigrationChunk(lease, chunk, bytes, signal),
      });
      if (precopyDelta) this.recordMigrationPrecopyDelta(lease, precopyDelta, streamed.control);
      if (streamed.resizedEntryCount > 0) {
        logger.warn(
          `[Daemon] Migration ${lease.migrationRef}: ${streamed.resizedEntryCount} file(s) changed size while packing `
          + `and were cut or zero-padded to their listed size: ${streamed.resizedEntries.join(", ")}`,
        );
      }
      if (streamed.ignoreLinesNotApplied.length > 0) {
        const shown = streamed.ignoreLinesNotApplied.slice(0, 10)
          .map((entry) => `${entry.source}:${entry.reason}:${JSON.stringify(entry.line)}`);
        logger.warn(
          `[Daemon] Migration ${lease.migrationRef}: ${streamed.ignoreLinesNotApplied.length} ignore-file line(s) were not applied: `
          + `${shown.join(", ")}${streamed.ignoreLinesNotApplied.length > shown.length ? ", ..." : ""}`,
        );
      }
      if (streamed.includedLargest.length > 0) {
        logger.info(
          `[Daemon] Migration ${lease.migrationRef}: largest moved paths: `
          + streamed.includedLargest.map((entry) => `${JSON.stringify(entry.path)}=${entry.bytes}B/${entry.fileCount}f`).join(", "),
        );
      }
      if (streamed.phase0Measure) this.recordMigrationPhase0Measure(lease, streamed.phase0Measure);
      await this.registerAndCompleteResumableUpload(lease, streamed, signal);
      // A delta's target checks it against the final manifest and may ask
      // for entries again before the flip (§00.6 (1)); this run answers.
      if (precopyDelta) {
        const metadata = await precopyDelta.finish();
        await this.serveMigrationPrecopyRetransmits(lease, workspacePath, precopyDelta.finalManifestPath, metadata.final.manifestSha256, signal);
      }
    } finally {
      // DK and CK go with the run; nothing of them was written anywhere.
      sealer?.dispose();
      phase0Measure?.regenerable?.stop.abort();
      if (phase0ChangeListingPath) await removeAgentMigrationChangeListing(phase0ChangeListingPath);
      // Both manifests go with the run; the planner first closes its cursor
      // over pass 1's (an open file cannot be removed on Windows).
      if (precopyDelta) await precopyDelta.discard();
      if (precopy?.manifestPath) await removeAgentMigrationPrecopyManifest(precopy.manifestPath);
      // Only a crash leaves the restart marker behind (a lease re-issued to
      // this process is not a restart).
      if (precopyDeps) await removeAgentMigrationPrecopySourceMarker(precopyDeps.stateDir);
    }
  }

  /**
   * Pass 2's planner over pass 1's manifest (agentMigrationPrecopyDelta.ts),
   * or null when that manifest cannot be read (traced; the bundle is whole).
   */
  private async openMigrationPrecopyDelta(
    lease: AgentMigrationTransportLeaseMessage,
    workspacePath: string,
    manifestPath: string,
    pass1ControlSha256: string,
  ): Promise<AgentMigrationPrecopyDeltaPlanner | null> {
    try {
      const workspace = await lstat(workspacePath, { bigint: true });
      return await AgentMigrationPrecopyDeltaPlanner.open({
        manifestPath,
        pass1ControlSha256,
        migrationId: lease.migrationId,
        migrationGeneration: lease.transportGeneration,
        workspaceDev: workspace.dev,
        finalManifestPath: path.join(
          agentMigrationGenerationRootPath(this.slockHome, lease.migrationId, lease.transportGeneration),
          AGENT_MIGRATION_PRECOPY_FINAL_FILE,
        ),
      });
    } catch (error) {
      this.recordDaemonEvent("daemon.migration_transport.precopy", {
        ...migrationTraceIdentityAttrs(lease, "precopy"),
        outcome: "delta_unavailable",
        error_class: errorClassOf(error),
      }, "error");
      return null;
    }
  }

  /** Pass 2's delta, traced (counts only, never a path). */
  private recordMigrationPrecopyDelta(
    lease: AgentMigrationTransportLeaseMessage,
    delta: AgentMigrationPrecopyDeltaPlanner,
    control: AgentMigrationControlManifest,
  ): void {
    const counts = delta.summary();
    this.recordDaemonEvent("daemon.migration_transport.precopy", {
      ...migrationTraceIdentityAttrs(lease, "precopy"),
      outcome: "delta_packed",
      final_entry_count: counts.finalEntryCount,
      final_file_bytes: counts.finalFileBytes,
      kept_count: counts.keptCount,
      kept_bytes: counts.keptBytes,
      deleted_count: counts.deletedCount,
      ...Object.fromEntries(Object.entries(counts.sentByReason).map(([reason, count]) => [`sent_${reason}_count`, count])),
      hashed_bytes: counts.hashedBytes,
      hash_ms: counts.hashMs,
      delta_entry_count: control.archive.entryCount,
      delta_bytes: control.archive.expandedBytes,
    });
  }

  /**
   * Pass 1 of a two-pass move, wired to this daemon (agentMigrationPrecopySource.ts):
   * its routes under /resumable/precopy/ and its own bundle. Pass-1 retries
   * and waits stop at the budget's end (`precopy.deadlineAt`), not the lease's.
   */
  private migrationSourcePrecopyDeps(
    lease: AgentMigrationTransportLeaseMessage,
    workspacePath: string,
  ): AgentMigrationPrecopySourceDeps {
    const deadlineAtMs = Date.parse(lease.precopy!.deadlineAt);
    const pass1Lease: AgentMigrationTransportLeaseMessage = {
      ...lease,
      expiresAt: new Date(Math.min(Date.parse(lease.expiresAt), deadlineAtMs)).toISOString(),
    };
    return {
      migrationId: lease.migrationId,
      migrationGeneration: lease.transportGeneration,
      workspacePath,
      stateDir: agentMigrationGenerationRootPath(this.slockHome, lease.migrationId, lease.transportGeneration),
      deadlineAtMs,
      // migrationSourceRunsPrecopy: a precopy lease has one.
      leaseSourceDrainUntilMs: Date.parse(lease.sourceDrainUntil!),
      begin: (signal) => this.postMigrationPrecopyBegin(lease, signal),
      buildAndUpload: (manifest, signal) => this.uploadMigrationPrecopyBundle(pass1Lease, workspacePath, manifest, signal),
      readStaged: (signal) => this.readMigrationPrecopyStaged(lease, signal),
      end: (body, signal) => this.postMigrationPrecopyEnd(lease, body, signal),
      trace: (outcome, attrs) => this.recordDaemonEvent("daemon.migration_transport.precopy", {
        ...migrationTraceIdentityAttrs(lease, "precopy"),
        outcome,
        ...attrs,
      }, outcome.endsWith("_failed") ? "error" : "ok"),
      nowMs: currentTimeMs,
    };
  }

  private async postMigrationPrecopyBegin(
    lease: AgentMigrationTransportLeaseMessage,
    signal: AbortSignal,
  ): Promise<AgentMigrationPrecopyBeginAnswer> {
    const response = await daemonFetch(this.migrationResumableControlUrl(lease, "/precopy/begin"), {
      method: "POST",
      headers: { ...this.migrationResumableControlHeaders(lease), "Content-Type": "application/json" },
      body: JSON.stringify({ migrationGeneration: lease.transportGeneration }),
      signal,
    });
    if (response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: "begun" };
    }
    if (response.status === 409) {
      const body = await response.clone().json().catch(() => null) as { code?: unknown; sourceDrainUntil?: unknown } | null;
      if (body?.code === "migration_precopy_not_offered") return { kind: "not_offered" };
      if (body?.code === "migration_precopy_closed") {
        const drainUntil = typeof body.sourceDrainUntil === "string" && Number.isFinite(Date.parse(body.sourceDrainUntil))
          ? body.sourceDrainUntil
          : null;
        return { kind: "closed", sourceDrainUntil: drainUntil };
      }
    }
    throw await migrationStepResponseError("MIGRATION_PRECOPY_BEGIN_FAILED", response, "precopy");
  }

  private async postMigrationPrecopyEnd(
    lease: AgentMigrationTransportLeaseMessage,
    body: Parameters<AgentMigrationPrecopySourceDeps["end"]>[0],
    signal: AbortSignal,
  ): Promise<AgentMigrationPrecopyEndAnswer> {
    const response = await daemonFetch(this.migrationResumableControlUrl(lease, "/precopy/end"), {
      method: "POST",
      headers: { ...this.migrationResumableControlHeaders(lease), "Content-Type": "application/json" },
      body: JSON.stringify({ migrationGeneration: lease.transportGeneration, ...body }),
      signal,
    });
    if (!response.ok) throw await migrationStepResponseError("MIGRATION_PRECOPY_END_FAILED", response, "precopy");
    const answer = await response.json() as { sourceDrainUntil?: unknown };
    const drainUntil = typeof answer.sourceDrainUntil === "string" && Number.isFinite(Date.parse(answer.sourceDrainUntil))
      ? answer.sourceDrainUntil
      : null;
    return { sourceDrainUntil: drainUntil };
  }

  /** GET /precopy/control?role=source: whether the target staged pass 1; null to poll again. */
  private async readMigrationPrecopyStaged(
    lease: AgentMigrationTransportLeaseMessage,
    signal: AbortSignal,
  ): Promise<{ targetStagedAt: string | null; precopyEndedAt: string | null } | null> {
    const url = this.migrationResumableControlUrl(lease, "/precopy/control");
    url.searchParams.set("role", "source");
    const response = await daemonFetch(url, { method: "GET", headers: this.migrationResumableControlHeaders(lease), signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const body = await response.json() as { targetStagedAt?: unknown; precopyEndedAt?: unknown };
    return {
      targetStagedAt: typeof body.targetStagedAt === "string" ? body.targetStagedAt : null,
      precopyEndedAt: typeof body.precopyEndedAt === "string" ? body.precopyEndedAt : null,
    };
  }

  /**
   * Pass 1's bundle (§C2, §C8): the same streaming packer as pass 2, with the
   * manifest recorded as it packs, uploaded to pass 1's own chunk set, sealed
   * with its own DK and runSalt when the generation is encrypted (§00.6 (2):
   * one target key per generation, a fresh sealer per pass). Then its control
   * (/precopy/control: every chunk must already have its receipt) and
   * /precopy/upload-complete. The summary flags are left off: pass 2's
   * summary is the move's.
   */
  private async uploadMigrationPrecopyBundle(
    lease: AgentMigrationTransportLeaseMessage,
    workspacePath: string,
    manifest: AgentMigrationPrecopyManifestWriter,
    signal: AbortSignal,
  ): Promise<{ controlSha256: string }> {
    const sealer = lease.bundleEncryption ? await this.createMigrationBundleSealer(lease, signal) : null;
    try {
      const streamed = await streamAgentMigrationResumableBundle({
        agentId: lease.agentId,
        migrationId: lease.migrationId,
        migrationGeneration: lease.transportGeneration,
        leaseId: lease.leaseId,
        sourceMachineId: lease.sourceMachineId,
        targetMachineId: lease.targetMachineId,
        workspacePath,
        maxBytes: lease.maxBytes,
        signal,
        precopyManifest: manifest,
        ...(sealer ? { encryption: sealer } : {}),
        uploadChunk: (chunk, bytes) => this.uploadStreamedMigrationChunk(lease, chunk, bytes, signal, "/precopy"),
      });
      signal.throwIfAborted();
      const controlResponse = await daemonFetch(this.migrationResumableControlUrl(lease, "/precopy/control"), {
        method: "POST",
        headers: { ...this.migrationResumableControlHeaders(lease), "Content-Type": "application/json" },
        body: JSON.stringify({ control: streamed.control }),
        signal,
      });
      if (!controlResponse.ok) {
        throw await migrationStepResponseError("MIGRATION_CONTROL_REGISTER_FAILED", controlResponse, "precopy");
      }
      const registered = await controlResponse.json() as { controlSha256?: unknown; missingChunkIndexes?: unknown };
      if (registered.controlSha256 !== streamed.controlSha256) throw new Error("MIGRATION_CONTROL_DIGEST_MISMATCH");
      if (!Array.isArray(registered.missingChunkIndexes) || registered.missingChunkIndexes.length > 0) {
        throw new Error("MIGRATION_CHUNKS_MISSING");
      }
      signal.throwIfAborted();
      const completed = await daemonFetch(this.migrationResumableControlUrl(lease, "/precopy/upload-complete"), {
        method: "POST",
        headers: { ...this.migrationResumableControlHeaders(lease), "Content-Type": "application/json" },
        body: JSON.stringify({
          migrationGeneration: lease.transportGeneration,
          leaseId: lease.leaseId,
          controlSha256: streamed.controlSha256,
        }),
        signal,
      });
      if (!completed.ok) throw await migrationStepResponseError("MIGRATION_UPLOAD_COMPLETE_FAILED", completed, "precopy");
      await completed.body?.cancel().catch(() => undefined);
      this.recordDaemonEvent("daemon.migration_transport.precopy", {
        ...migrationTraceIdentityAttrs(lease, "precopy"),
        outcome: "upload_complete",
        bundle_encryption: streamed.control.encryption ? "aead-v1" : "none",
        chunk_count: streamed.control.bundle.chunks.length,
        bundle_size_bucket: migrationObjectStoreBundleSizeBucket(streamed.control.bundle.totalBytes),
        resized_count: streamed.resizedEntryCount,
      });
      return { controlSha256: streamed.controlSha256 };
    } finally {
      // Pass 1's DK goes with it; pass 2 makes its own.
      sealer?.dispose();
    }
  }

  /** The Phase 0 measures, traced whether or not the summary carries them (counts only, never a path). */
  private recordMigrationPhase0Measure(lease: AgentMigrationTransportLeaseMessage, measures: AgentMigrationPhase0Measures): void {
    const change = measures.changeMeasure;
    const classes = measures.classBytes;
    const hashes = measures.hashMeasure;
    this.recordDaemonEvent("daemon.migration_transport.phase0_measure", {
      ...migrationTraceIdentityAttrs(lease, "phase0_measure"),
      outcome: change ? "measured" : "measured_without_change",
      ...(change
        ? {
          change_window_ms: change.windowMs,
          ...(change.finishMs !== undefined ? { change_finish_ms: change.finishMs } : {}),
          changed_file_count: change.changedFileCount,
          changed_bytes: change.changedBytes,
          new_file_count: change.newFileCount,
          new_bytes: change.newBytes,
          deleted_file_count: change.deletedFileCount,
          renamed_likely_file_count: change.renamedLikelyFileCount,
          renamed_likely_bytes: change.renamedLikelyBytes,
          ...Object.fromEntries(change.lookback.flatMap((window) => [
            [`lookback_${window.minutes}m_file_count`, window.fileCount],
            [`lookback_${window.minutes}m_bytes`, window.bytes],
          ])),
        }
        : {}),
      ...(classes
        ? {
          regenerable_bytes: classes.regenerable.bytes,
          regenerable_file_count: classes.regenerable.fileCount,
          regenerable_partial: classes.regenerable.partial === true,
          ignored_bytes: classes.ignored.bytes,
          ignored_file_count: classes.ignored.fileCount,
          git_metadata_bytes: classes.gitMetadata.bytes,
          git_metadata_file_count: classes.gitMetadata.fileCount,
          unique_bytes: classes.unique.bytes,
          unique_file_count: classes.unique.fileCount,
        }
        : {}),
      ...(hashes ? { hashed_bytes: hashes.bytes, hashed_file_count: hashes.fileCount, hash_ms: hashes.ms } : {}),
    });
  }

  /**
   * Source, encrypted generation (§4.2 step 3): waits for the target's public
   * key (GET /target-key, 409 until the target posted it; until the lease
   * expires: MIGRATION_TARGET_KEY_WAIT_TIMEOUT), then makes this run's fresh
   * DK, runSalt and ephemeral key and wraps DK to it. A key that is not 32
   * bytes of X25519, or gives an all-zero shared secret, is
   * MIGRATION_BUNDLE_KEY_WRAP_FAILED. Both before the agent is stopped.
   */
  private async createMigrationBundleSealer(
    lease: AgentMigrationTransportLeaseMessage,
    signal: AbortSignal,
  ): Promise<AgentMigrationBundleSealer> {
    const startedAtMs = currentTimeMs();
    let recipientPublicKey: string;
    try {
      recipientPublicKey = await pollMigrationResumableControl({
        expiresAtMs: Date.parse(lease.expiresAt),
        signal,
        poll: () => this.fetchMigrationTargetKeyOnce(lease, signal),
      });
    } catch (error) {
      if (error instanceof Error && error.message === "MIGRATION_LEASE_EXPIRED") {
        throw new Error("MIGRATION_TARGET_KEY_WAIT_TIMEOUT");
      }
      throw error;
    }
    this.recordDaemonEvent("daemon.migration_transport.resumable", {
      ...migrationTraceIdentityAttrs(lease, "target_key_wait"),
      outcome: "target_key_received",
      bundle_encryption: "aead-v1",
      duration_ms: currentTimeMs() - startedAtMs,
    });
    try {
      return createAgentMigrationBundleSealer({
        identity: {
          migrationId: lease.migrationId,
          migrationGeneration: lease.transportGeneration,
          leaseId: lease.leaseId,
          agentId: lease.agentId,
          sourceMachineId: lease.sourceMachineId,
          targetMachineId: lease.targetMachineId,
        },
        recipientPublicKey,
      });
    } catch (error) {
      if (error instanceof AgentMigrationBundleKeyWrapError) throw error;
      // Whatever else went wrong, nothing of the key is in the message.
      throw new AgentMigrationBundleKeyWrapError();
    }
  }

  /** One target-key poll: the public key once the target posted it, null to poll again; throws to stop. */
  private async fetchMigrationTargetKeyOnce(
    lease: AgentMigrationTransportLeaseMessage,
    signal: AbortSignal,
  ): Promise<string | null> {
    const url = this.migrationResumableControlUrl(lease, "/target-key");
    url.searchParams.set("role", "source");
    const response = await daemonFetch(url, {
      method: "GET",
      headers: this.migrationResumableControlHeaders(lease),
      signal,
    });
    if (response.ok) {
      const body = await response.json() as { publicKey?: unknown; migrationGeneration?: unknown };
      // The Server always names the generation; a missing one is not a match.
      if (body.migrationGeneration !== lease.transportGeneration) {
        throw new Error("MIGRATION_GENERATION_STALE");
      }
      // Checked (length, X25519) when the sealer is made.
      if (typeof body.publicKey !== "string") throw new AgentMigrationBundleKeyWrapError();
      return body.publicKey;
    }
    // Only "not posted yet" is worth waiting for among 409s; any other (the
    // move ended, or is not encrypted after all) fails now with its own code
    // instead of at the lease's end as a wait timeout.
    if (response.status === 409) {
      const answer = await response.clone().json().catch(() => null) as { code?: unknown } | null;
      if (typeof answer?.code === "string" && answer.code.toUpperCase() === "MIGRATION_TARGET_KEY_PENDING") {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
    } else if (isRetryableMigrationObjectStoreDownloadStatus(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    throw await migrationStepResponseError("MIGRATION_TARGET_KEY_WAIT_FAILED", response, "target_key_wait");
  }

  /**
   * Target, encrypted generation (§4.2 step 2, §5.4, §5.7): this generation's
   * key pair, read back after a restart or made now (written to its 0600 file
   * before it is posted), and posted to the Server (idempotent for the same
   * key). The key files of the migration's other generations go. A key made
   * now that the Server refuses as a conflict means the one it holds was lost:
   * MIGRATION_TARGET_KEY_LOST.
   */
  private async prepareMigrationTargetKey(
    lease: AgentMigrationTransportLeaseMessage,
    signal: AbortSignal,
  ): Promise<{ keyPair: AgentMigrationTargetKeyPair; keyPath: string }> {
    const identity = {
      slockHome: this.slockHome,
      migrationId: lease.migrationId,
      migrationGeneration: lease.transportGeneration,
    };
    await removeOtherGenerationTargetKeys(identity);
    const { keyPair, created, keyPath } = await loadOrCreateAgentMigrationTargetKey(identity);
    const response = await daemonFetch(this.migrationResumableControlUrl(lease, "/target-key"), {
      method: "POST",
      headers: {
        ...this.migrationResumableControlHeaders(lease),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        migrationGeneration: lease.transportGeneration,
        leaseId: lease.leaseId,
        publicKey: keyPair.publicKey,
      }),
      signal,
    });
    if (!response.ok) {
      const error = await migrationStepResponseError("MIGRATION_TARGET_KEY_REGISTER_FAILED", response, "target_key_register");
      if (created && error.message === "MIGRATION_TARGET_KEY_CONFLICT") {
        await removeAgentMigrationTargetKey(keyPath).catch(() => undefined);
        throw new AgentMigrationTargetKeyLostError();
      }
      throw error;
    }
    await response.body?.cancel().catch(() => undefined);
    this.recordDaemonEvent("daemon.migration_transport.resumable", {
      ...migrationTraceIdentityAttrs(lease, "target_key_register"),
      outcome: created ? "target_key_created" : "target_key_reused",
      bundle_encryption: "aead-v1",
    });
    return { keyPair, keyPath };
  }

  /**
   * Reconciler step 14 (Q-H): the source stops the agent only once it is
   * quiet. The step 13 drain, for this agent only (AgentDrains): its new
   * deliveries and reminders are held, it is waited for until it is idle
   * (agentIdle.ts with `ignoreUntoldInbox`), at most until the lease's
   * `sourceDrainUntil` and AGENT_DRAIN_MAX_DEADLINE_MS, and then stopped as
   * before (stop·kill), with the hold still on. Its end hands nothing over
   * here: what was held went with the process and stays unread on the server
   * (the server queues a migrating agent's messages; the target answers them).
   * Control is never held: an owner's Stop during the wait stops it at once,
   * and the wait ends quiet at the next check.
   *
   * The migration cancelled during the wait: the hold is released (the held
   * input is delivered), the agent keeps running here, and the run ends
   * cancelled. An agent that cannot run (agentStopWaitReason: a credential
   * hold, an exhausted quota, a runtime mismatch) with no turn in flight is
   * not waited for: traced `not_runnable` with its reason; the stop, the
   * `raft proc` jobs, the quiesce and the bundle follow as for a quiet one.
   * A lease without `sourceDrainUntil` (an older Server, whose
   * prep deadline has no room for the wait) or a host without the drain
   * stops at once, as before. Traced `daemon.migration_transport.source_drain`.
   */
  private async stopMigrationSourceAgent(lease: AgentMigrationTransportLeaseMessage, signal: AbortSignal): Promise<void> {
    await this.drainAndStopMigrationSourceAgent(lease, signal);
    // `raft proc`: the agent is moving away, so its jobs here stop with it,
    // before its workspace is packed. Not when the wait was cancelled (that
    // throws above): the agent stays.
    await this.stopProcJobsForAgent(lease.agentId, "migrated");
  }

  /**
   * The move's stop of the source agent. Its Workers end `parent_moved`
   * there (not the plain stop's silent `stopped`): each reads what it left in
   * git, writes its end item and keeps a `workers-ended/<name>` that holds
   * work, all within MIGRATION_SOURCE_WORKERS_END_MAX_MS from the stop's
   * start (dispose included), and before this returns, so the pack walk that
   * follows sees the kept directories and no Worker's files change under it.
   * Traced `daemon.migration_transport.source_workers_ended` when it had any.
   */
  private async stopMovingAgent(lease: AgentMigrationTransportLeaseMessage): Promise<void> {
    const { agentId } = lease;
    const workerHost = this.workerHost;
    this.beginMigrationSourceRun(lease);
    workerHost?.parentMoving(agentId, MIGRATION_SOURCE_WORKERS_END_MAX_MS);
    try {
      await this.agentHosts.stopAgent(agentId, { wait: true, silent: true });
    } catch (err) {
      workerHost?.parentMoveCancelled(agentId);
      this.endMigrationSourceRun(lease, false);
      throw err;
    }
    // Stopped for the move: its reminders no longer fire or retry here (the
    // Server refuses them while it moves and once it has moved). The move's
    // end asks for them again if it stays (endMigrationSourceMoving).
    this.localScheduleRuntime.onAgentMovingAway(agentId);
    if (!workerHost) return;
    const ended = await workerHost.endWorkersForMove(agentId);
    // What its Workers handed back, its unread Worker items and their notes move with its workspace
    // (workerMovedHandBack.ts); a Worker whose end ran past the deadline writes after this, and that stays here.
    let packed = { handBack: 0, items: 0, notes: 0 };
    try {
      packed = workerHost.packHandBackForMove(agentId);
    } catch (err) {
      logger.warn(`[Agent ${agentId}] Worker hand-back not packed for the move: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (ended.count === 0 && packed.handBack + packed.items + packed.notes === 0) return;
    this.recordDaemonEvent("daemon.migration_transport.source_workers_ended", {
      ...migrationTraceIdentityAttrs(lease, "source_workers_ended"),
      count: ended.count,
      timed_out: ended.timedOut,
      waited_ms: ended.waitedMs,
      hand_back_packed_count: packed.handBack,
      items_packed_count: packed.items,
      notes_packed_count: packed.notes,
    }, ended.timedOut ? "error" : "ok");
  }

  private migrationSourceRunKey(lease: Pick<AgentMigrationTransportLeaseMessage, "migrationId" | "transportGeneration">): string {
    return `${lease.migrationId}\u0000${lease.transportGeneration}`;
  }

  /** The move's stop begins (migrationSourceMoving). */
  private beginMigrationSourceRun(lease: AgentMigrationTransportLeaseMessage): void {
    const moving = this.migrationSourceMoving.get(lease.agentId) ?? { runs: new Set<string>(), release: null, cutoverWait: null, uploadedRun: null };
    if (moving.cutoverWait) clearTimeout(moving.cutoverWait);
    moving.cutoverWait = null;
    moving.uploadedRun = null;
    moving.runs.add(this.migrationSourceRunKey(lease));
    // Let go and moved again: this move owns it now (no re-send after a ready while it is moving). One not sent on
    // this hold connection is kept for this move's end.
    const unsent = this.migrationSourceUnsentReleases.get(lease.agentId);
    this.migrationSourceUnsentReleases.delete(lease.agentId);
    if (unsent && unsent.sentOn !== this.migrationSourceHoldConnection) moving.release ??= unsent.release;
    this.migrationSourceMoving.set(lease.agentId, moving);
  }

  /**
   * A source run (or the move's stop) ended. Another run of the agent still
   * holds it; otherwise a run that uploaded waits for the cutover, any other
   * end lets the agent go at once (it stays here).
   */
  private endMigrationSourceRun(lease: AgentMigrationTransportLeaseMessage, uploaded: boolean): void {
    const moving = this.migrationSourceMoving.get(lease.agentId);
    if (!moving || !moving.runs.delete(this.migrationSourceRunKey(lease)) || moving.runs.size > 0) return;
    if (!uploaded) {
      this.endMigrationSourceMoving(lease.agentId, "stayed");
      return;
    }
    moving.uploadedRun = this.migrationSourceRunKey(lease);
    moving.cutoverWait = setTimeout(() => this.endMigrationSourceMoving(lease.agentId, "cutover_wait_over"), MIGRATION_SOURCE_CUTOVER_WAIT_MS);
    moving.cutoverWait.unref?.();
  }

  /**
   * The agent is no longer being moved here: the kept hold release is sent,
   * and what its Workers left goes to it once if it runs here (the flush
   * hands over only to a running agent). `onlyAfterRuns`: only once no run
   * holds it any more (a start here, a cancel, after the upload).
   */
  private endMigrationSourceMoving(agentId: string, outcome: "stayed" | "cutover_wait_over" | "started_here" | "cancelled", { onlyAfterRuns = false }: { onlyAfterRuns?: boolean } = {}): void {
    const moving = this.migrationSourceMoving.get(agentId);
    if (!moving || (onlyAfterRuns && moving.runs.size > 0)) return;
    this.migrationSourceMoving.delete(agentId);
    if (moving.cutoverWait) clearTimeout(moving.cutoverWait);
    // Only the cutover wait running out reads as moved; any other end keeps the agent here.
    this.localScheduleRuntime.onAgentMoveEnded(
      agentId,
      outcome !== "cutover_wait_over" || this.agentHosts.getRunningAgentIds().includes(agentId),
    );
    if (moving.release) {
      this.recordDaemonEvent("daemon.agent.delivery_hold.release_deferred", {
        agentId,
        launchId: moving.release.launchId,
        delivery_hold_reason: moving.release.reason,
        outcome: `sent_${outcome}`,
      });
      // As the hosts: sent only to a connection that reads holds, else after the next ready.
      const sendNow = this.connection.connected && this.serverReadsDeliveryHolds;
      this.migrationSourceUnsentReleases.set(agentId, { release: moving.release, sentOn: sendNow ? this.migrationSourceHoldConnection : null });
      if (sendNow) this.connection.send(moving.release);
    }
    this.workerHandBack.flush(agentId);
  }

  /**
   * After a `ready` (as the hosts' `restateDeliveryHolds`): a let-go release
   * not sent on this hold connection is sent now, once; every one is then
   * forgotten (a new move took its agent's already: beginMigrationSourceRun).
   */
  private restateMigrationSourceReleases(): void {
    if (!this.serverReadsDeliveryHolds || !this.connection.connected) return;
    for (const [agentId, unsent] of this.migrationSourceUnsentReleases) {
      if (unsent.sentOn === this.migrationSourceHoldConnection) continue;
      this.recordDaemonEvent("daemon.agent.delivery_hold.release_deferred", {
        agentId,
        launchId: unsent.release.launchId,
        delivery_hold_reason: unsent.release.reason,
        outcome: "sent_after_ready",
      });
      this.connection.send(unsent.release);
    }
    this.migrationSourceUnsentReleases.clear();
  }

  private async drainAndStopMigrationSourceAgent(lease: AgentMigrationTransportLeaseMessage, signal: AbortSignal): Promise<void> {
    const { agentId } = lease;
    const drainUntilMs = lease.sourceDrainUntil === undefined ? Number.NaN : Date.parse(lease.sourceDrainUntil);
    const beginDrain = this.agentHosts.beginDrain;
    if (!Number.isFinite(drainUntilMs) || !beginDrain) {
      // #154: any stop (a person's, a delete, a move off this Computer, a lifecycle stop) ends a credential kept for the agent's jobs.
      endAgentDormancy(agentId, "stop");
      await this.stopMovingAgent(lease);
      return;
    }
    const drainStartMs = currentTimeMs();
    const deadlineMs = clampAgentDrainDeadlineMs(drainUntilMs - drainStartMs);
    const trace = (outcome: "quiet" | "not_runnable" | "deadline" | "ended" | "aborted" | "not_running", attrs: Record<string, unknown> = {}) => {
      this.recordDaemonEvent("daemon.migration_transport.source_drain", {
        ...migrationTraceIdentityAttrs(lease, "source_drain"),
        outcome,
        deadline_ms: deadlineMs,
        ...attrs,
      });
    };
    if (!this.agentHosts.getRunningAgentIds().includes(agentId)) {
      trace("not_running", { waited_ms: 0 });
      // #154: any stop (a person's, a delete, a move off this Computer, a lifecycle stop) ends a credential kept for the agent's jobs.
      endAgentDormancy(agentId, "stop");
      await this.stopMovingAgent(lease);
      return;
    }
    signal.throwIfAborted();
    const release = () => this.agentHosts.endDrain?.(agentId);
    signal.addEventListener("abort", release, { once: true });
    let summary: AgentDrainSummary;
    try {
      const drained = beginDrain.call(this.agentHosts, { deadlineMs, agentId });
      // The drain holds now (begin reads the host synchronously): why the agent is not quiet.
      this.reportMigrationSourceDraining(lease, signal, drainStartMs + deadlineMs, deadlineMs);
      summary = await drained;
    } finally {
      signal.removeEventListener("abort", release);
    }
    if (signal.aborted) {
      release();
      trace("aborted", { waited_ms: summary.durationMs });
      signal.throwIfAborted();
    }
    try {
      // #154: any stop (a person's, a delete, a move off this Computer, a lifecycle stop) ends a credential kept for the agent's jobs.
      endAgentDormancy(agentId, "stop");
      await this.stopMovingAgent(lease);
    } finally {
      release();
    }
    // Quiet only because it cannot run (agentStopWaitReason): what a turn
    // would have settled was not waited for, and stays unread on the server.
    const notRunnable = summary.finished === "quiet" ? summary.notRunnable?.find((each) => each.agentId === agentId) : undefined;
    trace(notRunnable ? "not_runnable" : summary.finished, {
      waited_ms: summary.durationMs,
      hit_deadline: summary.finished === "deadline",
      live: summary.live,
      not_quiet_reason: summary.notQuiet.map((each) => each.reason).join(",") || undefined,
      ...(notRunnable ? { not_runnable_reason: notRunnable.reason, not_waited_for: notRunnable.settled } : {}),
    });
  }

  /**
   * One best-effort `draining` report to source-progress as the source drain
   * begins, so the owner sees what the migration waits for instead of a
   * silent stopping step. Only to a Server that advertises
   * SERVER_CAPABILITY_MIGRATION_SOURCE_DRAIN_PROGRESS_V1 (an older one's
   * strict schema refuses the phase), only for a wait with a deadline ahead,
   * and not when the agent is already quiet (the drain ends at once). Never
   * awaited: a failed or slow Server costs the drain nothing.
   */
  private reportMigrationSourceDraining(
    lease: AgentMigrationTransportLeaseMessage,
    signal: AbortSignal,
    drainUntilMs: number,
    deadlineMs: number,
  ): void {
    try {
      if (deadlineMs <= 0 || signal.aborted || !this.serverAcceptsMigrationSourceDrainProgress()) return;
      const progress = this.agentHosts.drainProgress?.(lease.agentId) ?? null;
      const reason = progress?.notQuiet.find((each) => each.agentId === lease.agentId)?.reason;
      if (progress && !reason) return;
      void daemonFetch(this.migrationResumableControlUrl(lease, "/source-progress"), {
        method: "POST",
        headers: {
          ...this.migrationResumableControlHeaders(lease),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          migrationGeneration: lease.transportGeneration,
          phase: "draining",
          drainUntil: new Date(drainUntilMs).toISOString(),
          ...(reason ? { waitingFor: migrationSourceDrainWaitingFor(reason) } : {}),
        }),
        signal,
      }).catch(() => undefined);
    } catch {
      // Best effort: the report never fails the drain.
    }
  }

  /**
   * Writes the source lease's `userIgnoreAdditions` into `.raftbackupignore.user`.
   * A failure fails the migration like any other source error (transport-lost
   * with MIGRATION_USER_IGNORE_WRITE_FAILED). Traces counts and the failure
   * reason only, never a path or the name.
   */
  /**
   * The early size check (assertAgentMigrationWorkspaceMayFit), traced
   * `daemon.migration_transport.size_check` with its outcome and how long the
   * walk took. A size failure it throws is marked early for the failure trace.
   */
  private async checkMigrationWorkspaceMayFit(
    lease: AgentMigrationTransportLeaseMessage,
    workspacePath: string,
    signal: AbortSignal,
    phase0ChangeListingPath?: string,
  ): Promise<AgentMigrationPhase0MeasureStart | undefined> {
    const startedMs = currentTimeMs();
    const trace = (outcome: "fits" | "too_large" | "entry_limit" | "target_disk_full" | "unmeasured" | "aborted", attrs: Record<string, unknown> = {}) => {
      this.recordDaemonEvent("daemon.migration_transport.size_check", {
        ...migrationTraceIdentityAttrs(lease, "size_check"),
        outcome,
        duration_ms: currentTimeMs() - startedMs,
        ...attrs,
      }, outcome === "too_large" || outcome === "entry_limit" || outcome === "target_disk_full" ? "error" : "ok");
    };
    let measured: Awaited<ReturnType<typeof assertAgentMigrationWorkspaceMayFit>>;
    try {
      measured = await assertAgentMigrationWorkspaceMayFit({
        workspacePath,
        signal,
        ...(phase0ChangeListingPath ? { phase0ChangeListingPath } : {}),
      });
    } catch (err) {
      if (signal.aborted) {
        trace("aborted");
        throw err;
      }
      if (typeof err === "object" && err !== null) earlySizeCheckFailures.add(err);
      trace(err instanceof AgentMigrationObjectStoreEntryCountLimitError ? "entry_limit" : "too_large");
      throw err;
    }
    if (!measured) {
      trace("unmeasured");
      return undefined;
    }
    // #wg-agent-migration:#30: the target's free disk (from the lease) must fit
    // the workspace plus the headroom. Failed here only while the agent still
    // runs: a re-provisioned lease after the stop (the target may hold the old
    // generation's chunks) goes ahead, so the move never fails on disk after the
    // stop. A lease without targetDisk (an older Server, no report) is not checked.
    const agentRunning = this.agentHosts.getRunningAgentIds().includes(lease.agentId);
    const shortfall = agentRunning
      ? agentMigrationTargetDiskShortfall({ disk: lease.targetDisk, workspaceBytes: measured.bytes })
      : null;
    if (shortfall) {
      measured.phase0Measure?.regenerable?.stop.abort();
      trace("target_disk_full", { entry_count: measured.entries, bytes: measured.bytes });
      throw new Error(agentMigrationTargetDiskFullWireMessage(shortfall));
    }
    trace("fits", { entry_count: measured.entries, bytes: measured.bytes });
    return measured.phase0Measure;
  }

  private async writeMigrationUserIgnoreAdditions(
    lease: AgentMigrationTransportLeaseMessage,
    workspacePath: string,
  ): Promise<AgentMigrationUserIgnoreAdditionsReceipt | null> {
    try {
      const outcome = await writeAgentMigrationUserIgnoreAdditions({ workspacePath, lease, now: currentDate() });
      if (!outcome) return null;
      this.recordDaemonEvent("daemon.migration_transport.user_ignore", {
        ...migrationTraceIdentityAttrs(lease, "user_ignore"),
        outcome: outcome.receipt.written > 0 ? "written" : "already_present",
        written_count: outcome.receipt.written,
        already_present_count: outcome.receipt.alreadyPresent,
        rejected_count: outcome.rejectedCount,
      });
      return outcome.receipt;
    } catch (err) {
      this.recordDaemonEvent("daemon.migration_transport.user_ignore", {
        ...migrationTraceIdentityAttrs(lease, "user_ignore"),
        outcome: "failed",
        reason: err instanceof AgentMigrationUserIgnoreWriteError ? err.reason : "write_failed",
      }, "error");
      throw err instanceof AgentMigrationUserIgnoreWriteError ? err : new AgentMigrationUserIgnoreWriteError("write_failed");
    }
  }

  /** Streamed bundles: records the chunk with the server, then uploads it unless it is already there. */
  /** `routePrefix` "/precopy": pass 1's chunk set (two-pass move), else the bundle's. */
  private async uploadStreamedMigrationChunk(
    lease: AgentMigrationTransportLeaseMessage,
    chunk: AgentMigrationControlChunk,
    bytes: Buffer,
    signal: AbortSignal,
    routePrefix: "" | "/precopy" = "",
  ): Promise<void> {
    const prepareResponse = await this.fetchResumableTransferWithRetry(
      lease,
      "chunk_plan",
      false,
      signal,
      () => daemonFetch(this.migrationResumableControlUrl(lease, `${routePrefix}/stream-chunks/${chunk.index}`), {
        method: "POST",
        headers: {
          ...this.migrationResumableControlHeaders(lease),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          migrationGeneration: lease.transportGeneration,
          leaseId: lease.leaseId,
          sizeBytes: chunk.sizeBytes,
          sha256: chunk.sha256,
        }),
        signal,
      }),
    );
    if (!prepareResponse.ok) {
      throw await migrationStepResponseError("MIGRATION_CHUNK_PLAN_FAILED", prepareResponse, "chunk_plan");
    }
    const prepared = await prepareResponse.json() as { uploaded?: boolean; url?: string | null };
    if (prepared.uploaded === true) return;
    if (typeof prepared.url !== "string" || !prepared.url) throw new Error("MIGRATION_CHUNK_PLAN_MISMATCH");
    const uploadUrl = assertAgentMigrationObjectUrl(prepared.url);
    const upload = await this.fetchResumableTransferWithRetry(
      lease,
      "chunk_upload",
      false,
      signal,
      () => daemonFetch(uploadUrl, {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(chunk.sizeBytes),
        },
        body: bytes as Uint8Array<ArrayBuffer>,
        signal,
      }),
      uploadUrl,
    );
    if (!upload.ok) throw new Error(`MIGRATION_CHUNK_UPLOAD_FAILED:${upload.status}`);
    await this.reportResumableChunkReceipt(lease, "source", chunk, upload.headers.get("etag"), signal, routePrefix);
  }

  /** Registers the control and completes the upload; every chunk was already streamed up. */
  private async registerAndCompleteResumableUpload(
    lease: AgentMigrationTransportLeaseMessage,
    built: { control: AgentMigrationControlManifest; controlSha256: string; controlBytes: number },
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const controlResponse = await daemonFetch(
      this.migrationResumableControlUrl(lease, "/control"),
      {
        method: "POST",
        headers: {
          ...this.migrationResumableControlHeaders(lease),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ control: built.control }),
        signal,
      },
    );
    if (!controlResponse.ok) {
      throw await migrationStepResponseError(
        "MIGRATION_CONTROL_REGISTER_FAILED",
        controlResponse,
        "control_register",
      );
    }
    const registered = await controlResponse.json() as { controlSha256?: string };
    if (registered.controlSha256 !== built.controlSha256) {
      throw new Error("MIGRATION_CONTROL_DIGEST_MISMATCH");
    }

    signal.throwIfAborted();
    const plan = await this.fetchResumableChunkPlan(lease, "source", signal);
    if (!plan.complete) throw new Error("MIGRATION_CHUNKS_MISSING");
    const completed = await daemonFetch(
      this.migrationResumableControlUrl(lease, "/upload-complete"),
      {
        method: "POST",
        headers: {
          ...this.migrationResumableControlHeaders(lease),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          migrationGeneration: lease.transportGeneration,
          leaseId: lease.leaseId,
          controlSha256: built.controlSha256,
        }),
        signal,
      },
    );
    if (!completed.ok) {
      throw await migrationStepResponseError(
        "MIGRATION_UPLOAD_COMPLETE_FAILED",
        completed,
        "upload_complete",
      );
    }
    this.recordDaemonEvent("daemon.migration_transport.resumable", {
      ...migrationTraceIdentityAttrs(lease, "upload_complete"),
      outcome: "uploaded",
      bundle_encryption: built.control.encryption ? "aead-v1" : "none",
      chunk_count: built.control.bundle.chunks.length,
      bundle_size_bucket: migrationObjectStoreBundleSizeBucket(built.control.bundle.totalBytes),
      control_bytes: built.controlBytes,
    });
  }

  private async downloadAndCommitResumableMigrationBundle(
    lease: AgentMigrationTransportLeaseMessage,
    run: MigrationTransferRunState,
  ): Promise<void> {
    if (lease.transferKind !== "download") throw new Error("MIGRATION_RESUMABLE_TARGET_LEASE_INVALID");
    const signal = run.controller.signal;
    signal.throwIfAborted();
    // Encrypted: the public key goes to the Server before the wait, so the
    // source (waiting for it with its agent running) can go on.
    const targetKey = lease.bundleEncryption ? await this.prepareMigrationTargetKey(lease, signal) : null;
    const generationRootPath = agentMigrationGenerationRootPath(this.slockHome, lease.migrationId, lease.transportGeneration);
    // A reprovision voids the old generation's pass 1, as it does its key (§C5).
    await removeOtherGenerationPrecopyStaging({
      slockHome: this.slockHome,
      migrationId: lease.migrationId,
      migrationGeneration: lease.transportGeneration,
    }).catch(() => 0);
    // Two-pass move: pass 1 is staged while this run waits for pass 2's
    // control (the source sends pass 2 only after pass 1 ended), with the same
    // target key. It never fails the move.
    const precopyStaging = migrationTargetStagesPrecopy(this.serverAcceptsMigrationPrecopy(), lease)
      ? this.startMigrationTargetPrecopy(lease, targetKey, generationRootPath, signal)
      : null;
    try {
      await this.downloadAndCommitResumableMigrationBundleAfterKey(lease, run, targetKey, precopyStaging);
    } finally {
      if (precopyStaging) {
        await precopyStaging.stop();
        await removeAgentMigrationPrecopyStaging(generationRootPath).catch(() => undefined);
      }
    }
  }

  /**
   * Pass 1 on the target (agentMigrationPrecopyTarget.ts), wired to this
   * daemon's routes under /resumable/precopy/ and the generation's target
   * key, running beside the run. `stop()` aborts it (when pass 2's control
   * has arrived, or the run ended) and resolves once it no longer writes.
   * Retries and waits stop at pass 1's budget end (`precopy.deadlineAt`).
   */
  private startMigrationTargetPrecopy(
    lease: AgentMigrationTransportLeaseMessage,
    targetKey: { keyPair: AgentMigrationTargetKeyPair; keyPath: string } | null,
    generationRootPath: string,
    signal: AbortSignal,
  ): { stop(): Promise<void> } {
    const deadlineAtMs = Date.parse(lease.precopy!.deadlineAt);
    const pass1Lease: AgentMigrationTransportLeaseMessage = {
      ...lease,
      expiresAt: new Date(Math.min(Date.parse(lease.expiresAt), deadlineAtMs)).toISOString(),
    };
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    const deps: AgentMigrationPrecopyTargetDeps = {
      migrationId: lease.migrationId,
      migrationGeneration: lease.transportGeneration,
      leaseId: lease.leaseId,
      agentId: lease.agentId,
      targetMachineId: lease.targetMachineId,
      generationRoot: generationRootPath,
      deadlineAtMs,
      readControl: (pass1Signal) => this.readMigrationPrecopyTargetControl(lease, pass1Signal),
      downloadChunks: (control, chunksDirectory, pass1Signal) =>
        this.downloadMigrationPrecopyChunks(pass1Lease, control, chunksDirectory, pass1Signal),
      openBundle: (control) => this.openMigrationBundle(lease, control, targetKey),
      reportStaged: (controlSha256, pass1Signal) => this.postMigrationPrecopyTargetStaged(lease, controlSha256, pass1Signal),
      reportFailed: (reason, pass1Signal) => this.postMigrationPrecopyTargetFailed(lease, reason, pass1Signal),
      trace: (outcome, attrs) => this.recordDaemonEvent("daemon.migration_transport.precopy", {
        ...migrationTraceIdentityAttrs(lease, "precopy"),
        outcome,
        ...attrs,
      }, outcome.endsWith("_failed") ? "error" : "ok"),
      nowMs: currentTimeMs,
    };
    const promise = stageAgentMigrationPrecopy(deps, controller.signal).then(
      () => undefined,
      (error: unknown) => {
        // Stopped (pass 2's control arrived, or the run ended): nothing to report.
        if (!controller.signal.aborted) logger.warn(`[Slock Daemon] Migration pass-1 staging stopped: ${errorClassOf(error)}`);
      },
    ).finally(() => signal.removeEventListener("abort", onAbort));
    return {
      async stop() {
        controller.abort(new Error("MIGRATION_PRECOPY_TARGET_STOPPED"));
        await promise;
      },
    };
  }

  /** GET /precopy/control?role=target: pass 1's control once its upload is complete. */
  private async readMigrationPrecopyTargetControl(
    lease: AgentMigrationTransportLeaseMessage,
    signal: AbortSignal,
  ): Promise<AgentMigrationPrecopyTargetControlRead> {
    const url = this.migrationResumableControlUrl(lease, "/precopy/control");
    url.searchParams.set("role", "target");
    const response = await daemonFetch(url, { method: "GET", headers: this.migrationResumableControlHeaders(lease), signal });
    if (response.ok) {
      const body = await response.json() as {
        control?: AgentMigrationControlManifest;
        controlSha256?: unknown;
        uploadComplete?: unknown;
        precopyEndedAt?: unknown;
      };
      if (body.uploadComplete === true && body.control && typeof body.controlSha256 === "string") {
        return { kind: "ready", control: body.control, controlSha256: body.controlSha256 };
      }
      // The source gave pass 1 up before its upload completed.
      return typeof body.precopyEndedAt === "string" ? { kind: "over", detail: "ended" } : { kind: "wait" };
    }
    const answer = await response.json().catch(() => null) as { code?: unknown } | null;
    if (answer?.code === "migration_precopy_not_offered") return { kind: "over", detail: "not_offered" };
    if (answer?.code === "migration_precopy_closed") return { kind: "over", detail: "closed" };
    // No control yet (the source is still packing), or a transient answer.
    if (response.status === 409 || isRetryableMigrationObjectStoreDownloadStatus(response.status)) return { kind: "wait" };
    return { kind: "over", detail: "unavailable" };
  }

  /**
   * Pass 1's chunks (GET /precopy/chunks, receipts under /precopy), as pass
   * 2's download: chunks already on disk (a restart) are receipted first.
   */
  private async downloadMigrationPrecopyChunks(
    lease: AgentMigrationTransportLeaseMessage,
    control: AgentMigrationControlManifest,
    chunksDirectory: string,
    signal: AbortSignal,
  ): Promise<void> {
    const missing = new Set(await missingAgentMigrationChunks({ control, chunksDirectory }).catch((error: unknown) => {
      if (error instanceof AgentMigrationChunkDigestMismatchError) return control.bundle.chunks.map((chunk) => chunk.index);
      throw error;
    }));
    if (missing.size === control.bundle.chunks.length) await rm(chunksDirectory, { recursive: true, force: true });
    for (const chunk of control.bundle.chunks) {
      if (!missing.has(chunk.index)) await this.reportResumableChunkReceipt(lease, "target", chunk, null, signal, "/precopy");
    }
    while (true) {
      signal.throwIfAborted();
      const plan = await this.fetchMigrationPrecopyChunkPlan(lease, signal);
      if (plan.complete) break;
      if (plan.chunks.length === 0) {
        await waitForAmbientBackoff(MIGRATION_OBJECT_STORE_DOWNLOAD_RETRY_INITIAL_MS, signal);
        continue;
      }
      const planned = plan.chunks.map((chunk) => {
        const expected = control.bundle.chunks[chunk.index];
        if (!expected || chunk.method !== "GET" || chunk.sizeBytes !== expected.sizeBytes || chunk.sha256 !== expected.sha256) {
          throw new Error("MIGRATION_CHUNK_PLAN_MISMATCH");
        }
        return { chunk, expected };
      });
      await forEachWithConcurrency(planned, MIGRATION_TARGET_CHUNK_DOWNLOAD_CONCURRENCY, async ({ chunk, expected }) => {
        await this.downloadResumableChunkWithRetry(lease, control, chunk, chunksDirectory, signal);
        await this.reportResumableChunkReceipt(lease, "target", expected, null, signal, "/precopy");
      });
    }
  }

  /** GET /precopy/chunks (target only): pass 1's chunks this target has no receipt for. */
  private async fetchMigrationPrecopyChunkPlan(
    lease: AgentMigrationTransportLeaseMessage,
    signal: AbortSignal,
  ): Promise<{
    complete: boolean;
    chunks: Array<{ index: number; sizeBytes: number; sha256: string; method: "PUT" | "GET"; url: string }>;
  }> {
    const url = this.migrationResumableControlUrl(lease, "/precopy/chunks");
    url.searchParams.set("cursor", "0");
    const response = await this.fetchResumableTransferWithRetry(lease, "chunk_plan", false, signal, () => daemonFetch(url, {
      method: "GET",
      headers: this.migrationResumableControlHeaders(lease),
      signal,
    }));
    if (!response.ok) throw await migrationStepResponseError("MIGRATION_CHUNK_PLAN_FAILED", response, "precopy");
    const body = await response.json() as {
      complete?: boolean;
      migrationGeneration?: string;
      leaseId?: string;
      chunks?: Array<{ index: number; sizeBytes: number; sha256: string; method: "PUT" | "GET"; url: string }>;
    };
    if (
      body.migrationGeneration !== lease.transportGeneration
      || body.leaseId !== lease.leaseId
      || typeof body.complete !== "boolean"
      || !Array.isArray(body.chunks)
    ) {
      throw new Error("MIGRATION_CHUNK_PLAN_MISMATCH");
    }
    return { complete: body.complete, chunks: body.chunks };
  }

  /** POST /precopy/target-staged; `recorded` false when the Server answers null (too late). */
  private async postMigrationPrecopyTargetStaged(
    lease: AgentMigrationTransportLeaseMessage,
    controlSha256: string,
    signal: AbortSignal,
  ): Promise<{ recorded: boolean }> {
    const response = await daemonFetch(this.migrationResumableControlUrl(lease, "/precopy/target-staged"), {
      method: "POST",
      headers: { ...this.migrationResumableControlHeaders(lease), "Content-Type": "application/json" },
      body: JSON.stringify({ migrationGeneration: lease.transportGeneration, controlSha256 }),
      signal,
    });
    if (!response.ok) throw await migrationStepResponseError("MIGRATION_PRECOPY_TARGET_STAGED_FAILED", response, "precopy");
    const body = await response.json() as { targetStagedAt?: unknown };
    return { recorded: typeof body.targetStagedAt === "string" };
  }

  /** POST /precopy/target-failed: pass 1 ends on the Server, so the source stops waiting. Best effort. */
  private async postMigrationPrecopyTargetFailed(
    lease: AgentMigrationTransportLeaseMessage,
    reason: Parameters<AgentMigrationPrecopyTargetDeps["reportFailed"]>[0],
    signal: AbortSignal,
  ): Promise<{ targetStagedAt: string | null }> {
    const response = await daemonFetch(this.migrationResumableControlUrl(lease, "/precopy/target-failed"), {
      method: "POST",
      headers: { ...this.migrationResumableControlHeaders(lease), "Content-Type": "application/json" },
      body: JSON.stringify({ migrationGeneration: lease.transportGeneration, reason }),
      signal,
    });
    if (!response.ok) throw await migrationStepResponseError("MIGRATION_PRECOPY_TARGET_FAILED_REPORT_FAILED", response, "precopy");
    const body = await response.json().catch(() => null) as { targetStagedAt?: unknown } | null;
    return { targetStagedAt: typeof body?.targetStagedAt === "string" ? body.targetStagedAt : null };
  }

  private async downloadAndCommitResumableMigrationBundleAfterKey(
    lease: AgentMigrationTransportLeaseMessage,
    run: MigrationTransferRunState,
    targetKey: { keyPair: AgentMigrationTargetKeyPair; keyPath: string } | null,
    precopyStaging: { stop(): Promise<void> } | null,
  ): Promise<void> {
    const signal = run.controller.signal;
    // Both durations are measured on this machine's clock, so they can be
    // read without subtracting timestamps taken on the source computer.
    const waitStartedAtMs = currentTimeMs();
    const { control, controlSha256 } = await this.waitForResumableControl(lease, signal);
    const generationRootPath = agentMigrationGenerationRootPath(this.slockHome, lease.migrationId, lease.transportGeneration);
    // Pass 2 names the pass 1 it is a delta of (`precopy`): it merges into
    // the staging. Otherwise it is whole, and the staging goes before pass 2's
    // chunks come, so the disk holds one copy.
    if (precopyStaging) await precopyStaging.stop();
    const precopyMerge = control.precopy !== undefined;
    if (precopyStaging && !precopyMerge) await removeAgentMigrationPrecopyStaging(generationRootPath);
    const controlReceivedAtMs = currentTimeMs();
    this.recordDaemonEvent("daemon.migration_transport.resumable", {
      ...migrationTraceIdentityAttrs(lease, "control_wait"),
      outcome: "control_received",
      chunk_count: control.bundle.chunks.length,
      duration_ms: controlReceivedAtMs - waitStartedAtMs,
    });
    if (
      control.identity.migrationId !== lease.migrationId
      || control.identity.migrationGeneration !== lease.transportGeneration
      || control.identity.leaseId !== lease.leaseId
      || control.identity.agentId !== lease.agentId
      || control.identity.targetMachineId !== lease.targetMachineId
    ) {
      throw new Error("MIGRATION_CONTROL_IDENTITY_MISMATCH");
    }
    const bundleOpener = this.openMigrationBundle(lease, control, targetKey);
    const bundleEncryption = bundleOpener ? "aead-v1" : "none";
    const finalWorkspacePath = path.join(this.agentsDataDir, lease.agentId);
    let residue = await classifyAgentMigrationTargetResidue({
      control,
      controlSha256,
      slockHome: this.slockHome,
      finalWorkspacePath,
    });
    const alreadyCommitted = residue.classification === "complete-old-copy"
      && residue.committed !== undefined
      && commitMarkerMatches(residue.committed, control, controlSha256);
    // Tenny on #17750: the Server can hold "staged" while this target has no
    // staging (a lost staged answer, the janitor, a lost disk, a restart
    // mid-merge). A delta is never placed as a whole workspace: refused here,
    // before anything is downloaded or moved aside, and the move fails before
    // the flip with the source's workspace as it was.
    if (precopyMerge && !alreadyCommitted && !(await readAgentMigrationPrecopyStagingFor(generationRootPath, control))) {
      this.recordDaemonEvent("daemon.migration_transport.precopy", {
        ...migrationTraceIdentityAttrs(lease, "precopy"),
        outcome: "delta_refused",
        reason: "staging_missing",
      }, "error");
      throw new AgentMigrationPrecopyStagingMissingError();
    }
    const staleWorkspace = residue.classification === "user-owned"
      || (residue.classification === "complete-old-copy"
        && residue.committed
        && !commitMarkerMatches(residue.committed, control, controlSha256));
    if (staleWorkspace) {
      // Until the flip the server keeps authority on the source, so this
      // directory is not the agent's live workspace, unless the agent is
      // somehow running here, in which case nothing is touched.
      if (this.agentHosts.getRunningAgentIds().includes(lease.agentId)) {
        throw new Error("MIGRATION_WORKSPACE_ALREADY_EXISTS");
      }
      const { quarantinePath } = await quarantinePreexistingAgentWorkspace({
        slockHome: this.slockHome,
        dataDir: this.agentsDataDir,
        agentId: lease.agentId,
        migrationId: lease.migrationId,
      });
      this.recordDaemonEvent("daemon.migration_transport.resumable", {
        ...migrationTraceIdentityAttrs(lease, "chunk_download"),
        outcome: "preexisting_workspace_quarantined",
        residue_class: residue.classification,
        quarantine_path_present: Boolean(quarantinePath),
      });
      residue = await classifyAgentMigrationTargetResidue({
        control,
        controlSha256,
        slockHome: this.slockHome,
        finalWorkspacePath,
      });
    }
    const chunksDirectory = path.join(residue.generationRootPath, "chunks");
    const missing = new Set(await missingAgentMigrationChunks({ control, chunksDirectory }));
    for (const chunk of control.bundle.chunks) {
      if (!missing.has(chunk.index)) {
        await this.reportResumableChunkReceipt(lease, "target", chunk, null, signal);
      }
    }
    while (true) {
      signal.throwIfAborted();
      const plan = await this.fetchResumableChunkPlan(lease, "target", signal);
      if (plan.complete) break;
      if (plan.chunks.length === 0) {
        await waitForAmbientBackoff(MIGRATION_OBJECT_STORE_DOWNLOAD_RETRY_INITIAL_MS, signal);
        continue;
      }
      const planned = plan.chunks.map((chunk) => {
        const expected = control.bundle.chunks[chunk.index];
        if (
          !expected
          || chunk.method !== "GET"
          || chunk.sizeBytes !== expected.sizeBytes
          || chunk.sha256 !== expected.sha256
        ) {
          throw new Error("MIGRATION_CHUNK_PLAN_MISMATCH");
        }
        return { chunk, expected };
      });
      await forEachWithConcurrency(planned, MIGRATION_TARGET_CHUNK_DOWNLOAD_CONCURRENCY, async ({ chunk, expected }) => {
        await this.downloadResumableChunkWithRetry(lease, control, chunk, chunksDirectory, signal);
        await this.reportResumableChunkReceipt(lease, "target", expected, null, signal);
      });
    }
    this.recordDaemonEvent("daemon.migration_transport.resumable", {
      ...migrationTraceIdentityAttrs(lease, "chunk_download"),
      outcome: "chunks_downloaded",
      bundle_encryption: bundleEncryption,
      chunk_count: control.bundle.chunks.length,
      duration_ms: currentTimeMs() - controlReceivedAtMs,
    });

    const targetImport = await this.fetchMigrationTargetImportView(lease.migrationId);
    if (targetImport.migrationRef !== lease.migrationRef) {
      throw new Error("MIGRATION_TARGET_IMPORT_REF_MISMATCH");
    }
    await this.writeMigrationCancellationMarker(lease, run, finalWorkspacePath);
    signal.throwIfAborted();
    const started = await this.postMigrationTargetImportStep(
      lease.migrationId,
      "start-transfer",
      { migrationGeneration: targetImport.migrationGeneration },
    );
    run.workspacePlacementStarted = true;
    await this.writeMigrationCancellationMarker(lease, run, finalWorkspacePath);
    const committed = precopyMerge && !alreadyCommitted
      ? await this.mergeAndCommitMigrationPrecopy(lease, control, controlSha256, {
        chunksDirectory,
        generationRootPath,
        finalWorkspacePath,
        targetKey,
        ...(bundleOpener ? { bundleOpener } : {}),
      }, signal)
      : await stageAndCommitAgentMigrationResumableBundle({
        control,
        controlSha256,
        slockHome: this.slockHome,
        chunksDirectory,
        finalWorkspacePath,
        ...(bundleOpener ? { bundleOpener } : {}),
      }, {
        traceStep: (step, work) => this.traceMigrationPlacementStep(lease, control, step, work),
      });
    run.workspacePlaced = true;
    // Placed: a restart takes the already-committed path, which needs no key
    // (§5.5), so the key goes now and the chunks left on disk are ciphertext only.
    if (targetKey) await removeAgentMigrationTargetKey(targetKey.keyPath);
    await this.writeMigrationCancellationMarker(lease, run, finalWorkspacePath);
    signal.throwIfAborted();
    const flipped = await this.postMigrationTargetImportStep(
      lease.migrationId,
      "flip-machine",
      { migrationGeneration: started.migrationGeneration },
    );
    run.flipCommitted = true;
    await this.writeMigrationCancellationMarker(lease, run, finalWorkspacePath);
    signal.throwIfAborted();
    // Symlinks Windows refused to create here (EPERM), recorded before the commit.
    const skippedLinks = await readAgentMigrationSkippedLinks(residue.generationRootPath);
    const reportsSkippedLinks = skippedLinks.count > 0 && this.serverAcceptsMigrationSkippedLinks();
    if (skippedLinks.count > 0) {
      this.recordDaemonEvent("daemon.migration_transport.resumable", {
        ...migrationTraceIdentityAttrs(lease, "arrival_report"),
        outcome: "links_skipped",
        skipped_link_count: skippedLinks.count,
        skipped_links_reported: reportsSkippedLinks,
      });
    }
    const reportPath = path.join(residue.generationRootPath, "arrival-report-v2.json");
    const reportPayload = `${JSON.stringify({
      schemaVersion: "agent-arrival/v2",
      migrationId: lease.migrationId,
      migrationGeneration: lease.transportGeneration,
      agentId: lease.agentId,
      sourceMachineId: control.identity.sourceMachineId,
      targetMachineId: control.identity.targetMachineId,
      controlSha256,
      bundleSha256: control.bundle.sha256,
      chunkCount: control.bundle.chunks.length,
      commitOutcome: committed.outcome,
      residueClass: residue.classification,
      finalWorkspacePath: committed.finalWorkspacePath,
      ...(skippedLinks.count > 0 ? { skippedLinks } : {}),
      arrivedAt: currentDate().toISOString(),
    })}\n`;
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(reportPath, reportPayload, { mode: 0o600 });
    const reportSha256 = createHash("sha256").update(reportPayload).digest("hex");
    await this.postMigrationTargetImportStep(
      lease.migrationId,
      "arrived",
      {
        migrationGeneration: flipped.migrationGeneration,
        reportPath,
        reportSha256,
        ...(reportsSkippedLinks ? { skippedLinks } : {}),
      },
    );
    await rm(this.migrationCancellationDirectory(lease.sessionId), { recursive: true, force: true });
    // Arrived and flipped: the Server no longer asks this generation for its
    // chunks, so the compressed workspace copy goes; the JSON report stays.
    const chunksFreedBytes = await removeMigrationGenerationBulk(
      residue.generationRootPath,
      createRaftDiskWalkBudget(),
    ).catch(() => null);
    this.recordDaemonEvent("daemon.migration_transport.resumable", {
      ...migrationTraceIdentityAttrs(lease, "arrival_report"),
      outcome: "committed",
      bundle_encryption: bundleEncryption,
      chunk_count: control.bundle.chunks.length,
      commit_outcome: committed.outcome,
      residue_class: residue.classification,
      ...(chunksFreedBytes === null ? { chunks_removed: false } : { chunks_removed: true, chunks_freed_bytes: chunksFreedBytes }),
    });
  }

  /**
   * Two-pass move, target (agentMigrationPrecopyMerge.ts): pass 2's chunks are
   * verified, merged into the pass-1 staging and checked against the source's
   * final manifest (retransmit rounds through the Server), then the staging
   * is committed as a single pass's is. Same placement steps and traces.
   */
  private async mergeAndCommitMigrationPrecopy(
    lease: AgentMigrationTransportLeaseMessage,
    control: AgentMigrationControlManifest,
    controlSha256: string,
    input: {
      chunksDirectory: string;
      generationRootPath: string;
      finalWorkspacePath: string;
      targetKey: { keyPair: AgentMigrationTargetKeyPair; keyPath: string } | null;
      bundleOpener?: AgentMigrationBundleOpener;
    },
    signal: AbortSignal,
  ): Promise<StageAgentMigrationResumableBundleResult> {
    await this.traceMigrationPlacementStep(lease, control, "verify", async () => {
      const missing = await missingAgentMigrationChunks({ control, chunksDirectory: input.chunksDirectory });
      if (missing.length > 0) throw new Error(`MIGRATION_CHUNKS_MISSING:${missing.join(",")}`);
    });
    const merged = await this.traceMigrationPlacementStep(lease, control, "unpack", () => mergeAgentMigrationPrecopyStaging({
      control,
      chunksDirectory: input.chunksDirectory,
      ...(input.bundleOpener ? { bundleOpener: input.bundleOpener } : {}),
      generationRoot: input.generationRootPath,
      retransmit: (round, entries, finalManifestSha256) =>
        this.fetchMigrationPrecopyRetransmit(lease, input.targetKey, input.generationRootPath, round, entries, finalManifestSha256, signal),
      trace: (outcome, attrs) => this.recordDaemonEvent("daemon.migration_transport.precopy", {
        ...migrationTraceIdentityAttrs(lease, "precopy"),
        outcome,
        ...attrs,
      }, outcome.endsWith("_failed") ? "error" : "ok"),
    }));
    return await this.traceMigrationPlacementStep(lease, control, "commit", () => commitAgentMigrationStagedWorkspace({
      control,
      controlSha256,
      stagingWorkspacePath: merged.stagingWorkspacePath,
      finalWorkspacePath: input.finalWorkspacePath,
      extraction: { entries: merged.entries, bytes: merged.bytes },
      precopyControlSha256: merged.pass1ControlSha256,
      skippedLinks: { generationRootPath: input.generationRootPath, paths: merged.skippedLinks },
    }));
  }

  /**
   * One retransmit round, target side: asks for these final-manifest entries
   * (POST /precopy/retransmit-request), waits for the source's upload (GET
   * /precopy/retransmit/:round, until the lease ends), and downloads its
   * chunks. In the same downtime window: the move is past the stop and
   * before the flip.
   */
  private async fetchMigrationPrecopyRetransmit(
    lease: AgentMigrationTransportLeaseMessage,
    targetKey: { keyPair: AgentMigrationTargetKeyPair; keyPath: string } | null,
    generationRootPath: string,
    round: number,
    entries: number[],
    finalManifestSha256: string,
    signal: AbortSignal,
  ): Promise<AgentMigrationPrecopyRetransmitBundle> {
    const asked = await this.fetchResumableTransferWithRetry(lease, "chunk_plan", false, signal, () => daemonFetch(
      this.migrationResumableControlUrl(lease, "/precopy/retransmit-request"),
      {
        method: "POST",
        headers: { ...this.migrationResumableControlHeaders(lease), "Content-Type": "application/json" },
        body: JSON.stringify({ migrationGeneration: lease.transportGeneration, round, finalManifestSha256, entries }),
        signal,
      },
    ));
    if (!asked.ok) throw await migrationStepResponseError("MIGRATION_PRECOPY_RETRANSMIT_REQUEST_FAILED", asked, "precopy");
    await asked.body?.cancel().catch(() => undefined);
    this.recordDaemonEvent("daemon.migration_transport.precopy", {
      ...migrationTraceIdentityAttrs(lease, "precopy"),
      outcome: "retransmit_requested",
      round,
      asked_count: entries.length,
    });
    type RoundRead = {
      control: AgentMigrationControlManifest;
      controlSha256: string;
      chunks: Array<{ index: number; sizeBytes: number; sha256: string; method: "PUT" | "GET"; url: string }>;
    };
    const ready = await pollMigrationResumableControl<RoundRead>({
      expiresAtMs: Date.parse(lease.expiresAt),
      signal,
      poll: async () => {
        const response = await daemonFetch(this.migrationResumableControlUrl(lease, `/precopy/retransmit/${round}`), {
          method: "GET",
          headers: this.migrationResumableControlHeaders(lease),
          signal,
        });
        if (!response.ok) {
          if (isRetryableMigrationObjectStoreDownloadStatus(response.status)) {
            await response.body?.cancel().catch(() => undefined);
            return null;
          }
          throw await migrationStepResponseError("MIGRATION_PRECOPY_RETRANSMIT_READ_FAILED", response, "precopy");
        }
        const body = await response.json() as { complete?: unknown } & Partial<RoundRead>;
        return body.complete === true && body.control && typeof body.controlSha256 === "string" && Array.isArray(body.chunks)
          ? { control: body.control, controlSha256: body.controlSha256, chunks: body.chunks }
          : null;
      },
    });
    const { control } = ready;
    if (validateAgentMigrationControlManifest(control).sha256 !== ready.controlSha256) throw new Error("MIGRATION_CONTROL_DIGEST_MISMATCH");
    if (
      control.identity.migrationId !== lease.migrationId
      || control.identity.migrationGeneration !== lease.transportGeneration
      || control.identity.leaseId !== lease.leaseId
      || control.identity.agentId !== lease.agentId
      || control.identity.targetMachineId !== lease.targetMachineId
      || control.precopy !== undefined
    ) {
      throw new Error("MIGRATION_CONTROL_IDENTITY_MISMATCH");
    }
    // Before any download, as for pass 1 and pass 2: an encrypted
    // generation's plaintext round is refused with nothing written.
    const bundleOpener = this.openMigrationBundle(lease, control, targetKey);
    const chunksDirectory = path.join(agentMigrationPrecopyStagingPath(generationRootPath), `retransmit-${round}-chunks`);
    await rm(chunksDirectory, { recursive: true, force: true });
    if (ready.chunks.length !== control.bundle.chunks.length) throw new Error("MIGRATION_CHUNK_PLAN_MISMATCH");
    await forEachWithConcurrency(ready.chunks, MIGRATION_TARGET_CHUNK_DOWNLOAD_CONCURRENCY, async (chunk) => {
      const expected = control.bundle.chunks[chunk.index];
      if (!expected || chunk.method !== "GET" || chunk.sizeBytes !== expected.sizeBytes || chunk.sha256 !== expected.sha256) {
        throw new Error("MIGRATION_CHUNK_PLAN_MISMATCH");
      }
      await this.downloadResumableChunkWithRetry(lease, control, chunk, chunksDirectory, signal);
    });
    return { control, chunksDirectory, ...(bundleOpener ? { bundleOpener } : {}) };
  }

  /**
   * Two-pass move, source: after pass 2's upload, answers the target's
   * retransmit rounds (§00.6 (1)) until the Server says none can come any
   * more (past the flip, the move ended, or the lease ran out). The workspace
   * is only read. A round asked about another final manifest, or one that
   * cannot be uploaded, fails this run (and so the move, before the flip).
   */
  private async serveMigrationPrecopyRetransmits(
    lease: AgentMigrationTransportLeaseMessage,
    workspacePath: string,
    finalManifestPath: string,
    finalManifestSha256: string,
    signal: AbortSignal,
  ): Promise<void> {
    const expiresAtMs = Date.parse(lease.expiresAt);
    const served = new Set<number>();
    let delayMs = MIGRATION_CONTROL_WAIT_RETRY_INITIAL_MS;
    while (currentTimeMs() < expiresAtMs) {
      signal.throwIfAborted();
      const response = await daemonFetch(this.migrationResumableControlUrl(lease, "/precopy/retransmit-request"), {
        method: "GET",
        headers: this.migrationResumableControlHeaders(lease),
        signal,
      }).catch((error: unknown) => {
        signal.throwIfAborted();
        return error instanceof Error ? error : new Error(String(error));
      });
      if (!(response instanceof Error)) {
        // 410: the move ended (failed, cancelled or completed); 409: not
        // offered or not open. Either way nothing more can be asked.
        if (response.status === 410 || response.status === 409 || response.status === 404) {
          await response.body?.cancel().catch(() => undefined);
          return;
        }
        if (response.ok) {
          const body = await response.json() as {
            open?: unknown;
            request?: { round?: unknown; finalManifestSha256?: unknown; entries?: unknown } | null;
          };
          if (body.open !== true) return;
          const request = body.request;
          if (request && typeof request.round === "number" && !served.has(request.round)) {
            if (request.finalManifestSha256 !== finalManifestSha256 || !Array.isArray(request.entries)) {
              throw new Error("MIGRATION_PRECOPY_RETRANSMIT_INVALID");
            }
            await this.uploadMigrationPrecopyRetransmit(lease, workspacePath, finalManifestPath, request.round, request.entries as number[], signal);
            served.add(request.round);
            delayMs = MIGRATION_CONTROL_WAIT_RETRY_INITIAL_MS;
            continue;
          }
        } else {
          await response.body?.cancel().catch(() => undefined);
        }
      }
      await waitForAmbientBackoff(Math.min(delayMs, Math.max(1, expiresAtMs - currentTimeMs())), signal);
      delayMs = Math.min(delayMs * 2, MIGRATION_CONTROL_WAIT_RETRY_MAX_MS);
    }
  }

  /** One retransmit round, source side: the entries' current bytes, sealed afresh, uploaded, then the round's control. */
  private async uploadMigrationPrecopyRetransmit(
    lease: AgentMigrationTransportLeaseMessage,
    workspacePath: string,
    finalManifestPath: string,
    round: number,
    entries: number[],
    signal: AbortSignal,
  ): Promise<void> {
    const paths = await readAgentMigrationPrecopyFinalPaths(finalManifestPath, entries);
    const sealer = lease.bundleEncryption ? await this.createMigrationBundleSealer(lease, signal) : null;
    try {
      const built = await streamAgentMigrationPathListBundle({
        agentId: lease.agentId,
        migrationId: lease.migrationId,
        migrationGeneration: lease.transportGeneration,
        leaseId: lease.leaseId,
        sourceMachineId: lease.sourceMachineId,
        targetMachineId: lease.targetMachineId,
        workspacePath,
        paths,
        maxBytes: lease.maxBytes,
        signal,
        ...(sealer ? { encryption: sealer } : {}),
        uploadChunk: (chunk, bytes) => this.uploadMigrationPrecopyRetransmitChunk(lease, round, chunk, bytes, signal),
      });
      const response = await daemonFetch(this.migrationResumableControlUrl(lease, `/precopy/retransmit/${round}/control`), {
        method: "POST",
        headers: { ...this.migrationResumableControlHeaders(lease), "Content-Type": "application/json" },
        body: JSON.stringify({ migrationGeneration: lease.transportGeneration, leaseId: lease.leaseId, control: built.control }),
        signal,
      });
      if (!response.ok) throw await migrationStepResponseError("MIGRATION_PRECOPY_RETRANSMIT_CONTROL_FAILED", response, "precopy");
      const answer = await response.json() as { controlSha256?: unknown };
      if (answer.controlSha256 !== built.controlSha256) throw new Error("MIGRATION_CONTROL_DIGEST_MISMATCH");
      this.recordDaemonEvent("daemon.migration_transport.precopy", {
        ...migrationTraceIdentityAttrs(lease, "precopy"),
        outcome: "retransmit_uploaded",
        round,
        asked_count: entries.length,
        packed_count: built.packedCount,
        unsafe_parent_count: built.unsafeParentCount,
        chunk_count: built.control.bundle.chunks.length,
      });
    } finally {
      sealer?.dispose();
    }
  }

  private async uploadMigrationPrecopyRetransmitChunk(
    lease: AgentMigrationTransportLeaseMessage,
    round: number,
    chunk: AgentMigrationControlChunk,
    bytes: Buffer,
    signal: AbortSignal,
  ): Promise<void> {
    const prepareResponse = await this.fetchResumableTransferWithRetry(lease, "chunk_plan", false, signal, () => daemonFetch(
      this.migrationResumableControlUrl(lease, `/precopy/retransmit/${round}/stream-chunks/${chunk.index}`),
      {
        method: "POST",
        headers: { ...this.migrationResumableControlHeaders(lease), "Content-Type": "application/json" },
        body: JSON.stringify({ migrationGeneration: lease.transportGeneration, leaseId: lease.leaseId, sizeBytes: chunk.sizeBytes, sha256: chunk.sha256 }),
        signal,
      },
    ));
    if (!prepareResponse.ok) throw await migrationStepResponseError("MIGRATION_CHUNK_PLAN_FAILED", prepareResponse, "chunk_plan");
    const prepared = await prepareResponse.json() as { uploaded?: boolean; url?: string | null };
    if (prepared.uploaded === true) return;
    if (typeof prepared.url !== "string" || !prepared.url) throw new Error("MIGRATION_CHUNK_PLAN_MISMATCH");
    const uploadUrl = assertAgentMigrationObjectUrl(prepared.url);
    const upload = await this.fetchResumableTransferWithRetry(lease, "chunk_upload", false, signal, () => daemonFetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream", "Content-Length": String(chunk.sizeBytes) },
      body: bytes as Uint8Array<ArrayBuffer>,
      signal,
    }), uploadUrl);
    if (!upload.ok) throw new Error(`MIGRATION_CHUNK_UPLOAD_FAILED:${upload.status}`);
    await upload.body?.cancel().catch(() => undefined);
  }

  /**
   * Target: the lease and the manifest must agree. An encrypted generation's
   * manifest without an `encryption` block is a downgrade and is refused
   * whatever the phase; a plaintext generation's encrypted manifest cannot be
   * opened (no key was made). Opening checks the recipient key is this
   * generation's and unwraps DK (MIGRATION_BUNDLE_DECRYPT_FAILED otherwise).
   */
  private openMigrationBundle(
    lease: AgentMigrationTransportLeaseMessage,
    control: AgentMigrationControlManifest,
    targetKey: { keyPair: AgentMigrationTargetKeyPair; keyPath: string } | null,
  ): AgentMigrationBundleOpener | null {
    if (!control.encryption) {
      if (targetKey || this.migrationBundleEncryptionRequired()) throw this.refusePlaintextMigration(lease, "manifest");
      return null;
    }
    if (!targetKey) throw new Error("MIGRATION_BUNDLE_DECRYPT_FAILED");
    return openAgentMigrationBundleEncryption({ control, keyPair: targetKey.keyPair });
  }

  private async traceMigrationPlacementStep<T>(
    lease: AgentMigrationTransportLeaseMessage,
    control: AgentMigrationControlManifest,
    step: AgentMigrationPlacementStep,
    work: () => Promise<T>,
  ): Promise<T> {
    const span = this.tracer.startSpan("daemon.migration_transport.placement", {
      parent: getActiveTraceContext(),
      surface: "daemon",
      kind: "internal",
      attrs: {
        ...migrationTraceIdentityAttrs(lease, step),
        chunk_count: control.bundle.chunks.length,
        file_count: control.archive.entryCount,
        expanded_bytes: control.archive.expandedBytes,
      },
    });
    try {
      const result = await work();
      span.end("ok", { attrs: { outcome: "ok" } });
      return result;
    } catch (err) {
      span.end("error", { attrs: { outcome: "failed", error_class: errorClassOf(err) } });
      throw err;
    }
  }

  private async waitForResumableControl(
    lease: AgentMigrationTransportLeaseMessage,
    signal: AbortSignal,
  ): Promise<{
    control: AgentMigrationControlManifest;
    controlSha256: string;
  }> {
    return await pollMigrationResumableControl({
      expiresAtMs: Date.parse(lease.expiresAt),
      signal,
      poll: () => this.fetchResumableControlOnce(lease, signal),
    });
  }

  /** One control poll: the control once the upload is complete, null to poll again; throws to stop. */
  private async fetchResumableControlOnce(
    lease: AgentMigrationTransportLeaseMessage,
    signal: AbortSignal,
  ): Promise<{ control: AgentMigrationControlManifest; controlSha256: string } | null> {
    const url = this.migrationResumableControlUrl(lease, "/control");
    url.searchParams.set("role", "target");
    const response = await daemonFetch(url, {
      method: "GET",
      headers: this.migrationResumableControlHeaders(lease),
      signal,
    });
    if (response.ok) {
      const body = await response.json() as {
        control?: AgentMigrationControlManifest;
        controlSha256?: string;
        uploadComplete?: boolean;
      };
      if (body.control && body.controlSha256 && body.uploadComplete) {
        const validated = validateAgentMigrationControlManifest(body.control);
        if (validated.sha256 !== body.controlSha256) {
          throw new Error("MIGRATION_CONTROL_DIGEST_MISMATCH");
        }
        return { control: body.control, controlSha256: body.controlSha256 };
      }
    } else if (response.status !== 409 && !isRetryableMigrationObjectStoreDownloadStatus(response.status)) {
      throw await migrationStepResponseError(
        "MIGRATION_CONTROL_DOWNLOAD_FAILED",
        response,
        "control_wait",
      );
    }
    return null;
  }

  private async fetchResumableChunkPlan(
    lease: AgentMigrationTransportLeaseMessage,
    role: "source" | "target",
    signal: AbortSignal,
  ): Promise<{
    complete: boolean;
    chunks: Array<{ index: number; sizeBytes: number; sha256: string; method: "PUT" | "GET"; url: string }>;
  }> {
    const url = this.migrationResumableControlUrl(lease, "/chunks");
    url.searchParams.set("role", role);
    url.searchParams.set("cursor", "0");
    const response = await this.fetchResumableTransferWithRetry(
      lease,
      "chunk_plan",
      false,
      signal,
      () => daemonFetch(url, {
        method: "GET",
        headers: this.migrationResumableControlHeaders(lease),
        signal,
      }),
    );
    if (!response.ok) {
      throw await migrationStepResponseError(
        "MIGRATION_CHUNK_PLAN_FAILED",
        response,
        "chunk_plan",
      );
    }
    const body = await response.json() as {
      complete?: boolean;
      migrationGeneration?: string;
      leaseId?: string;
      chunks?: Array<{ index: number; sizeBytes: number; sha256: string; method: "PUT" | "GET"; url: string }>;
    };
    if (
      body.migrationGeneration !== lease.transportGeneration
      || body.leaseId !== lease.leaseId
      || typeof body.complete !== "boolean"
      || !Array.isArray(body.chunks)
    ) {
      throw new Error("MIGRATION_CHUNK_PLAN_MISMATCH");
    }
    return { complete: body.complete, chunks: body.chunks };
  }

  private async reportResumableChunkReceipt(
    lease: AgentMigrationTransportLeaseMessage,
    role: "source" | "target",
    chunk: { index: number; sizeBytes: number; sha256: string },
    etag: string | null,
    signal: AbortSignal,
    routePrefix: "" | "/precopy" = "",
  ): Promise<void> {
    const response = await this.fetchResumableTransferWithRetry(
      lease,
      "chunk_receipt",
      false,
      signal,
      () => daemonFetch(
        this.migrationResumableControlUrl(lease, `${routePrefix}/chunks/${chunk.index}/receipt`),
        {
          method: "POST",
          headers: {
            ...this.migrationResumableControlHeaders(lease),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            role,
            migrationGeneration: lease.transportGeneration,
            leaseId: lease.leaseId,
            chunkIndex: chunk.index,
            sizeBytes: chunk.sizeBytes,
            sha256: chunk.sha256,
            ...(etag ? { etag } : {}),
          }),
          signal,
        },
      ),
    );
    if (!response.ok) {
      throw await migrationStepResponseError(
        "MIGRATION_CHUNK_RECEIPT_FAILED",
        response,
        "chunk_receipt",
      );
    }
  }

  /**
   * Download and store one chunk. `fetchResumableTransferWithRetry` only covers
   * getting the response headers; a connection that drops while the body is
   * streaming throws from the pipeline instead, so retry the whole chunk here
   * until the lease expires, but only for network-stream failures
   * (isRetryableChunkBodyError); a digest mismatch gets 3 attempts, and any
   * other error (full disk, permissions, invalid control) fails at once.
   */
  private async downloadResumableChunkWithRetry(
    lease: AgentMigrationTransportLeaseMessage,
    control: AgentMigrationControlManifest,
    chunk: { index: number; url: string },
    chunksDirectory: string,
    signal: AbortSignal,
  ): Promise<void> {
    // Refused before the first request: a plaintext URL fails the transfer, not retried.
    const chunkUrl = assertAgentMigrationObjectUrl(chunk.url);
    const chunkViaProxy = fetchUsesHttpProxy(chunkUrl, process.env);
    const expiresAtMs = Date.parse(lease.expiresAt);
    let attempt = 0;
    let digestMismatches = 0;
    let delayMs = MIGRATION_CHUNK_BODY_RETRY_INITIAL_MS;
    while (true) {
      signal.throwIfAborted();
      attempt += 1;
      const response = await this.fetchResumableTransferWithRetry(
        lease,
        "chunk_download",
        true,
        signal,
        () => daemonFetch(chunkUrl, { method: "GET", signal }),
        chunkUrl,
      );
      if (!response.ok || !response.body) {
        throw new Error(`MIGRATION_CHUNK_DOWNLOAD_FAILED:${response.status}`);
      }
      const body = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream);
      try {
        await verifyAndStoreAgentMigrationChunk({
          control,
          chunkIndex: chunk.index,
          chunk: body,
          chunksDirectory,
        });
        return;
      } catch (error) {
        // verifyAndStore may throw before reading the body; destroying the
        // stream cancels the response so the connection is released.
        body.destroy();
        signal.throwIfAborted();
        if (error instanceof AgentMigrationChunkDigestMismatchError) {
          digestMismatches += 1;
          if (digestMismatches >= MIGRATION_CHUNK_DIGEST_MISMATCH_MAX_ATTEMPTS) throw error;
        } else if (!isRetryableChunkBodyError(error)) {
          throw error;
        }
        const remainingMs = expiresAtMs - currentTimeMs();
        if (remainingMs <= 0) throw error;
        const sleepMs = Math.min(delayMs, remainingMs);
        this.recordDaemonEvent("daemon.migration_transport.resumable", {
          ...migrationTraceIdentityAttrs(lease, "chunk_download"),
          outcome: "retry",
          operation: "chunk_download",
          attempt,
          // A 2xx status marks a body failure: header-level retries never have one.
          http_status: response.status,
          error_class: errorClassOf(error),
          // A network-stream failure: its code and where it stopped (host only, never the URL).
          ...(error instanceof AgentMigrationChunkDigestMismatchError ? {} : {
            error_code: errorCodeOf(error),
            ...fetchNetworkFailureTraceAttrs(fetchNetworkFailureOf(chunkUrl, error, chunkViaProxy)),
          }),
          retry_delay_ms: sleepMs,
        });
        await waitForAmbientBackoff(sleepMs, signal);
        delayMs = Math.min(delayMs * 2, MIGRATION_CHUNK_BODY_RETRY_MAX_MS);
      }
    }
  }

  private async fetchResumableTransferWithRetry(
    lease: AgentMigrationTransportLeaseMessage,
    operation: "chunk_upload" | "chunk_download" | "chunk_plan" | "chunk_receipt",
    retryNotFound: boolean,
    signal: AbortSignal,
    request: () => Promise<Response>,
    /**
     * The presigned object-storage URL of a chunk_upload / chunk_download, for
     * where a request without a response failed (fetchNetworkFailureOf keeps
     * its hostname only; the URL itself is never recorded).
     */
    objectUrl: string | null = null,
  ): Promise<Response> {
    const expiresAtMs = Date.parse(lease.expiresAt);
    let attempt = 0;
    let delayMs = MIGRATION_OBJECT_STORE_DOWNLOAD_RETRY_INITIAL_MS;
    let lastStatus: number | null = null;
    let lastErrorClass: string | null = null;
    // The bounded code under the fetch failure (undici puts it on err.cause): err.name is always TypeError.
    let lastErrorCode: string | null = null;
    let lastNetworkFailure: FetchNetworkFailure | null = null;
    const objectViaProxy = objectUrl ? fetchUsesHttpProxy(objectUrl, process.env) : false;
    let noResponseSinceMs: number | null = null;

    while (currentTimeMs() < expiresAtMs) {
      signal.throwIfAborted();
      attempt += 1;
      try {
        const response = await request();
        noResponseSinceMs = null;
        if (response.ok || !isRetryableResumableMigrationStatus(response.status, retryNotFound)) {
          return response;
        }
        lastStatus = response.status;
        lastErrorClass = null;
        lastErrorCode = null;
        lastNetworkFailure = null;
        await response.body?.cancel().catch(() => undefined);
      } catch (error) {
        signal.throwIfAborted();
        lastStatus = null;
        lastErrorClass = errorClassOf(error);
        lastErrorCode = errorCodeOf(error);
        lastNetworkFailure = objectUrl
          ? fetchNetworkFailureOf(objectUrl, error, objectViaProxy)
          : null;
        noResponseSinceMs ??= currentTimeMs();
        if (
          (operation === "chunk_upload" || operation === "chunk_download")
          && currentTimeMs() - noResponseSinceMs >= MIGRATION_OBJECT_STORE_UNREACHABLE_MS
        ) {
          throw new MigrationObjectStoreUnreachableError(lastNetworkFailure, lastErrorCode, attempt);
        }
      }

      const remainingMs = expiresAtMs - currentTimeMs();
      if (remainingMs <= 0) break;
      const sleepMs = Math.min(delayMs, remainingMs);
      this.recordDaemonEvent("daemon.migration_transport.resumable", {
        ...migrationTraceIdentityAttrs(lease, operation === "chunk_upload"
          ? "chunk_upload"
          : operation === "chunk_download"
            ? "chunk_download"
            : operation === "chunk_plan"
              ? "chunk_plan"
              : "chunk_receipt"),
        outcome: "retry",
        operation,
        attempt,
        http_status: lastStatus,
        error_class: lastErrorClass,
        error_code: lastErrorCode,
        ...fetchNetworkFailureTraceAttrs(lastNetworkFailure ?? undefined),
        retry_delay_ms: sleepMs,
      });
      await waitForAmbientBackoff(sleepMs, signal);
      delayMs = Math.min(delayMs * 2, MIGRATION_OBJECT_STORE_DOWNLOAD_RETRY_MAX_MS);
    }
    throw new Error("MIGRATION_LEASE_EXPIRED");
  }

  private migrationCancellationDirectory(sessionId: string): string {
    return path.join(this.slockHome, "migrations", migrationStatePathSegment(sessionId));
  }

  private migrationCancellationMarkerPath(sessionId: string): string {
    return path.join(this.migrationCancellationDirectory(sessionId), "cancel-state.json");
  }

  private migrationCancellationReceiptPath(sessionId: string): string {
    return path.join(this.migrationCancellationDirectory(sessionId), "cancel-receipt.json");
  }

  private async writeJsonAtomically(filePath: string, value: unknown): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    await rename(temporaryPath, filePath);
  }

  private async writeMigrationCancellationMarker(
    lease: AgentMigrationTransportLeaseMessage,
    run: MigrationTransferRunState,
    finalWorkspacePath: string,
  ): Promise<void> {
    const marker: MigrationCancellationMarker = {
      schemaVersion: "agent-migration-cancel/v1",
      agentId: lease.agentId,
      migrationId: lease.migrationId,
      migrationRef: lease.migrationRef,
      transportGeneration: lease.transportGeneration,
      sessionId: lease.sessionId,
      finalWorkspacePath: path.resolve(finalWorkspacePath),
      workspacePlacementStarted: run.workspacePlacementStarted,
      workspacePlaced: run.workspacePlaced,
      flipCommitted: run.flipCommitted,
    };
    await this.writeJsonAtomically(this.migrationCancellationMarkerPath(lease.sessionId), marker);
  }

  private async readMigrationCancellationMarker(sessionId: string): Promise<MigrationCancellationMarker | null> {
    try {
      const value = JSON.parse(await readFile(this.migrationCancellationMarkerPath(sessionId), "utf8")) as Partial<MigrationCancellationMarker>;
      if (
        value.schemaVersion !== "agent-migration-cancel/v1"
        || typeof value.agentId !== "string"
        || typeof value.migrationId !== "string"
        || typeof value.migrationRef !== "string"
        || typeof value.transportGeneration !== "string"
        || typeof value.sessionId !== "string"
        || typeof value.finalWorkspacePath !== "string"
        || typeof value.workspacePlacementStarted !== "boolean"
        || typeof value.workspacePlaced !== "boolean"
        || typeof value.flipCommitted !== "boolean"
      ) {
        throw new Error("MIGRATION_CANCEL_MARKER_INVALID");
      }
      return value as MigrationCancellationMarker;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  private async readMigrationCancellationReceipt(sessionId: string): Promise<AppliedMigrationCancellationReceipt | null> {
    try {
      const value = JSON.parse(await readFile(this.migrationCancellationReceiptPath(sessionId), "utf8")) as Partial<AppliedMigrationCancellationReceipt>;
      if (
        value.schemaVersion !== "agent-migration-cancel-receipt/v1"
        || typeof value.agentId !== "string"
        || typeof value.migrationId !== "string"
        || typeof value.migrationRef !== "string"
        || typeof value.transportGeneration !== "string"
        || typeof value.cancelGeneration !== "string"
        || (value.role !== "source" && value.role !== "target")
        || (value.outcome !== "cleaned" && value.outcome !== "stopped")
      ) {
        throw new Error("MIGRATION_CANCEL_RECEIPT_INVALID");
      }
      return value as AppliedMigrationCancellationReceipt;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  private async handleMigrationCancellation(message: AgentMigrationCancelMessage): Promise<void> {
    const span = this.tracer.startSpan("daemon.migration_transport.cancel_cleanup", {
      surface: "daemon",
      kind: "internal",
      attrs: {
        role: message.role,
        migration_ref: message.migrationRef,
      },
    });
    const cleaned = await runWithActiveSpan(span, () => this.cleanUpCancelledMigration(message));
    // The move that uploaded is cancelled (this very move, the cancel taken): the agent stays here. A run still
    // under way ends it itself.
    const moving = this.migrationSourceMoving.get(message.agentId);
    if (cleaned && message.role === "source" && moving?.uploadedRun === this.migrationSourceRunKey(message)) {
      this.endMigrationSourceMoving(message.agentId, "cancelled", { onlyAfterRuns: true });
    }
    span.end(cleaned ? "ok" : "error");
  }

  // Returns false when the cleanup failed. The failure is already reported
  // to the server and recorded as a trace event.
  private async cleanUpCancelledMigration(message: AgentMigrationCancelMessage): Promise<boolean> {
    try {
      if (!message.agentId.trim() || !message.migrationId.trim()) throw new Error("MIGRATION_CANCEL_IDENTITY_INVALID");
      if (!/^mig_[A-Za-z0-9_-]{22}$/.test(message.migrationRef)) throw new Error("MIGRATION_CANCEL_REF_INVALID");
      if (!message.transportGeneration.trim()) throw new Error("MIGRATION_TRANSPORT_GENERATION_INVALID");
      if (!message.cancelGeneration.trim()) throw new Error("MIGRATION_CANCEL_GENERATION_INVALID");
      if (!Number.isInteger(message.migrationRevision) || message.migrationRevision < 1) {
        throw new Error("MIGRATION_CANCEL_REVISION_INVALID");
      }
      const sessionKey = message.sessionId ?? message.migrationId;
      const priorReceipt = await this.readMigrationCancellationReceipt(sessionKey);
      if (priorReceipt) {
        if (
          priorReceipt.agentId !== message.agentId
          || priorReceipt.migrationId !== message.migrationId
          || priorReceipt.migrationRef !== message.migrationRef
          || priorReceipt.transportGeneration !== message.transportGeneration
          || priorReceipt.cancelGeneration !== message.cancelGeneration
          || priorReceipt.role !== message.role
        ) {
          throw new Error("MIGRATION_CANCEL_GENERATION_STALE");
        }
        await this.reportMigrationCancellation(message, priorReceipt.outcome);
        return true;
      }

      const matchingRuns = [...this.migrationTransferRuns.values()].filter((run) =>
        run.lease.agentId === message.agentId
        && run.lease.migrationId === message.migrationId
        && run.lease.migrationRef === message.migrationRef
        && run.lease.transportGeneration === message.transportGeneration
        && run.lease.role === message.role
      );
      const activeLeaseMatches = Boolean(
        this.migrationTransferLease?.agentId === message.agentId
        && this.migrationTransferLease?.migrationId === message.migrationId
        && this.migrationTransferLease?.migrationRef === message.migrationRef
        && this.migrationTransferLease?.transportGeneration === message.transportGeneration
        && this.migrationTransferLease?.role === message.role
      );
      for (const run of matchingRuns) run.controller.abort(new Error("MIGRATION_CANCEL_REQUESTED"));
      await Promise.allSettled(matchingRuns.map((run) => run.promise));

      let markerMatches = false;
      if (message.sessionId) {
        const marker = await this.readMigrationCancellationMarker(message.sessionId);
        if (marker) {
          const expectedFinalWorkspacePath = path.resolve(this.agentsDataDir, message.agentId);
          if (
            marker.agentId !== message.agentId
            || marker.migrationId !== message.migrationId
            || marker.migrationRef !== message.migrationRef
            || marker.transportGeneration !== message.transportGeneration
            || marker.sessionId !== message.sessionId
            || path.resolve(marker.finalWorkspacePath) !== expectedFinalWorkspacePath
          ) {
            throw new Error("MIGRATION_CANCEL_MARKER_IDENTITY_MISMATCH");
          }
          markerMatches = true;
          if (
            message.disposition === "pre_flip_source_authoritative"
            && marker.workspacePlacementStarted
            && !marker.flipCommitted
          ) {
            await rm(expectedFinalWorkspacePath, { recursive: true, force: true });
          }
        }
      }
      if (matchingRuns.length === 0 && !activeLeaseMatches && !markerMatches) {
        throw new Error("MIGRATION_CANCEL_GENERATION_UNOBSERVED");
      }
      if (message.sessionId) {
        // The legacy staged bundle and the cancellation marker share this
        // migration-owned directory. Clear it before recreating only the
        // durable idempotency receipt below.
        await rm(this.migrationCancellationDirectory(message.sessionId), { recursive: true, force: true });
      }
      // Resumable chunks, control state, and the arrival report live under
      // the immutable migration + transport-generation root. They remain
      // migration-owned after the authority flip, so both Computers must
      // remove this exact root before acknowledging cancellation. Keep the
      // target workspace separate: post-flip authority stays on the target.
      const cancelledGenerationRoot = path.join(
        this.slockHome,
        "migrations",
        migrationStatePathSegment(message.migrationId),
        migrationStatePathSegment(message.transportGeneration),
      );
      // A pass-1 staging's record goes before its files (Archer, #17756 1).
      await voidAgentMigrationPrecopyStaging(agentMigrationPrecopyStagingPath(cancelledGenerationRoot));
      await rm(cancelledGenerationRoot, { recursive: true, force: true });
      if (message.stopAgent) {
        // #154: any stop (a person's, a delete, a move off this Computer, a lifecycle stop) ends a credential kept for the agent's jobs.
        endAgentDormancy(message.agentId, "stop");
        await this.agentHosts.stopAgent(message.agentId, { wait: true });
      }
      if (activeLeaseMatches) {
        this.migrationTransferLease = null;
        this.emitReadyIfConnected();
      }
      const outcome = message.stopAgent ? "stopped" : "cleaned";
      const receipt: AppliedMigrationCancellationReceipt = {
        schemaVersion: "agent-migration-cancel-receipt/v1",
        agentId: message.agentId,
        migrationId: message.migrationId,
        migrationRef: message.migrationRef,
        transportGeneration: message.transportGeneration,
        cancelGeneration: message.cancelGeneration,
        role: message.role,
        outcome,
      };
      await this.writeJsonAtomically(this.migrationCancellationReceiptPath(sessionKey), receipt);
      await this.reportMigrationCancellation(message, outcome);
      this.recordDaemonEvent("daemon.migration_transport.object_store", {
        stage: "cancel_cleanup",
        outcome: "cancel_acknowledged",
        role: message.role,
        migration_ref: message.migrationRef,
      });
      return true;
    } catch (err) {
      logger.error("[Slock Daemon] Migration cancellation cleanup failed", err);
      this.recordDaemonEvent("daemon.migration_transport.object_store", {
        stage: "cancel_cleanup",
        outcome: "cancel_cleanup_failed",
        role: message.role,
        migration_ref: message.migrationRef,
        error_class: errorClassOf(err),
        error_code: /^(MIGRATION_[A-Z0-9_]+)/.exec(
          err instanceof Error ? err.message : String(err),
        )?.[1],
      }, "error");
      try {
        await this.reportMigrationCancellation(
          message,
          "needs_attention",
          errorClassOf(err),
          err instanceof Error ? err.message : String(err),
        );
      } catch (reportErr) {
        logger.error("[Slock Daemon] Failed to report migration cancellation attention state", reportErr);
      }
      return false;
    }
  }

  private async reportMigrationCancellation(
    message: AgentMigrationCancelMessage,
    outcome: "cleaned" | "stopped" | "needs_attention",
    errorCode?: string,
    errorMessage?: string,
  ): Promise<void> {
    const url = new URL(`/internal/computer/agent-migrations/by-id/${encodeURIComponent(message.migrationId)}/cancel-ack`, this.options.serverUrl);
    const response = await daemonFetch(url, {
      method: "POST",
      headers: {
        ...this.internalComputerHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        migrationRef: message.migrationRef,
        transportGeneration: message.transportGeneration,
        cancelGeneration: message.cancelGeneration,
        role: message.role,
        outcome,
        errorCode,
        errorMessage,
      }),
    });
    if (!response.ok) {
      throw new Error(`MIGRATION_CANCEL_ACK_FAILED:${response.status}`);
    }
  }

  private async reportMigrationTransportLost(lease: AgentMigrationTransportLeaseMessage, err: unknown): Promise<void> {
    const url = new URL(`/internal/computer/agent-migrations/by-id/${encodeURIComponent(lease.migrationId)}/transport-lost`, this.options.serverUrl);
    const response = await daemonFetch(url, {
      method: "POST",
      headers: {
        ...this.internalComputerHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        role: lease.role,
        transferKind: lease.transferKind,
        code: migrationTransferFailureCode(err),
        // Lets the server ignore a stale run after re-provisioning (additive).
        ...(lease.transportGeneration ? { transportGeneration: lease.transportGeneration } : {}),
        detailCode: migrationTransferFailureDetailCode(err),
        message: migrationTransferFailureMessage(err),
      }),
    });
    if (!response.ok) {
      throw new Error(`MIGRATION_TRANSPORT_LOST_REPORT_FAILED:${response.status}`);
    }
    this.recordDaemonEvent("daemon.migration_transport.object_store", {
      ...migrationTraceIdentityAttrs(lease, "transport_lost_report"),
      outcome: "transport_lost_reported",
      migration_id_present: Boolean(lease.migrationId),
    });
  }

  private archiveMigrationSourceWorkspaceSerialized(
    agentId: string,
    migrationId: string,
    migrationCreatedAt?: string,
  ): Promise<AgentMigrationWorkspaceArchiveOutcome> {
    const inFlight = this.migrationSourceArchiveRuns.get(agentId);
    if (inFlight?.migrationId === migrationId) return inFlight.run;
    // A different migration of the same agent waits for the in-flight one:
    // both touch the same source directory and backup root.
    const run = (inFlight?.run.catch(() => undefined) ?? Promise.resolve())
      .then(() => this.assertMigrationSourceWorkspaceArchivable(agentId, migrationCreatedAt))
      .then(() => archiveCompletedAgentMigrationSourceWorkspace({
        slockHome: this.slockHome,
        dataDir: this.agentsDataDir,
        agentId,
        migrationId,
      }))
      .finally(() => {
        if (this.migrationSourceArchiveRuns.get(agentId)?.run === run) {
          this.migrationSourceArchiveRuns.delete(agentId);
        }
      });
    this.migrationSourceArchiveRuns.set(agentId, { migrationId, run });
    return run;
  }

  /**
   * The server checks the holder before asking, but a background retry reaches
   * the daemon after that check committed. The daemon is the last line: never
   * archive a workspace whose agent runs here, or one that a later migration
   * committed onto this computer (the agent moved back).
   */
  private async assertMigrationSourceWorkspaceArchivable(agentId: string, migrationCreatedAt?: string): Promise<void> {
    if (this.agentHosts.getRunningAgentIds().includes(agentId)) {
      throw new Error("MIGRATION_WORKSPACE_ARCHIVE_AGENT_RUNNING");
    }
    const createdAtMs = migrationCreatedAt ? Date.parse(migrationCreatedAt) : Number.NaN;
    if (!Number.isFinite(createdAtMs)) return;
    const marker = await readCommitMarker(path.join(this.agentsDataDir, agentId));
    if (marker && Date.parse(marker.committedAt) > createdAtMs) {
      throw new Error("MIGRATION_WORKSPACE_ARCHIVE_NEWER_OWNER");
    }
  }

  private async fetchMigrationTargetImportView(migrationId: string): Promise<MigrationTargetImportView> {
    const url = new URL(`/internal/computer/agent-migrations/by-id/${encodeURIComponent(migrationId)}`, this.options.serverUrl);
    const response = await daemonFetch(url, {
      method: "GET",
      headers: this.internalComputerHeaders(),
    });
    if (!response.ok) {
      throw new Error(`MIGRATION_TARGET_IMPORT_LOOKUP_FAILED:${response.status}`);
    }
    const body = await response.json() as { migration?: MigrationTargetImportView };
    if (!body.migration) throw new Error("MIGRATION_TARGET_IMPORT_VIEW_MISSING");
    return body.migration;
  }

  private async postMigrationTargetImportStep(
    migrationId: string,
    step: "start-transfer" | "flip-machine" | "arrived",
    body: {
      migrationGeneration: string;
      reportPath?: string;
      reportSha256?: string;
      /** `/arrived` only, when the Server advertises SERVER_CAPABILITY_MIGRATION_SKIPPED_LINKS_V1. */
      skippedLinks?: AgentMigrationSkippedLinks;
    },
  ): Promise<MigrationTargetImportView> {
    return await retryMigrationTargetStep({
      step,
      body,
      post: (attemptBody) => this.postMigrationTargetImportStepOnce(migrationId, step, attemptBody, true),
      fetchView: () => this.fetchMigrationTargetImportView(migrationId),
      onRetry: (error, delayMs) => this.recordDaemonEvent("daemon.migration_transport.target_step", {
        step,
        outcome: "retry",
        error_class: errorClassOf(error),
        delay_ms: delayMs,
      }),
    });
  }

  private async postMigrationTargetImportStepOnce(
    migrationId: string,
    step: "start-transfer" | "flip-machine" | "arrived",
    body: {
      migrationGeneration: string;
      reportPath?: string;
      reportSha256?: string;
      skippedLinks?: AgentMigrationSkippedLinks;
    },
    allowStartGenerationRefresh: boolean,
  ): Promise<MigrationTargetImportView> {
    const url = new URL(`/internal/computer/agent-migrations/by-id/${encodeURIComponent(migrationId)}/${step}`, this.options.serverUrl);
    const response = await daemonFetch(url, {
      method: "POST",
      headers: {
        ...this.internalComputerHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const suffix = await migrationStepErrorSuffix(response);
      if (step === "start-transfer" && response.status === 409 && suffix === "migration_generation_stale" && allowStartGenerationRefresh) {
        const current = await this.fetchMigrationTargetImportView(migrationId);
        if (current.state === "in_transit") return current;
        if (current.state === "ready" && current.migrationGeneration !== body.migrationGeneration) {
          return await this.postMigrationTargetImportStepOnce(migrationId, step, {
            ...body,
            migrationGeneration: current.migrationGeneration,
          }, false);
        }
      }
      throw new Error(`MIGRATION_TARGET_IMPORT_${step.toUpperCase().replace("-", "_")}_FAILED:${response.status}:${suffix}`);
    }
    const responseBody = await response.json() as { migration?: MigrationTargetImportView };
    if (!responseBody.migration) throw new Error("MIGRATION_TARGET_IMPORT_VIEW_MISSING");
    return responseBody.migration;
  }

  private internalComputerHeaders(): Record<string, string> {
    return {
      "Authorization": `Bearer ${this.options.apiKey}`,
      "X-Raft-Client": "daemon-migration-object-store",
    };
  }

  private withDaemonTraceScope(tracer: Tracer): Tracer {
    const scopedTracer = () => createTraceScopeTracer(tracer, this.daemonTraceScope(), {
      spanAttrContracts: DAEMON_CORE_TRACE_ATTR_CONTRACTS,
    });
    return {
      startSpan: (name, options) => scopedTracer().startSpan(name, options),
      emitEvent: (name, options) => scopedTracer().emitEvent(name, options),
    };
  }

  private daemonTraceScope(): TraceScope {
    return {
      resource: {
        daemonVersion: this.daemonVersion,
        computerVersion: this.computerVersion,
        computerBuildSha: this.computerBuildSha,
      },
      actor: {
        serverId: this.observedServerId,
        machineId: this.observedMachineId,
      },
    };
  }

  private observeRuntimeContext(config: AgentConfig): void {
    const ctx = config.runtimeContext;
    if (!this.authenticatedMachineContext) {
      if (ctx?.serverId) this.observedServerId = ctx.serverId;
      if (ctx?.machineId) this.observedMachineId = ctx.machineId;
    }
  }

  /**
   * Same-machine grouping: answer with this machine's hash for the
   * authenticated server only. No context (or a conflicting one) or no
   * readable hardware ID means no reply; the Computer is then not grouped.
   */
  private async replyHostIdentity(): Promise<void> {
    const serverId = this.machineContextConflict ? undefined : this.authenticatedMachineContext?.serverId;
    if (!serverId) {
      this.recordDaemonEvent("daemon.host_identity.skipped", { reason: "no_context" });
      return;
    }
    const hash = await hostIdHash(serverId);
    if (!hash) {
      this.recordDaemonEvent("daemon.host_identity.skipped", { reason: "no_hardware_id" });
      return;
    }
    this.connection.send({ type: "machine:host_identity", hostIdHash: hash });
    this.recordDaemonEvent("daemon.host_identity.sent", {});
  }

  /**
   * The server this daemon serves, for what keeps each server's data apart on
   * a Raft home several per-server daemons share (workspace owner markers,
   * View Context). A managed Computer's runner knows it from its own login
   * (`machineOwnerProvenance`), which a server's frames cannot change; a
   * `machine:context` naming another server is a conflict (null: fail
   * closed). A raw daemon has only its connection's context to go by.
   */
  private localServerId(): string | null {
    if (this.machineContextConflict) return null;
    const provenance = this.options.machineOwnerProvenance;
    if (provenance?.kind === "managed_computer_runner") {
      const bound = this.authenticatedMachineContext?.serverId ?? null;
      return bound !== null && bound !== provenance.serverId ? null : provenance.serverId;
    }
    return this.authenticatedMachineContext?.serverId ?? this.observedServerId;
  }

  /** The server this connection authenticated as, or null before `machine:context` or after a conflict. */
  private boundServerId(): string | null {
    return this.machineContextConflict ? null : this.authenticatedMachineContext?.serverId ?? null;
  }

  private bindAuthenticatedMachineContext(
    context: Extract<ServerToMachineMessage, { type: "machine:context" }>,
  ): void {
    const current = this.authenticatedMachineContext;
    if (current) {
      if (current.machineId === context.machineId && current.serverId === context.serverId) return;
      this.machineContextConflict = true;
      this.scopedAppStorageFactory?.revoke();
      this.scopedAppStorageFactory = null;
      this.scopedAppStorageObserver?.stop();
      this.scopedAppStorageObserver = null;
      this.appInboxes.clear();
      this.recordDaemonEvent("daemon.machine_context.conflict", {
        machine_id_match: current.machineId === context.machineId,
        server_id_match: current.serverId === context.serverId,
      }, "error");
      logger.error("[Daemon] Authenticated machine context changed within one process; App storage is fail-closed until restart");
      return;
    }

    this.authenticatedMachineContext = {
      machineId: context.machineId,
      serverId: context.serverId,
    };
    this.observedMachineId = context.machineId;
    this.observedServerId = context.serverId;
    // #200: a raw daemon learns its server only now: the Worker leftovers its start left alone are taken if they are its server's.
    void this.workerHost?.serverKnown();
    this.scopedAppStorageObserver = createScopedAppStorageObserver({
      clock: this.appScheduleClock,
      trace: (name, attrs, status) => this.recordDaemonEvent(name, attrs, status),
      serverId: context.serverId,
      writerEpoch: this.daemonInstanceId,
    });
    this.scopedAppStorageFactory = createScopedAppStorageFactory({
      slockHome: this.slockHome,
      owner: this.authenticatedMachineContext,
      writerEpoch: this.daemonInstanceId,
      onFailure: (event) => {
        this.recordDaemonEvent("daemon.app_storage.failure", {
          operation: event.operation,
          store: event.store,
          app: event.appId,
          server_id: event.serverId,
          writer_epoch: event.writerEpoch,
          outcome: event.outcome,
          reason: event.reason,
          ...(event.failureInstanceId === undefined
            ? {}
            : { failure_generation: event.failureInstanceId }),
          ...(event.observation === undefined
            ? {}
            : { corruption_class: event.observation }),
        }, "error");
        this.scopedAppStorageObserver?.observe(event);
      },
    });
    this.localScheduleRuntime.bindScopedStorage(this.scopedAppStorageFactory);
    for (const notice of this.procNoticesWaiting.splice(0)) this.noticeProcJob(notice);
    this.recordDaemonEvent("daemon.machine_context.bound", {
      machine_id_present: true,
      server_id_present: true,
    });
  }

  private async requestRunnerCredentialOnce(agentId: string, config: Pick<AgentConfig, "runtime">): Promise<RunnerCredential> {
    const url = runnerCredentialMintUrl(this.options.serverUrl, agentId);
    const res = await daemonFetch(url, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${this.options.apiKey}`,
        "Content-Type": "application/json",
        "X-Raft-Client": "daemon-server-session-worker",
      },
      body: JSON.stringify({
        scopes: RUNNER_CREDENTIAL_SCOPES,
        name: `runner:${config.runtime}:${agentId.slice(0, 8)}`,
      }),
    });

    if (!res.ok) {
      const contentType = res.headers.get("content-type") ?? "";
      let detail = `HTTP ${res.status}`;
      let code: string | null = null;
      if (contentType.includes("application/json")) {
        const body = await res.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
        const error = typeof body?.error === "string" ? body.error : null;
        code = typeof body?.code === "string" ? body.code : null;
        detail = [detail, code, error].filter(Boolean).join(" ");
      }
      throw new RunnerCredentialMintError(detail, {
        code: code ?? "runner_credential_mint_http_error",
        retryable: isRetryableMintHttpFailure(res.status, code),
        status: res.status,
      });
    }

    const credential = parseRunnerCredentialMintBody(await res.json().catch(() => null));
    if (!credential) {
      throw new RunnerCredentialMintError("invalid_agent_credential_payload", {
        code: "invalid_agent_credential_payload",
      });
    }
    return credential;
  }

  private async mintRunnerCredential(
    agentId: string,
    config: AgentConfig,
    parent: TraceContext | null,
  ): Promise<RunnerCredential> {
    if (config.agentCredentialKey) {
      return { apiKey: config.agentCredentialKey, credentialId: config.agentCredentialId ?? null, expiresAt: config.agentCredentialExpiresAt ?? null };
    }
    const span = this.tracer.startSpan("daemon.runner_credential_mint", {
      parent,
      surface: "daemon",
      kind: "client",
      attrs: { agentId, runtime: config.runtime },
    });
    try {
      const credential = await this.mintRunnerCredentialWithRetry(agentId, config, span.context);
      span.end("ok", { attrs: { expires: credential.expiresAt !== null } });
      // #wg-rbac:#27: renewed at its half-life while a launch holds it.
      trackRunnerCredential({ agentId, runtime: config.runtime, credential });
      return credential;
    } catch (err) {
      span.end("error", { attrs: { error_class: errorClassOf(err) } });
      throw err;
    }
  }

  private async mintRunnerCredentialWithRetry(
    agentId: string,
    config: AgentConfig,
    mintSpan: TraceContext,
  ): Promise<RunnerCredential> {
    if (process.env.SLOCK_AGENT_RUNNER_CREDENTIALS_DISABLED === "1") {
      throw new RunnerCredentialMintError("runner credential mint is disabled by SLOCK_AGENT_RUNNER_CREDENTIALS_DISABLED", {
        code: "runner_credentials_disabled",
      });
    }

    // `rfcs/034-slock-credential-rfc.zh.html#section-credential-model`:
    // Computer/server-session worker asks the server to mint an agent-scoped
    // runner credential. New daemon builds must not silently fall back to the
    // legacy `/internal/agent/:id/*` machine-on-behalf data plane. Server is
    // deployed first; daemon binary rollback is the release-safety mechanism.
    // Retry only retryable mint failures, then hard-fail agent:start loudly.
    const mintUrl = runnerCredentialMintUrl(this.options.serverUrl, agentId);
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= RUNNER_CREDENTIAL_MINT_MAX_ATTEMPTS; attempt += 1) {
      try {
        return await this.requestRunnerCredentialOnce(agentId, config);
      } catch (err) {
        lastError = err;
        const detail = runnerCredentialErrorDetail(err, mintUrl);
        this.recordDaemonEvent("daemon.runner_credential_mint.retry", {
          agentId,
          runtime: config.runtime,
          attempt,
          max_attempts: RUNNER_CREDENTIAL_MINT_MAX_ATTEMPTS,
          http_status: detail.status,
          code: detail.code,
          reason: detail.message,
          retryable: detail.retryable,
          ...fetchNetworkFailureTraceAttrs(detail.networkFailure),
        }, detail.retryable && attempt < RUNNER_CREDENTIAL_MINT_MAX_ATTEMPTS ? "ok" : "error", mintSpan);
        if (!detail.retryable || attempt >= RUNNER_CREDENTIAL_MINT_MAX_ATTEMPTS) break;
        await waitForRunnerCredentialRetry();
      }
    }

    const detail = runnerCredentialErrorDetail(lastError, mintUrl);
    this.recordDaemonEvent("daemon.runner_credential_mint.failed", {
      agentId,
      runtime: config.runtime,
      http_status: detail.status,
      code: detail.code,
      reason: detail.message,
      retryable: detail.retryable,
      max_attempts: RUNNER_CREDENTIAL_MINT_MAX_ATTEMPTS,
      ...fetchNetworkFailureTraceAttrs(detail.networkFailure),
    }, "error", mintSpan);
    throw new RunnerCredentialMintError(runnerCredentialMintFailedMessage(detail), {
      code: detail.code,
      retryable: detail.retryable,
      status: detail.status,
      ...(detail.networkFailure ? { networkFailure: detail.networkFailure } : {}),
    });
  }

  private sendDeliveryAck(msg: AgentDeliverMessage, traceparent?: string): void {
    const ackSeq = msg.seq > 0 ? msg.seq : msg.message.seq ?? 0;
    const ack: MachineToServerMessage = {
      type: "agent:deliver:ack",
      agentId: msg.agentId,
      seq: ackSeq,
      deliveryId: msg.deliveryId,
      mentionDelivery: msg.mentionDelivery,
      ...(traceparent ? { traceparent } : {}),
    };
    this.connection.send(ack);
  }

  private sendMentionDeliveryTransition(
    msg: AgentDeliverMessage,
    stage: "daemon_received" | "daemon_pending" | "daemon_drained",
    outcome: "accepted" | "coalesced",
    traceparent?: string,
  ): void {
    if (!msg.mentionDelivery) return;
    this.connection.send({
      type: "agent:delivery:transition",
      agentId: msg.agentId,
      stage,
      outcome,
      mentionDelivery: msg.mentionDelivery,
      ...(traceparent ? { traceparent } : {}),
    });
  }

  /** task #1113: no process and no snapshot — hand the wake back to the Server with the delivery key. */
  private sendDeliveryRejectedNoProcess(msg: AgentDeliverMessage, traceparent?: string): void {
    this.connection.send({
      type: "agent:delivery:rejected",
      agentId: msg.agentId,
      seq: msg.seq > 0 ? msg.seq : msg.message.seq ?? 0,
      ...(msg.deliveryId ? { deliveryId: msg.deliveryId } : {}),
      reason: "no_process",
      ...(msg.mentionDelivery ? { mentionDelivery: msg.mentionDelivery } : {}),
      ...(traceparent ? { traceparent } : {}),
    });
  }

  /** #136: the delivery waits for a busy runtime (renewed every AGENT_DELIVERY_PENDING_RENEW_MS by the host). */
  private sendDeliveryPending(msg: AgentDeliverMessage, traceparent?: string): void {
    this.connection.send({
      type: "agent:delivery:pending",
      agentId: msg.agentId,
      seq: msg.seq > 0 ? msg.seq : msg.message.seq ?? 0,
      ...(msg.deliveryId ? { deliveryId: msg.deliveryId } : {}),
      ...(traceparent ? { traceparent } : {}),
    });
  }

  /** #136: handed back while the agent's deliveries are held; the server keeps it and starts nothing for it. */
  private sendDeliveryRejectedHeld(msg: AgentDeliverMessage, traceparent?: string): void {
    this.connection.send({
      type: "agent:delivery:rejected",
      agentId: msg.agentId,
      seq: msg.seq > 0 ? msg.seq : msg.message.seq ?? 0,
      ...(msg.deliveryId ? { deliveryId: msg.deliveryId } : {}),
      reason: "held",
      ...(msg.mentionDelivery ? { mentionDelivery: msg.mentionDelivery } : {}),
      ...(traceparent ? { traceparent } : {}),
    });
  }

  private sendMentionDeliveryTerminalError(
    msg: AgentDeliverMessage,
    // task #154: single authoritative union from @botiverse/raft-shared
    // (previously a third inline copy that silently lacked REDELIVERY_EXHAUSTED).
    code: MentionDeliveryTerminalErrorCode,
    traceparent?: string,
  ): void {
    if (!msg.mentionDelivery) return;
    this.connection.send({
      type: "agent:delivery:terminal_error",
      agentId: msg.agentId,
      code,
      mentionDelivery: msg.mentionDelivery,
      ...(traceparent ? { traceparent } : {}),
    });
  }

  private rememberAcceptedStartDispatch(receipt: AgentStartAckMessage): void {
    this.acceptedStartDispatches.delete(receipt.startDispatchId);
    this.acceptedStartDispatches.set(receipt.startDispatchId, receipt);
    while (
      this.acceptedStartDispatches.size
      > DaemonCore.START_DISPATCH_RECEIPT_CACHE_SIZE
    ) {
      const oldest = this.acceptedStartDispatches.keys().next().value;
      if (typeof oldest !== "string") break;
      this.acceptedStartDispatches.delete(oldest);
    }
  }

  private sendStartDispatchReceipt(
    receipt: AgentStartAckMessage,
    outcome: "accepted" | "duplicate",
    startSpan: TraceContext,
  ): void {
    this.recordDaemonEvent("daemon.agent.start_dispatch.receipt", {
      agent_id: receipt.agentId,
      launch_id: receipt.launchId,
      start_dispatch_id: receipt.startDispatchId,
      queue_state: receipt.queueState,
      queue_depth: receipt.queueDepth,
      queue_age_ms: receipt.queueAgeMs,
      outcome,
    }, "ok", startSpan);
    this.connection.send({
      ...receipt,
      traceparent: formatTraceparent(startSpan),
    });
  }

  /**
   * RFC 071 outbox: route the agent manager's frames. Evidence frames get the
   * launch's `generation` and go through the outbox. A refusal for blocked
   * storage cannot be stored either, so it is sent best effort.
   */
  private routeAgentManagerFrame(msg: MachineToServerMessage, connection: DaemonConnection): void {
    // Being moved away: the hold's release is kept until the move lets the agent go (migrationSourceMoving).
    const moving = msg.type === "agent:delivery:hold" && msg.state === "released" ? this.migrationSourceMoving.get(msg.agentId) : undefined;
    if (moving && msg.type === "agent:delivery:hold") {
      moving.release = msg;
      this.recordDaemonEvent("daemon.agent.delivery_hold.release_deferred", {
        agentId: msg.agentId,
        launchId: msg.launchId,
        delivery_hold_reason: msg.reason,
        outcome: "deferred",
      });
      return;
    }
    // A newer hold frame of the agent (a host's re-send after a ready, a new hold) supersedes a kept or let-go
    // release: an older release sent after a newer `held` would end that hold.
    if (msg.type === "agent:delivery:hold") {
      this.migrationSourceUnsentReleases.delete(msg.agentId);
      const keeping = this.migrationSourceMoving.get(msg.agentId);
      if (keeping) keeping.release = null;
    }
    // Both hosts' start failures reach the server through here, after the
    // failure's own trace records: flush them now rather than at the next
    // rotation, which a short session never reaches.
    if (isStartFailureFrame(msg)) this.startFailureFlush.request();
    // #proj-runtime:#121: when an agent fails because its configured model left
    // the runtime's catalog, refresh that runtime's catalog immediately so both
    // the failing agent and sibling agents on this Computer flag at once.
    if (msg.type === "agent:activity" && msg.spawnFailure?.reason === "model_unsupported") {
      this.requestModelUnsupportedCatalogRefresh(msg.agentId);
    }
    if (!isOutboxFrame(msg)) {
      connection.send(msg);
      return;
    }
    const generation = this.launchGenerations.get(msg.agentId)?.get(msg.launchId);
    const frame = generation === undefined ? msg : { ...msg, generation };
    // Only to a server that acks: an older one does not understand the reason
    // (it gets no outbox frame; the refusal is queued like any other).
    if (this.serverAcksRuntimeOutcomes && frame.type === "agent:start:outcome" && frame.result.kind === "not_spawned"
      && frame.result.reason === "terminal_failure_outcome_storage_blocked") {
      connection.send(frame);
      return;
    }
    this.runtimeOutcomeOutbox.enqueue(frame);
  }

  private recordLaunchGeneration(msg: AgentStartMessage): void {
    if (!msg.launchId || msg.breakerGeneration === undefined) return;
    const byLaunch = this.launchGenerations.get(msg.agentId) ?? new Map<string, number>();
    byLaunch.set(msg.launchId, msg.breakerGeneration);
    while (byLaunch.size > 32) byLaunch.delete(byLaunch.keys().next().value!);
    this.launchGenerations.set(msg.agentId, byLaunch);
  }

  /**
   * RFC 071 outbox local refusal (see `RuntimeOutcomeOutbox.decideStart`).
   * A known storage failure or lost critical evidence refuses whatever
   * server is attached; only the ack-dependent parts (reserve, backlog-only
   * markers) need an acking server:
   *  - a start (human too) whose open request / epoch cannot be written, or
   *    (acks) with no reserve: `terminal_failure_outcome_storage_blocked`;
   *  - an AUTOMATIC start while the agent is unreliable, or has an un-acked
   *    marker of lost critical evidence no human takeover covers (any
   *    server), or (acks) a backlog-only marker: `terminal_failure_needs_manual`;
   *  - an admitted human start durably clears the unreliable state (the only
   *    way to clear it), records its takeover, and gets a recovery grant
   *    bound to its launch: the only thing that lets it through the spawn /
   *    rebind gate (passed explicitly to `startAgent`).
   */
  private localStartAdmission(msg: AgentStartMessage): OutboxStartAdmission {
    return this.runtimeOutcomeOutbox.admitServerStart(msg.agentId, {
      takeoverEpoch: msg.takeoverEpoch,
      humanStart: msg.humanStart,
      launchId: msg.launchId,
    });
  }

  private reportAgentStartFailure(msg: AgentStartMessage, err: unknown, startSpan?: TraceContext): void {
    if (err instanceof StaleDispatchError) {
      // task #365: already settled `stale_dispatch` where the process would
      // have been created; not a start failure, and the status stays as is.
      this.recordDaemonEvent("daemon.agent.start.stale_dispatch", {
        agentId: msg.agentId,
        launchId: msg.launchId,
        start_dispatch_id: msg.startDispatchId,
        checked_at: "spawn",
      }, "ok", startSpan);
      logger.warn(`[Agent ${msg.agentId}] Refused start ${msg.launchId ?? "(no launch)"} before spawning: claimed against an earlier connection`);
      return;
    }
    // RFC 071: a launch the process manager did not settle (spawned, rebound,
    // or its own not_spawned) failed here before any process existed.
    this.serverStartLedgerService.settleServerStartNotSpawned(
      msg.agentId,
      msg.launchId,
      err instanceof LocalStartRefusedError || err instanceof OarOnlyStartError
        ? (err instanceof LocalStartRefusedError ? err.reason : err.notSpawnedReason)
        : "start_rejected",
    );
    const classification = classifySpawnFailure(err);
    const spawnDiagText = classification.errorText ?? (err instanceof OarOnlyStartError ? undefined : classification.detail);
    const spawnDiagnostics = spawnDiagText ? buildRuntimeErrorDiagnosticEnvelope(spawnDiagText) : null;
    logger.error(`[Agent ${msg.agentId}] Start failed (${classification.reason}): ${classification.detail}`);
    this.recordDaemonEvent("daemon.agent.spawn.failed", {
      agentId: msg.agentId,
      launchId: msg.launchId,
      start_dispatch_id: msg.startDispatchId,
      runtime: msg.config.runtime,
      model: msg.config.model,
      failure_reason: classification.reason,
      failure_classification: classification.reason === "runtime_spawn_failed"
        ? "unclassified_fallback"
        : "classified",
      session_id_present: Boolean(msg.config.sessionId),
      // The shown refusal text (with the way out) where this daemon refused the start itself.
      ...(err instanceof LocalStartRefusedError ? { local_refusal_detail: err.message } : {}),
      ...(err instanceof OarOnlyStartError ? { oar_only_host_reason: err.hostReason } : {}),
      // Structured classification & fingerprint only (no free-form text or URLs;
      // scrubbed excerpts travel on daemon.agent.runtime_start.failed / daemon.agent.oar.fallback).
      ...(spawnDiagnostics
        ? {
          runtime_error_class: spawnDiagnostics.spanAttrs.runtime_error_class,
          runtime_error_fingerprint: spawnDiagnostics.spanAttrs.runtime_error_fingerprint,
          ...(spawnDiagnostics.spanAttrs.runtime_error_http_status !== undefined
            ? { runtime_error_http_status: spawnDiagnostics.spanAttrs.runtime_error_http_status }
            : {}),
        }
        : {}),
      // Variable names only, never values.
      ...(err instanceof AgentEnvVarsNotAllowedError
        ? { refused_variable_names: err.names.join(","), refused_invalid_name_count: err.invalidNameCount }
        : {}),
    }, "error", startSpan);
    // task #1123: the typed reason travels beside the human text so the web
    // picks copy by reason instead of parsing the detail string.
    this.serverStartLedgerService.reportStartFailure(msg.agentId, msg.launchId, classification, msg.config.model);
  }

  /**
   * Reconciler step 11 (`agent:config`): the agent's current config. Dropped
   * when it is malformed or not newer than the last config applied for the
   * agent (AgentConfigRevisions: frames may arrive out of order); otherwise
   * the host that owns the agent takes it. Never a wake: a running session
   * whose runtime spec drifted is stopped once idle, and the next start runs
   * on the new config.
   */
  private handleAgentConfigMessage(msg: Extract<ServerToMachineMessage, { type: "agent:config" }>): void {
    const { agentId, revision } = msg;
    if (!msg.config || typeof msg.config !== "object" || typeof revision !== "number" || !Number.isFinite(revision)) {
      logger.warn(`[Agent ${agentId}] Ignoring malformed agent:config`);
      this.recordDaemonEvent("daemon.agent.config_push", { agentId, outcome: "malformed" }, "error");
      return;
    }
    if (!this.configRevisions.acceptPush(agentId, revision)) {
      const current = this.configRevisions.current(agentId);
      logger.info(`[Agent ${agentId}] Ignoring config revision ${revision}: revision ${current ?? "?"} already applied`);
      this.recordDaemonEvent("daemon.agent.config_push", { agentId, revision, current_revision: current, outcome: "stale_dropped" });
      return;
    }
    if (typeof msg.config.runtime === "string" && msg.config.runtime) {
      this.knownAgentRuntimes.set(agentId, msg.config.runtime);
    }
    this.agentHosts.applyConfig?.(
      agentId,
      withConfigRevision(msg.config, revision),
      revision,
      msg.interrupt === true ? { interrupt: true } : undefined,
    );
    this.localScheduleRuntime.noteMigrationReadiness(agentId, msg.config.migrationReadiness);
  }

  /**
   * Reconciler step 11d: the config revision each running agent applied, for
   * `ready`, so the server sends a push this daemon never got again. The
   * highest one applied (`AgentConfigRevisions.current`): an older start that
   * kept a newer pushed config reports the newer one, so the server never
   * re-sends what the daemon deliberately kept. Agents whose revision is
   * unknown (started by an older server, or before a daemon restart) are left
   * out.
   */
  private runningAgentConfigRevisions(runningAgentIds: readonly string[]): Record<string, number> {
    const revisions: Record<string, number> = {};
    for (const agentId of runningAgentIds) {
      const revision = this.configRevisions.current(agentId);
      if (revision !== undefined) revisions[agentId] = revision;
    }
    return revisions;
  }

  // One consumer span covers the whole start request, including duplicate
  // deliveries. It is passed down by value and never made active, because
  // the agent process started here outlives it.
  private handleAgentStartMessage(msg: AgentStartMessage): void {
    const span = this.tracer.startSpan("daemon.agent.start", {
      parent: parseTraceparent(msg.traceparent),
      surface: "daemon",
      kind: "consumer",
      attrs: {
        agent_id: msg.agentId,
        launch_id: msg.launchId,
        start_dispatch_id: msg.startDispatchId,
        runtime: msg.config.runtime,
        // The runtime CLI's own version as last detected (`runtime_version`
        // elsewhere is the daemon's), so starts can be grouped by it.
        runtime_cli_version: this.lastReadyRuntimeVersions[msg.config.runtime || "claude"] ?? undefined,
      },
    });
    // What its Workers left for it on the Computer it moved from, packed in its workspace (workerMovedHandBack.ts):
    // back in its record first, so a server end report of a launch whose item came in the pack is skipped below,
    // and the start's flush hands the items over, then the deliveries.
    try {
      this.workerHost?.adoptMovedHandBack(msg.agentId);
    } catch (err) {
      logger.warn(`[Agent ${msg.agentId}] Moved Worker hand-back not adopted: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Worker v1: end reports of its Workers it has not taken, wherever they ran (a move took it here): its
    // worker:<name> items (an item of the same launch here already wins), handed over with the start's flush.
    if (Array.isArray(msg.workerEndReports) && msg.workerEndReports.length > 0) {
      try {
        this.workerHost?.addServerEndReports(msg.agentId, msg.workerEndReports);
      } catch (err) {
        logger.warn(`[Agent ${msg.agentId}] Worker end reports not added: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const endWithFailure = (err: unknown) => {
      this.reportAgentStartFailure(msg, err, span.context);
      span.end("error", { attrs: { outcome: "failed", error_class: errorClassOf(err) } });
    };

    if (!msg.startDispatchId) {
      this.startAgentFromMessage(msg, span.context).then(
        () => span.end("ok", { attrs: { outcome: "started" } }),
        endWithFailure,
      );
      return;
    }

    const accepted = this.acceptedStartDispatches.get(msg.startDispatchId);
    if (accepted) {
      this.sendStartDispatchReceipt(accepted, "duplicate", span.context);
      span.end("ok", { attrs: { outcome: "duplicate" } });
      return;
    }
    const accepting = this.acceptingStartDispatches.get(msg.startDispatchId);
    if (accepting) {
      void accepting.then((receipt) => {
        this.sendStartDispatchReceipt(receipt, "duplicate", span.context);
        span.end("ok", { attrs: { outcome: "duplicate" } });
      }).catch((err: unknown) => {
        span.end("error", { attrs: { outcome: "duplicate_failed", error_class: errorClassOf(err) } });
      });
      return;
    }

    let resolveAccepted!: (receipt: AgentStartAckMessage) => void;
    let rejectAccepted!: (err: unknown) => void;
    const acceptance = new Promise<AgentStartAckMessage>((resolve, reject) => {
      resolveAccepted = resolve;
      rejectAccepted = reject;
    });
    // The first receipt path observes failure through startAgentFromMessage;
    // this promise exists only to fan acceptance out to duplicate deliveries.
    void acceptance.catch(() => {});
    this.acceptingStartDispatches.set(msg.startDispatchId, acceptance);
    this.startAgentFromMessage(msg, span.context, (receipt) => {
      this.rememberAcceptedStartDispatch(receipt);
      resolveAccepted(receipt);
      this.sendStartDispatchReceipt(receipt, "accepted", span.context);
    }).then(() => {
      span.end("ok", { attrs: { outcome: "started" } });
    }, (err: unknown) => {
      rejectAccepted(err);
      endWithFailure(err);
    }).finally(() => {
      this.acceptingStartDispatches.delete(msg.startDispatchId!);
    });
  }

  private async startAgentFromMessage(
    msg: AgentStartMessage,
    startSpan: TraceContext,
    onAccepted?: (receipt: AgentStartAckMessage) => void,
  ): Promise<void> {
    // RFC 071: from here this launch owes one final result (spawned, rebound,
    // or not_spawned); reportAgentStartFailure settles it if nothing else did.
    this.recordLaunchGeneration(msg);
    // A start refused at admission already has its result (`admission_full`).
    if (!this.serverStartLedgerService.noteServerStartAccepted(msg.agentId, msg.launchId)) {
      this.reportAgentStartFailure(msg, new Error("Too many starts are still waiting for a result on this agent"), startSpan);
      return;
    }
    // task #365: an automatic start the server claimed against an earlier
    // connection (it left that replica before a reconnect, then arrived late)
    // must not create a process: the server may already have claimed another
    // start on this connection. Refused here at once when already stale; the
    // binding check is where the process is created (the process manager
    // re-checks after the credential mint and any start queue wait). Settled
    // `stale_dispatch` (never counted); the agent's status is left as it is,
    // since a current start may own it.
    const claimedEpoch = msg.type === "agent:start" ? msg.connectionEpochId : undefined;
    if (this.serverStartLedgerService.isStaleClaim(claimedEpoch)) {
      this.serverStartLedgerService.settleServerStartNotSpawned(msg.agentId, msg.launchId, "stale_dispatch");
      this.recordDaemonEvent("daemon.agent.start.stale_dispatch", {
        agentId: msg.agentId,
        launchId: msg.launchId,
        start_dispatch_id: msg.startDispatchId,
      }, "ok", startSpan);
      logger.warn(`[Agent ${msg.agentId}] Refused start ${msg.launchId ?? "(no launch)"}: claimed against an earlier connection`);
      return;
    }
    // RFC 071 outbox local refusal: before the agent counts as starting, so a
    // refused start leaves no starting state behind.
    const admission = this.localStartAdmission(msg);
    if (admission.refusal) throw new LocalStartRefusedError(admission.refusal);
    const recoveryGrant = admission.recoveryGrant;
    this.coreStartingAgentIds.add(msg.agentId);
    // Reminder sync fallback: a starting agent may own reminders that no
    // connect-time snapshot covered (e.g. it arrived by migration after this
    // connection was established). Guarded no-op when already synchronized.
    this.localScheduleRuntime.requestReminderSnapshotIfUnsynchronized(msg.agentId);
    this.localScheduleRuntime.requestAppConfigSnapshotIfMissing(msg.agentId);
    let wakeDeliveryAck: AgentDeliverMessage | null = null;
    let replayDeliveries: AgentDeliverMessage[] = [];
    try {
      this.observeRuntimeContext(msg.config);
      // #wg-rbac:#27: a start the hosts will rebind onto a running (or
      // starting, queued) launch runs on that launch's credential, so none is
      // minted for it; a minted one nothing used would stay valid. Decided
      // with no wait before `startAgent`, as the hosts decide. Should the host
      // still start it afresh, the spawn mints one (`buildSpawnConfig`); a
      // start minted here that ends up rebound is revoked by the host.
      const agentCredential = this.agentHosts.holdsAgentStart(msg.agentId)
        ? null
        : await this.mintRunnerCredential(msg.agentId, msg.config, startSpan);
      // task #1357 item 1: the config carries its revision into every copy,
      // so a Pi session reports the revision it was built from.
      const startConfig = withConfigRevision(msg.config, msg.type === "agent:start" ? msg.configRevision : undefined);
      const config = agentCredential
        ? {
          ...startConfig,
          agentCredentialKey: agentCredential.apiKey,
          agentCredentialId: agentCredential.credentialId,
          ...(agentCredential.expiresAt ? { agentCredentialExpiresAt: agentCredential.expiresAt } : {}),
        }
        : startConfig;

      const pendingDeliveries = this.coreStartPendingDeliveries.get(msg.agentId) || [];
      this.coreStartPendingDeliveries.delete(msg.agentId);
      // Worker v1: what the server picked for this start from a conversation
      // delegated to a Worker (a rebind's wake, catch-up messages, unread
      // counts) is left out of the agent's input and notice. Only filtered
      // (read-only, never throws): the Worker gets its own deliveries from the
      // Server, and nothing here can make the start fail.
      // A message still waiting in its Workers' hand-back is left out too: the
      // hand-back brings it, in order, and the Server's read position has not
      // moved over it (a Worker's reads are never the parent's), so the
      // catch-up would bring it a second time. One handed back already is not
      // left out: the host may have taken it without the model being shown it
      // (a stop in between), and its read position moves only when the model
      // is shown it or the agent reads it, as for any delivery.
      const delegated = (message: AgentMessage) => this.workerHost?.isDelegated(msg.agentId, message) === true
        || this.workerHost?.parentInbox.handBackWaits(msg.agentId, message.message_id) === true;
      let wakeMessage = msg.wakeMessage && !delegated(msg.wakeMessage) ? msg.wakeMessage : undefined;
      const resumeMessages = msg.resumeMessages?.filter((message) => !delegated(message));
      const unreadSummary = this.workerHost ? this.workerHost.withoutDelegatedTargets(msg.agentId, msg.unreadSummary) : msg.unreadSummary;
      let wakeMessageTransient = msg.wakeMessageTransient ?? false;
      replayDeliveries = [...pendingDeliveries];
      // Worker v1: a message of a conversation whose Worker's hand-back still waits never wakes the start
      // itself (its first input would put it ahead of what was handed back): it is delivered after them.
      const behindHandBack = (message: AgentMessage) => this.workerHost?.parentInbox.pendingFor(msg.agentId, formatAgentMessageVisibleTarget(message), new Set()) === true;
      let wakeBehindHandBack: AgentMessage | undefined;
      if (wakeMessage && behindHandBack(wakeMessage)) {
        wakeBehindHandBack = wakeMessage;
        wakeMessage = undefined;
      }
      if (!wakeMessage && !wakeBehindHandBack) {
        const wakeIndex = selectWakeDeliveryIndex(replayDeliveries);
        const wakeDelivery = wakeIndex >= 0 ? replayDeliveries[wakeIndex] : undefined;
        if (wakeDelivery && !behindHandBack(wakeDelivery.message)) {
          replayDeliveries.splice(wakeIndex, 1);
          wakeDeliveryAck = wakeDelivery;
          wakeMessage = wakeDelivery.message;
          wakeMessageTransient = wakeDelivery.transient ?? false;
        }
      }

      // Reconciler step 11: this start's config is as new as its revision.
      this.configRevisions.noteStart(msg.agentId, msg.type === "agent:start" ? msg.configRevision : undefined, config);
      // A start older than an applied config keeps that config's readiness.
      if (!this.configRevisions.isStaleStart(config)) {
        this.localScheduleRuntime.noteMigrationReadiness(msg.agentId, msg.config.migrationReadiness);
      }
      if (typeof config.runtime === "string" && config.runtime) {
        this.knownAgentRuntimes.set(msg.agentId, config.runtime);
      }
      if (replayDeliveries.length > 0) {
        this.coreInFlightStartReplayDeliveries.set(msg.agentId, replayDeliveries);
      } else {
        this.coreInFlightStartReplayDeliveries.delete(msg.agentId);
      }
      if (wakeBehindHandBack) {
        this.coreInFlightWakeBehindHandBack.set(msg.agentId, wakeBehindHandBack);
      } else {
        this.coreInFlightWakeBehindHandBack.delete(msg.agentId);
      }
      const startPromise = this.agentHosts.startAgent(
        msg.agentId,
        config,
        wakeMessage,
        unreadSummary,
        msg.resumePrompt,
        msg.launchId,
        wakeMessageTransient,
        resumeMessages,
        msg.startDispatchId,
        startSpan,
        msg.catchupBatchId,
        recoveryGrant,
        claimedEpoch ?? null,
        normalizeAgentStartOpenTasks(msg.openTasks),
        normalizeAgentStartActiveWorkbench(msg.activeWorkbench),
      );
      if (msg.startDispatchId) {
        const acceptance = this.agentHosts.getAgentStartAcceptance(msg.agentId);
        // Machine-local evidence for the dispatch → ack → frame chain (#1129):
        // the runner log must show which launch this daemon acknowledged.
        logger.info(
          `[Agent ${msg.agentId}] Start accepted ` +
          `(launchId=${msg.launchId ?? "none"}, dispatchId=${msg.startDispatchId}, queue=${acceptance.queueState})`,
        );
        onAccepted?.({
          type: "agent:start:ack",
          agentId: msg.agentId,
          launchId: msg.launchId,
          startDispatchId: msg.startDispatchId,
          queueState: acceptance.queueState,
          queueDepth: acceptance.queueDepth,
          queueAgeMs: acceptance.queueAgeMs,
          ...(acceptance.processInstanceId ? { processInstanceId: acceptance.processInstanceId } : {}),
        });
      }
      const startOutcome = await startPromise;

      this.coreStartingAgentIds.delete(msg.agentId);
      // Re-read in-flight replay deliveries & wakeBehindHandBack after `await startPromise`
      // so any purge or reconnect revalidation that ran while starting takes effect.
      const survivingReplayDeliveries = this.coreInFlightStartReplayDeliveries.get(msg.agentId) || [];
      this.coreInFlightStartReplayDeliveries.delete(msg.agentId);
      const survivingWakeBehindHandBack = this.coreInFlightWakeBehindHandBack.get(msg.agentId);
      this.coreInFlightWakeBehindHandBack.delete(msg.agentId);
      // Deliveries that landed while startAgent ran were buffered after the
      // list above was taken; they are routed with the rest, never left in
      // the buffer unacked (#wg-ax:#41 6c: two held-for-start sends lost).
      const lateDeliveries = this.coreStartPendingDeliveries.get(msg.agentId) || [];
      this.coreStartPendingDeliveries.delete(msg.agentId);
      survivingReplayDeliveries.push(...lateDeliveries);
      // A start a stop or the shutdown cancelled (one a drain held, say) never
      // gave its wake to a process: that delivery stays the server's.
      if (wakeDeliveryAck && !wakeDeliveryAck.mentionDelivery && startOutcome !== "cancelled") {
        this.sendDeliveryAck(wakeDeliveryAck);
      }
      // Worker v1: what its Workers handed back first (a host that commits a session asks again itself),
      // then what arrived meanwhile, so nothing newer of a conversation overtakes its hand-back.
      this.workerHandBack.flush(msg.agentId);
      if (survivingWakeBehindHandBack && startOutcome !== "cancelled") {
        this.agentHosts.deliverMessage(msg.agentId, survivingWakeBehindHandBack, { transient: msg.wakeMessageTransient ?? false });
      }
      for (const delivery of survivingReplayDeliveries) {
        this.handleMessage(delivery);
      }
    } catch (err) {
      this.coreStartPendingDeliveries.delete(msg.agentId);
      this.coreInFlightStartReplayDeliveries.delete(msg.agentId);
      this.coreInFlightWakeBehindHandBack.delete(msg.agentId);
      // A start that failed before its gate cannot keep its grant.
      this.runtimeOutcomeOutbox.releaseRecoveryGrant(recoveryGrant);
      throw err;
    } finally {
      this.coreStartingAgentIds.delete(msg.agentId);
      this.coreInFlightStartReplayDeliveries.delete(msg.agentId);
      this.coreInFlightWakeBehindHandBack.delete(msg.agentId);
    }
  }

  /** Worker v1: a Worker's report or end wakes its parent (its `worker:<name>` items, handed over by the OAR host). */
  private workerItemWake: WorkerItemWake | null = null;

  /** Worker v1: a Worker's object in its parent's Focus while delegated. */
  private workerFocus: WorkerFocus | null = null;

  /** Worker v1: each unread `worker:<name>` item goes to the running parent (workerItemWake.ts). */
  private flushWorkerItems(agentId: string): void {
    this.workerItemWake?.flush(agentId);
  }

  /** Worker v1, hand-back: what its Workers handed back reaches the parent first, in order (workerHandBackRelay.ts). */
  private readonly workerHandBack = new WorkerHandBackRelay({
    inbox: () => this.workerHost?.parentInbox ?? null,
    runningAgentIds: () => this.agentHosts.getRunningAgentIds(),
    deliverMessage: (agentId, message, context) => this.agentHosts.deliverMessage(agentId, message, context),
    flushItems: (agentId) => this.flushWorkerItems(agentId),
  });

  private handleMessage(msg: ServerToMachineMessage) {
    const summary = summarizeIncomingMessage(msg);
    logger.info(`[Daemon] Received ${msg.type}${summary ? ` ${summary}` : ""}`);
    // Every agent message names a workspace as path.join(dataDir, agentId)
    // (start, reset = rm -rf, workspace read/list, migration import): an id
    // that is not one path segment would reach outside dataDir.
    const unsafeAgentId = unsafeAgentIdOf(msg);
    if (unsafeAgentId !== null) {
      logger.warn(`[Daemon] Refused ${msg.type}: agentId is not a single path segment`);
      this.recordDaemonEvent("daemon.server_message.unsafe_agent_id", {
        message_type: msg.type,
        agent_id_length: unsafeAgentId.length,
      }, "error");
      return;
    }
    if (this.localScheduleRuntime.handleServerMessage(msg)) return;

    switch (msg.type) {
      case "machine:context":
        this.bindAuthenticatedMachineContext(msg);
        this.observeServerContextCapabilities(msg.capabilities ?? []);
        // Additive: an older server omits it (off). Each context restates it.
        this.serverPrivacyMode = msg.privacyMode === true;
        this.applyServerTraceUploadUrl(msg.traceUploadUrl);
        // RFC 071 outbox: deliver only to a server that acknowledges; an older
        // server (or a context conflict) pauses delivery and keeps the queue.
        this.serverAcksRuntimeOutcomes = !this.machineContextConflict
          && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_RUNTIME_OUTCOME_ACK_V1);
        this.runtimeOutcomeOutbox.onServerContext(this.serverAcksRuntimeOutcomes);
        // Agent typing line: send intents only to a server that reads them.
        this.agentManager.setServerSendIntentCapable?.(!this.machineContextConflict
          && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_AGENT_SEND_INTENT_V1));
        // Wake-up notice rows: asked only of a server that has the route.
        this.agentManager.setServerInboxRowsCapable?.(!this.machineContextConflict
          && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_INBOX_ROWS_V1));
        // Task writes attest by landing only to a server that checks by landing.
        setAgentProxyServerChecksTaskWriteLanding(!this.machineContextConflict
          && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_TASK_WRITE_LANDING_V1));
        // #154: a job's no-session send only to a server that reads the header.
        setAgentProxyServerAcceptsNoSessionSend(!this.machineContextConflict
          && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_NO_SESSION_SEND_V1));
        // First-turn ends (unread the agent owes nothing in): only to a server that reads them.
        this.agentHosts.setServerTurnEndedCapable?.(!this.machineContextConflict
          && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_TURN_ENDED_V1));
        // #136: ack on take, hold frames, pending renewals and held rejections: only to a server that reads them.
        const readDeliveryHolds = this.serverReadsDeliveryHolds;
        this.serverReadsDeliveryHolds = !this.machineContextConflict
          && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_DELIVERY_HOLD_V1);
        if (this.serverReadsDeliveryHolds && !readDeliveryHolds) this.migrationSourceHoldConnection += 1;
        this.agentHosts.setServerDeliveryHoldCapable?.(this.serverReadsDeliveryHolds);
        // After the hosts' re-sends (which supersede it): a let-go migration release the Server may not have heard.
        if (this.serverReadsDeliveryHolds && !readDeliveryHolds) this.restateMigrationSourceReleases();
        // Reconciler step 12: the start-failure reasons of a runtime that failed after it started.
        this.agentHosts.setServerStickyFailureReasonsCapable?.(!this.machineContextConflict
          && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_STICKY_FAILURE_REASONS_V1));
        // The Screen view: `agent:screen` only to a server that reads it (an older one never gets it).
        this.agentHosts.setServerAgentScreenCapable?.(!this.machineContextConflict
          && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_AGENT_SCREEN_V2));
        // Idle task reminder: asked only of a server that has the route.
        this.localScheduleRuntime.setServerIdleTaskReminderCapable(!this.machineContextConflict
          && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_IDLE_TASK_REMINDER_V1));
        {
          // task #17: status queries run only for a server that reads the
          // report, and only for the runtimes it reads (an older server
          // refuses a report naming any other).
          const reads = runtimeAuthRuntimesReadBy(this.machineContextConflict ? [] : (msg.capabilities ?? []));
          this.serverReadsRuntimeUpgradable = !this.machineContextConflict
            && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_RUNTIME_UPGRADE_V1);
          this.serverReadsRuntimeUpgradeBroken = !this.machineContextConflict
            && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_RUNTIME_UPGRADE_BROKEN_V1);
          this.serverReadsRuntimeUpgradeFailedReason = !this.machineContextConflict
            && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_RUNTIME_UPGRADE_FAILED_REASON_V1);
          this.serverReadsRuntimeInstallable = !this.machineContextConflict
            && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_RUNTIME_INSTALL_V1);
          this.serverReadsRuntimeUpdates = !this.machineContextConflict
            && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_RUNTIME_UPDATE_CHECK_V1);
          this.serverReadsRuntimeLastAccount = !this.machineContextConflict
            && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_RUNTIME_AUTH_LAST_ACCOUNT_V1);
          const newlyReads = reads !== null && reads !== this.serverRuntimeAuthRuntimes;
          this.serverRuntimeAuthRuntimes = reads;
          if (newlyReads && this.runtimeAuthInventory) this.reportRuntimeAuthStatus("context", this.runtimeAuthInventory);
          this.serverReadsRuntimeCredentialsChanged = !this.machineContextConflict
            && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_RUNTIME_CREDENTIALS_CHANGED_V1);
          this.syncSharedCredentialWatch();
        }
        // #22: a Worker with no conversation, or several, only with a server that reads holdings; its snapshot rows by what it reads.
        this.workerServerCapabilities = this.machineContextConflict ? null : [...(msg.capabilities ?? [])];
        // Worker observability: events (and the snapshot's new fields) only to a server that reads them; what is unacked goes again.
        this.serverReadsWorkerEvents = !this.machineContextConflict
          && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_WORKER_EVENTS_V1);
        // A context that says it does not read them: nothing more is queued (one for another server says nothing).
        if (!this.machineContextConflict) this.workerHost?.events.setServerAdvertises((msg.capabilities ?? []).includes(SERVER_CAPABILITY_WORKER_EVENTS_V1));
        // An end report and its end_report_taken go only to a server that keeps them.
        if (!this.machineContextConflict) this.workerHost?.events.setServerEndReports((msg.capabilities ?? []).includes(SERVER_CAPABILITY_WORKER_END_REPORT));
        // `no_output` goes only to a server that reads what the daemon saw (an older one's strict schema refuses it).
        if (!this.machineContextConflict) this.workerHost?.events.setServerObserved(serverReadsWorkerObserved(msg.capabilities ?? []));
        if (!this.machineContextConflict) this.workerHost?.events.setServerLabels((msg.capabilities ?? []).includes(SERVER_CAPABILITY_WORKER_LABEL_V1));
        this.workerHost?.events.setServerReads(this.serverReadsWorkerEvents);
        // #proj-raft-computer:#68: the readiness snapshot on every connect to a server that reads it.
        this.serverReadsRuntimeReadiness = !this.machineContextConflict
          && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_RUNTIME_READINESS_V1);
        this.sendRuntimeReadiness();
        // task #365: a proven never-created child is reported as `spawn_error`
        // only to a server that counts it AND acks outbox frames (the report
        // travels in the outbox; without acks it would sit there while the
        // crash report that feeds the #1119 breaker is gone). Automatic
        // starts claimed against another connection are refused (see
        // startAgentFromMessage).
        this.agentManager.setServerStartContext({
          spawnErrorCapable: this.serverAcksRuntimeOutcomes
            && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_START_SPAWN_ERROR_V1),
        });
        this.serverStartLedgerService.setConnectionEpochId(
          typeof msg.connectionEpochId === "string" && msg.connectionEpochId ? msg.connectionEpochId : null,
        );
        // Flag changes are not replayed after a disconnect, so every
        // (re)connect to a server that answers asks once (after a random delay).
        // #431: attestations over the socket only to a server that answers them.
        this.scopeAttestationSocket.setServerCapable(!this.machineContextConflict
          && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_SCOPE_ATTESTATION_WS_V1));
        this.serverFeaturesCapable = !this.machineContextConflict
          && (msg.capabilities ?? []).includes(SERVER_CAPABILITY_SERVER_FEATURES_V1);
        this.agentManager.setServerFeaturesCapable?.(this.serverFeaturesCapable);
        if (this.serverFeaturesCapable) {
          this.serverFeaturesRefresh.schedule();
        } else {
          // No answers from this server (or a context for another one):
          // the last one no longer says anything about its starts.
          this.serverFeaturesRefresh.reset();
          this.agentManager.forgetServerFeatures?.();
        }
        break;

      // A flag affecting this server may have changed (shared featuresChanged.ts):
      // ask for the current values. Only for the server this connection is bound to.
      case "server:features-changed":
        if (this.serverFeaturesCapable && msg.serverId === this.boundServerId()) this.serverFeaturesRefresh.schedule();
        break;

      case "machine:scope_attestation:result":
        this.scopeAttestationSocket.acceptResult(msg);
        break;

      case "server:features": {
        const boundServerId = this.boundServerId();
        const outstanding = this.serverFeaturesRefresh.outstandingRequest;
        const features = this.serverFeaturesRefresh.acceptReply(msg, boundServerId);
        if (!features) {
          logger.warn(`[Daemon] Ignoring server:features (request ${String(msg.requestId).slice(0, 8)}, server ${String(msg.serverId).slice(0, 8)}): not the answer to the latest request on this connection's server`);
          break;
        }
        this.recordDaemonEvent("daemon.server_features.received", {
          enabled_apps_count: features.enabledApps?.length ?? 0,
          ...(outstanding ? { waited_ms: currentTimeMs() - outstanding.sentAtMs } : {}),
        });
        // Both hosts (the router hands it to each): a session that started
        // on other values is stopped once idle (reconciler step 6).
        this.agentHosts.applyServerFeatures?.(features);
        break;
      }

      case "machine:host_identity:request":
        void this.replyHostIdentity();
        break;

      case "agent:outcome:ack":
        this.runtimeOutcomeOutbox.ack(msg);
        break;

      case "agent:start":
        this.observeRuntimeContext(msg.config);
        // A moved agent started here again (its move failed after the upload): it stays here.
        this.endMigrationSourceMoving(msg.agentId, "started_here", { onlyAfterRuns: true });
        logger.info(`[Agent ${msg.agentId}] Start requested (runtime=${msg.config.runtime}, model=${msg.config.model}, session=${msg.config.sessionId || "new"}${msg.wakeMessage ? ", wake=true" : ""})`);
        this.stopProcJobsOutsideCodexAccess(msg.agentId, msg.config);
        this.handleAgentStartMessage(msg);
        break;

      case "agent:config":
        this.stopProcJobsOutsideCodexAccess(msg.agentId, msg.config);
        this.handleAgentConfigMessage(msg);
        break;

      case "agent:stop": {
        // `reason` is additive (a server that predates it sends none); read
        // it as an optional string, so any other value reads as `lifecycle`.
        const rawReason = (msg as { reason?: unknown }).reason;
        const stopReason = procStopReasonForAgentStop(rawReason);
        logger.info(`[Agent ${msg.agentId}] Stop requested${stopReason ? ` (${stopReason})` : ""}`);
        if (rawReason === "deleted" || rawReason === "migrated") {
          this.sessionState.wakeRecycleFailures.clear(msg.agentId);
          // #166: nothing of the agent's launch outlives it here.
          forgetAgentLaunchEnvLayer(msg.agentId);
        }
        if (rawReason === "owner_stop" || rawReason === "deleted" || rawReason === "migrated") {
          this.sessionState.interruptedTurns.delete(msg.agentId);
        }
        // #154: any stop (a person's, a delete, a move off this Computer, a lifecycle stop) ends a credential kept for the agent's jobs.
        endAgentDormancy(msg.agentId, "stop");
        // #proj-deploy:#39: an owner stop, a delete or a move ends the
        // Reminder's retries to wake the agent.
        this.localScheduleRuntime.onAgentStopped(msg.agentId, rawReason);
        this.knownAgentRuntimes.delete(msg.agentId);
        this.agentHosts.stopAgent(msg.agentId);
        // `raft proc`: the owner's Stop, a delete or a migration ends the
        // agent's jobs; a lifecycle stop (or no reason) leaves them running.
        if (stopReason) void this.stopProcJobsForAgent(msg.agentId, stopReason);
        break;
      }

      case "agent:interrupt-turn": {
        // task #25 step 2: a person stopped this turn; the agent keeps running.
        logger.info(`[Agent ${msg.agentId}] Stop of the current turn requested`);
        const { agentId, requestId } = msg;
        void this.agentHosts.interruptTurn(agentId).then(
          (result) => this.connection.send({ type: "agent:interrupt-turn:result", agentId, requestId, ...result }),
          (error: unknown) => {
            logger.warn(`[Agent ${agentId}] Stopping the current turn failed: ${error instanceof Error ? error.message : String(error)}`);
            this.connection.send({ type: "agent:interrupt-turn:result", agentId, requestId, outcome: "not_running" });
          },
        );
        break;
      }

      case "agent:side-ask": {
        // #wg-runtime-form:#22: status now, or one question to a read-only fork; the server decided who may ask.
        const { agentId, requestId } = msg;
        void this.agentHosts.sideAsk(msg).then(
          (result) => this.connection.send({ type: "agent:side-ask:result", agentId, requestId, ...result }),
          (error: unknown) => {
            logger.warn(`[Agent ${agentId}] Side ask failed: ${error instanceof Error ? error.message : String(error)}`);
            this.connection.send({ type: "agent:side-ask:result", agentId, requestId, outcome: "failed" });
          },
        );
        break;
      }

      case "agent:voice-worker:start": {
        // #proj-raft-computer:#180: a call's thread to the agent's voice Worker; the server decided who may call.
        const { agentId, requestId, callId } = msg;
        if (!this.voiceWorkers || typeof agentId !== "string" || !agentId || typeof requestId !== "string" || !requestId || typeof callId !== "string" || !callId
          || typeof msg.target !== "string" || !msg.caller || typeof msg.caller.displayName !== "string" || typeof msg.caller.userId !== "string") {
          this.recordDaemonEvent("daemon.agent.voice_worker.start", { outcome: "message_dropped" }, "error");
          if (typeof agentId === "string" && typeof requestId === "string" && typeof callId === "string") {
            this.connection.send({ type: "agent:voice-worker:start:result", agentId, requestId, callId, outcome: "failed" });
          }
          break;
        }
        void this.voiceWorkers.start(msg).then(
          (result) => this.connection.send({ type: "agent:voice-worker:start:result", agentId, requestId, callId, ...result }),
          (error: unknown) => {
            logger.warn(`[Agent ${agentId}] Voice call start failed: ${error instanceof Error ? error.message : String(error)}`);
            this.connection.send({ type: "agent:voice-worker:start:result", agentId, requestId, callId, outcome: "failed" });
          },
        );
        break;
      }

      case "agent:voice-worker:end":
        // #proj-raft-computer:#180: the call ended; its Worker gives the thread back and runs on.
        if (typeof msg.agentId === "string" && typeof msg.callId === "string") this.voiceWorkers?.end(msg);
        break;

      case "agent:codex-realtime:start": {
        // #oar-raft:#97: start a Codex Realtime WebRTC sideband on a live OAR Codex session; the server decided who may call.
        const { agentId, requestId, callId, sdp } = msg;
        if (typeof agentId !== "string" || !agentId || typeof requestId !== "string" || !requestId || typeof callId !== "string" || !callId || typeof sdp !== "string" || !sdp.trim()) {
          if (typeof agentId === "string" && typeof requestId === "string" && typeof callId === "string") {
            this.connection.send({ type: "agent:codex-realtime:start:result", agentId, requestId, callId, outcome: "failed", error: "Malformed start request" });
          }
          break;
        }
        const start = this.agentHosts.startCodexRealtime
          ? this.agentHosts.startCodexRealtime(msg)
          : Promise.resolve({ outcome: "unsupported_runtime" as const });
        void start.then(
          (result) => {
            if (result.outcome !== "ready") {
              const detail = "error" in result && typeof result.error === "string" && result.error ? `: ${result.error}` : "";
              logger.warn(`[Agent ${agentId}] Codex realtime start ${result.outcome}${detail}`);
            }
            this.connection.send({ type: "agent:codex-realtime:start:result", agentId, requestId, callId, ...result });
          },
          (error: unknown) => {
            logger.warn(`[Agent ${agentId}] Codex realtime start failed: ${error instanceof Error ? error.message : String(error)}`);
            this.connection.send({ type: "agent:codex-realtime:start:result", agentId, requestId, callId, outcome: "failed" });
          },
        );
        break;
      }

      case "agent:codex-realtime:stop":
        // #oar-raft:#97: stop an active Codex Realtime WebRTC call.
        if (typeof msg.agentId === "string" && typeof msg.callId === "string") {
          this.agentHosts.stopCodexRealtime?.(msg);
        }
        break;

      case "computer:upgrade:prefetch":
        // #140: download it once the agents are quiet; runs nothing. Ignored without the hook (no capability advertised).
        this.upgradePrefetch?.request(msg.targetVersion);
        break;

      case "computer:checks:config":
        // This server's switch per check (computerChecks/README.md); runs nothing by itself.
        void this.computerChecks.setConfig(msg.enabled);
        break;

      case "computer:checks:refresh":
        // One round (shared with this Computer's other runners within 30 s); nothing before a config.
        void this.computerChecks.refresh();
        break;

      case "agent:worker:events:ack": {
        // Worker observability: what the server kept of the timeline is forgotten here; the next frame goes.
        const parsed = safeParseWorkerEventsAck((msg as { acks?: unknown }).acks);
        if (!parsed.success) {
          this.recordDaemonEvent("daemon.worker.events_ack_dropped", { reason: "malformed" }, "error");
          break;
        }
        this.workerHost?.events.onAck(parsed.data);
        break;
      }

      case "agent:worker:stop": {
        // Worker v1: a person stopped one of an agent's Workers from its Workers panel; the server checked who may.
        const { requestId, agentId, worker } = msg;
        if (typeof requestId !== "string" || !requestId || typeof agentId !== "string" || !agentId || typeof worker !== "string" || !worker) {
          this.recordDaemonEvent("daemon.worker.person_stop_answered", { outcome: "message_dropped" }, "error");
          break;
        }
        void this.stopWorkerForPerson(msg);
        break;
      }

      case "machine:proc_job:stop": {
        // A person stopped one job from the Computer page; the server checked who may.
        const { requestId, agentId, name } = msg;
        if (typeof requestId !== "string" || !requestId || typeof agentId !== "string" || !agentId) {
          this.recordDaemonEvent("daemon.proc.owner_stop", { outcome: "message_dropped" }, "error");
          break;
        }
        if (!isValidProcName(name)) {
          this.connection.send({ type: "machine:proc_job:stop:result", requestId, agentId, name: String(name).slice(0, 64), outcome: "not_found" });
          break;
        }
        const stoppedBy = typeof msg.stoppedBy === "string" ? msg.stoppedBy : null;
        void this.stopProcJobForOwner({ requestId, agentId, name, stoppedBy });
        break;
      }

      case "agent:interrupt-subagent": {
        // #proj-runtime:#41: a person stopped one sub-agent; the agent keeps running.
        const { agentId, requestId, subagentTaskId } = msg;
        logger.info(`[Agent ${agentId}] Stop of a sub-agent requested`);
        void this.agentHosts.interruptSubagent(agentId, subagentTaskId).then(
          (outcome) => this.connection.send({ type: "agent:interrupt-subagent:result", agentId, requestId, outcome }),
          (error: unknown) => {
            logger.warn(`[Agent ${agentId}] Stopping a sub-agent failed: ${error instanceof Error ? error.message : String(error)}`);
            this.connection.send({ type: "agent:interrupt-subagent:result", agentId, requestId, outcome: "not_running" });
          },
        );
        break;
      }

      case "agent:wake:outcome":
        this.serverStartLedgerService.handleServerWakeOutcome(msg);
        break;

      case "agent:reset-workspace":
        logger.info(`[Agent ${msg.agentId}] Workspace reset requested`);
        void this.agentWorkspaceService.resetWorkspace(msg.agentId);
        break;

      case "agent:inbox:purge": {
        const channelIds = Array.isArray(msg.channelIds) ? msg.channelIds : [];
        const messageIds = Array.isArray(msg.messageIds) ? msg.messageIds : [];
        const messageUpdates = Array.isArray(msg.messageUpdates) ? msg.messageUpdates : [];
        const reason = msg.reason || "server_purge";
        logger.info(`[Agent ${msg.agentId}] Inbox purge requested (${channelIds.length} channels, ${messageIds.length} messages, ${messageUpdates.length} updates, reason=${reason})`);
        const purgeRequest = {
          channelIds,
          messageIds,
          messageUpdates,
          ...(msg.deletedAt ? { deletedAt: msg.deletedAt } : {}),
          ...(reason === "message_edited_access_revoked"
            ? { contextDropPlaceholder: UNAVAILABLE_HELD_MESSAGE_PLACEHOLDER }
            : {}),
          reason,
        };
        this.mutateCoreStartPendingDeliveries(msg.agentId, purgeRequest);
        if (this.agentHosts.purgeInboxMessages) {
          this.agentHosts.purgeInboxMessages(msg.agentId, purgeRequest);
        } else {
          this.agentHosts.purgeInboxMessagesForChannels(msg.agentId, channelIds, reason);
        }
        this.workerHost?.purgeInboxMessages(msg.agentId, purgeRequest);
        // Worker observability: the agent is out of these channels, so nobody there waits on it any more.
        // The server sends this purge for a non-public channel left or removed from, and for a joint
        // departure; for a public channel, an archive and a deletion it sends agent:worker:waits:end
        // (both end in settleFromServer, which is idempotent). A channel or agent deleted sends neither:
        // those waits end at 24 h (expired_24h).
        if (channelIds.length > 0) {
          this.workerHost?.events.settleFromServer(msg.agentId, { channelIds }, "agent_left");
        }
        break;
      }

      case "agent:worker:waits:end": {
        // Worker observability: a waiting message deleted, or the agent out of its channel (an archive, a public channel left).
        if (typeof msg.agentId !== "string" || !msg.agentId || (msg.how !== "deleted" && msg.how !== "agent_left")) break;
        const ids = (value: unknown) => (Array.isArray(value) ? value.filter((each): each is string => typeof each === "string" && each.length > 0 && each.length <= 128).slice(0, 1_000) : []);
        const settled = this.workerHost?.events.settleFromServer(msg.agentId, { messageIds: ids(msg.messageIds), channelIds: ids(msg.channelIds) }, msg.how) ?? [];
        this.recordDaemonEvent("daemon.worker.waits_ended", { agentId: msg.agentId, how: msg.how, settled_count: settled.length });
        break;
      }

      case "agent:retry_turn": {
        if (typeof msg.agentId !== "string" || !msg.agentId || typeof msg.turnId !== "string" || !msg.turnId || !Array.isArray(msg.targets)) {
          break;
        }
        const retryAgentId = msg.agentId;
        const retryFrame = msg;
        const retryCall = this.agentHosts.retryFailedTurn?.(retryAgentId, retryFrame);
        if (retryCall) {
          void retryCall.then((outcome) => {
            this.recordDaemonEvent("daemon.agent.failed_turn_retry", {
              agentId: retryAgentId,
              turnId: retryFrame.turnId,
              targets_count: retryFrame.targets.length,
              partial_output: retryFrame.partialOutput,
              reason: retryFrame.reason === "quota_reset" ? "quota_reset" : "manual",
              outcome,
            }, outcome === "send_failed" ? "error" : "ok");
          }).catch((error) => {
            logger.error(`[Agent ${retryAgentId}] Failed to handle agent:retry_turn:`, error);
          });
        }
        break;
      }

      case "agent:deliver":
      {
        // Task #1295: a re-send of a plain delivery this daemon already acked
        // (the ack was late, not lost) gets the ack again and nothing else.
        // Mentions have their own duplicate_pending handling.
        if (!msg.mentionDelivery && msg.deliveryId && this.recentlyAckedDeliveryIds.has(msg.deliveryId, Date.now())) {
          this.sendDeliveryAck(msg, msg.traceparent);
          break;
        }
        const parent = parseTraceparent(msg.traceparent);
        const span = this.tracer.startSpan("daemon.agent.delivery", {
          parent,
          surface: "daemon",
          kind: "consumer",
          attrs: {
            agentId: msg.agentId,
            deliveryId: msg.deliveryId,
            delivery_correlation_id: msg.deliveryId ?? msg.message.message_id,
            messageId: msg.message.message_id,
            message_id_present: Boolean(msg.message.message_id),
            seq: msg.seq,
          },
        });
        logger.info(`[Agent ${msg.agentId}] Delivery received (seq=${msg.seq}, from=@${msg.message.sender_name}, target=${formatChannelTarget(msg)})`);
        try {
          span.addEvent("daemon.receive", { seq: msg.seq, deliveryId: msg.deliveryId });
          if (msg.mentionDelivery) {
            const machineId = this.authenticatedMachineContext?.machineId ?? this.observedMachineId;
            if (
              !machineId
              || msg.mentionDelivery.machineId !== machineId
              || msg.mentionDelivery.occurrenceId !== msg.deliveryId
              || msg.mentionDelivery.messageId !== msg.message.message_id
            ) {
              this.sendMentionDeliveryTerminalError(
                msg,
                machineId && msg.mentionDelivery.machineId !== machineId ? "IDENTITY_DRIFT" : "INSTRUMENT_FAILED",
                formatTraceparent(span.context),
              );
              span.end("ok", { attrs: { outcome: "mention-identity-rejected" } });
              break;
            }
          }
          if (this.migrationSourceMoving.has(msg.agentId)) {
            // Being moved away (stopping or stopped): no host takes it or refuses it (a `no_process` asks the Server
            // for a start; the legacy host would start the agent for it). Not acked, as a delivery held back for a
            // Worker: the Server sends it again where the agent runs next (the target, or here after a failed move).
            span.end("ok", { attrs: { outcome: "held-for-move" } });
            break;
          }
          const context: AgentDeliveryContext = {
            deliveryId: msg.deliveryId,
            transient: msg.transient ?? false,
            mentionDelivery: msg.mentionDelivery,
            onMentionTransition: (stage, outcome) => this.sendMentionDeliveryTransition(
              msg,
              stage,
              outcome,
              formatTraceparent(span.context),
            ),
            onMentionTerminalError: (code) => this.sendMentionDeliveryTerminalError(
              msg,
              code,
              formatTraceparent(span.context),
            ),
            onMentionAck: () => this.sendDeliveryAck(msg, formatTraceparent(span.context)),
            onRejectedNoProcess: () => this.sendDeliveryRejectedNoProcess(msg, formatTraceparent(span.context)),
            ...(this.serverReadsDeliveryHolds
              ? {
                ackOnTake: true,
                onPending: () => this.sendDeliveryPending(msg, formatTraceparent(span.context)),
                onRejectedHeld: () => this.sendDeliveryRejectedHeld(msg, formatTraceparent(span.context)),
              }
              : {}),
          };
          // Worker v1: a conversation delegated to one of the agent's Workers
          // is that Worker's: the agent's own host never sees the delivery (no
          // inbox, activity, wake, ledger or notice). Before the start buffer,
          // so a delegated message is never held for the agent's start either.
          const delegated = this.workerHost?.deliverDelegated(msg.agentId, msg.message, context) ?? null;
          if (delegated?.kind === "held_back") {
            // Neither the Worker's nor the parent's now, and not acked: the Server sends it again
            // (to the Worker once it runs; to the parent once a missing Worker's delegation ended).
            span.end("ok", { attrs: { outcome: "held-back-for-worker", worker: delegated.worker, reason: delegated.reason } });
            break;
          }
          const worker = delegated?.worker ?? null;
          if (worker) span.addEvent("daemon.delivery.diverted_to_worker", { worker });
          if (!worker && this.workerHost) {
            // Worker v1, hand-back: what a Worker handed back reaches the parent before anything newer of it;
            // a re-send of a message handed back already is acked and dropped.
            this.workerHandBack.flush(msg.agentId);
            const id = msg.message.message_id;
            // One issued and not yet settled counts as handed back too.
            if (this.workerHandBack.isDuplicate(msg.agentId, id)) {
              span.addEvent("daemon.delivery.worker_handback_duplicate", { messageId: id });
              const traceparent = formatTraceparent(span.context);
              // As the hosts answer a re-send of what the runtime already took: a mention is told received and
              // drained, then acked (the ack carries its mentionDelivery); a plain one acked.
              if (msg.mentionDelivery) {
                this.sendMentionDeliveryTransition(msg, "daemon_received", "accepted", traceparent);
                this.sendMentionDeliveryTransition(msg, "daemon_drained", "accepted", traceparent);
              }
              this.sendDeliveryAck(msg, traceparent);
              span.end("ok", { attrs: { outcome: "worker-handback-duplicate" } });
              break;
            }
            if (this.workerHandBack.holdsBehind(msg.agentId, msg.message)) {
              // Older messages of this conversation still wait to be handed back to the running parent: this one is
              // not taken (no ack), so the Server sends it again once they reached it, and it never overtakes them.
              // Only while it runs: a parent that is not running is woken by it as usual (its start hands back first).
              span.end("ok", { attrs: { outcome: "held-behind-worker-handback" } });
              break;
            }
            // The note a Worker left for this object, until the parent sees a whole message of it.
            msg.message = this.workerHost.parentInbox.withNote(msg.agentId, msg.message);
            // A message of the thread a task was asked in, while the task is with a Worker: the parent's, with a line saying so.
            msg.message = this.workerHost.withSourceLine(msg.agentId, msg.message);
          }
          if (!worker && this.coreStartingAgentIds.has(msg.agentId)) {
            const pending = this.coreStartPendingDeliveries.get(msg.agentId) || [];
            pending.push(msg);
            this.coreStartPendingDeliveries.set(msg.agentId, pending);
            span.addEvent("daemon.delivery.buffered_for_start", { pending_count: pending.length });
            span.end("ok", { attrs: { outcome: "buffered-for-start", pending_count: pending.length } });
            break;
          }

          // The routing facts the agent manager records for this delivery
          // (`daemon.agent.delivery.routed`, consumption, stdin retries) belong
          // under this span. Work that outlives the delivery, such as an idle
          // auto-restart spawn, leaves the scope inside the agent manager.
          const acceptedOrPromise = worker ? true : runWithActiveSpan(span, () => this.agentHosts.deliverMessage(msg.agentId, msg.message, context));
          Promise.resolve(acceptedOrPromise).then((accepted) => {
            span.addEvent("daemon.deliver_to_agent_manager", { accepted });
            if (!accepted) {
              span.end("ok", { attrs: { outcome: "not-accepted" } });
              return;
            }
            if (msg.mentionDelivery) {
              span.end("ok", { attrs: { outcome: "mention-accepted-awaiting-terminal-ack", deliveryId: msg.deliveryId } });
              return;
            }
            const ackSeq = msg.seq > 0 ? msg.seq : msg.message.seq ?? 0;
            span.addEvent("daemon.ack.sent", { seq: ackSeq });
            this.sendDeliveryAck(msg, formatTraceparent(span.context));
            if (msg.deliveryId) this.recentlyAckedDeliveryIds.remember(msg.deliveryId, Date.now());
            span.end("ok", { attrs: { outcome: "ack-sent", ackSeq, deliveryId: msg.deliveryId } });
          }, (err: unknown) => {
            logger.error(`[Agent ${msg.agentId}] Delivery handling failed`, err);
            span.end("error", { attrs: { error_class: errorClassOf(err) } });
          });
        } catch (err) {
          span.end("error", { attrs: { error_class: errorClassOf(err) } });
          throw err;
        }
        break;
      }

      case "agent:runtime_profile:migration": {
        const span = this.tracer.startSpan("daemon.runtime_profile.control.received", {
          parent: parseTraceparent(msg.traceparent),
          surface: "daemon",
          kind: "consumer",
          attrs: {
            agentId: msg.agentId,
            control_kind: "migration",
            key_present: Boolean(msg.migrationKey),
            launchId: msg.launchId || undefined,
          },
        });
        logger.info(`[Agent ${msg.agentId}] Runtime profile migration received (${msg.migrationKey})`);
        Promise.resolve(
          this.agentHosts.deliverRuntimeProfileNotification(msg.agentId, msg.migrationKey, "migration", msg.message, formatTraceparent(span.context), msg.launchId || null),
        ).then((accepted) => {
          span.end("ok", { attrs: { outcome: accepted ? "accepted" : "no_injection_path" } });
        }, (err: unknown) => {
          logger.error(`[Agent ${msg.agentId}] Runtime profile migration handling failed`, err);
          span.end("error", { attrs: { error_class: errorClassOf(err) } });
        });
        break;
      }

      case "agent:runtime_profile:daemon_release_notice": {
        const span = this.tracer.startSpan("daemon.runtime_profile.control.received", {
          parent: parseTraceparent(msg.traceparent),
          surface: "daemon",
          kind: "consumer",
          attrs: {
            agentId: msg.agentId,
            control_kind: "daemon_release_notice",
            key_present: Boolean(msg.noticeKey),
            launchId: msg.launchId || undefined,
          },
        });
        logger.info(`[Agent ${msg.agentId}] Runtime profile daemon release notice received (${msg.noticeKey})`);
        Promise.resolve(
          this.agentHosts.deliverRuntimeProfileNotification(msg.agentId, msg.noticeKey, "daemon_release_notice", msg.message, formatTraceparent(span.context), msg.launchId || null),
        ).then((accepted) => {
          span.end("ok", { attrs: { outcome: accepted ? "accepted" : "no_injection_path" } });
        }, (err: unknown) => {
          logger.error(`[Agent ${msg.agentId}] Runtime profile daemon release notice handling failed`, err);
          span.end("error", { attrs: { error_class: errorClassOf(err) } });
        });
        break;
      }

      case "agent:workspace:list":
        this.agentWorkspaceService.getFileTree(msg.agentId, msg.dirPath, Boolean(msg.includeHidden)).then((files) => {
          this.connection.send({ type: "agent:workspace:file_tree", agentId: msg.agentId, files, dirPath: msg.dirPath, includeHidden: Boolean(msg.includeHidden) });
        });
        break;

      case "agent:workspace:read":
        this.agentWorkspaceService.readFile(msg.agentId, msg.path).then(({ content, binary, size, mimeType, encoding }) => {
          this.connection.send({
            type: "agent:workspace:file_content",
            agentId: msg.agentId,
            requestId: msg.requestId,
            content,
            binary,
            size,
            mimeType,
            encoding,
          });
        }).catch(() => {
          this.connection.send({
            type: "agent:workspace:file_content",
            agentId: msg.agentId,
            requestId: msg.requestId,
            content: null,
            binary: false,
            size: 0,
          });
        });
        break;

      case "agent:skills:list":
      {
        const span = this.tracer.startSpan("daemon.agent.skills.list", {
          surface: "daemon",
          kind: "internal",
          attrs: {
            agent_id: msg.agentId,
            runtime: msg.runtime || "auto",
            request_id_present: Boolean(msg.requestId),
            ...(msg.requestId ? { request_id: msg.requestId } : {}),
          },
        });
        this.agentWorkspaceService.listSkills(msg.agentId, msg.runtime).then(({ global, workspace, builtin, unavailable }) => {
          this.connection.send({ type: "agent:skills:list_result", agentId: msg.agentId, requestId: msg.requestId, global, workspace, ...(builtin ? { builtin } : {}), ...(unavailable ? { unavailable } : {}) });
          span.end(unavailable ? "error" : "ok", {
            attrs: {
              outcome: unavailable ? "skills_unavailable" : "skills_returned",
              ...(unavailable ? { unavailable_reason: unavailable.reason } : {}),
              global_count: global.length,
              workspace_count: workspace.length,
              // Present only when the list came from OAR's skills inventory.
              ...(builtin ? { builtin_count: builtin.length } : {}),
            },
          });
        }).catch((err: unknown) => {
          logger.error(`[Daemon] Failed to list skills for ${msg.agentId}`, err);
          this.connection.send({ type: "agent:skills:list_result", agentId: msg.agentId, requestId: msg.requestId, global: [], workspace: [] });
          span.end("error", {
            attrs: {
              outcome: "skills_list_failed",
              error_class: errorClassOf(err),
            },
          });
        });
        break;
      }

      case "agent:diagnostic:session_transcript":
        this.agentTranscriptService.getSessionTranscript(msg.agentId).then((result) => {
          this.connection.send({ type: "agent:diagnostic:session_transcript_result", agentId: msg.agentId, requestId: msg.requestId, ...result });
        }).catch((err: unknown) => {
          logger.error(`[Daemon] Failed to get session transcript for ${msg.agentId}`, err);
          this.connection.send({
            type: "agent:diagnostic:session_transcript_result",
            agentId: msg.agentId,
            requestId: msg.requestId,
            runtime: "unknown",
            sessionId: "unknown",
            reachable: false,
            path: null,
            transcript: null,
            sizeBytes: 0,
            truncated: false,
            redacted: false,
            tier: "unknown",
            error: err instanceof Error ? err.message : String(err),
          });
        });
        break;

      case "agent:diagnostic:feedback_transcript": {
        // task #1228 ①: collect → send the result frame → only then upload the
        // transcript_outcome object (best-effort, never retried, never able to
        // delay or rewrite the result).
        // RAFT_PRIVACY_MODE: nothing is collected or uploaded; the server gets
        // the collector's own error result (reachable: false) and nothing else.
        const privacyMode = this.privacyModeOn();
        const daemonVersion = readBakedDaemonVersion();
        const reportGeneratedAt = msg.feedbackReportGeneratedAt ?? currentDate().toISOString();
        const tag = `report=${msg.feedbackReportId} agent=${msg.agentId} request=${msg.requestId}`;
        // #132: the Computer diagnostics bundle starts now, beside the
        // transcript, which never waits for it. Only `{scope, from, to}` is
        // read. Its final outcome goes in its own frame once it finished; the
        // transcript result carries it too only if it had already finished.
        const diagnosticsBundle = msg.diagnosticsBundle === undefined ? null : collectFeedbackDiagnosticsBundle({
          request: msg.diagnosticsBundle,
          agentId: msg.agentId,
          feedbackReportId: msg.feedbackReportId,
          requestId: msg.requestId,
          exporter: this.options.exportComputerReportIssueDiagnostics ?? null,
          privacyMode,
          ...this.feedbackUploadService.target(),
        });
        let diagnosticsBundleOutcome: FeedbackDiagnosticsBundleOutcome | null = null;
        void diagnosticsBundle?.then((outcome) => {
          diagnosticsBundleOutcome = outcome;
          this.connection.send({
            type: "agent:diagnostic:feedback_diagnostics_bundle_result",
            agentId: msg.agentId,
            feedbackReportId: msg.feedbackReportId,
            requestId: msg.requestId,
            diagnosticsBundle: outcome,
          });
        }).catch((err: unknown) => {
          // A send that throws must never become an unhandled rejection in the runner.
          logger.warn(`[FeedbackDiagnosticsBundle] result frame not sent for ${tag}: ${err instanceof Error ? err.message : String(err)}`);
        });
        void runFeedbackTranscriptRequest({
          collect: async () => {
            const result = privacyMode ? feedbackTranscriptCollectorErrorResult(FEEDBACK_TRANSCRIPT_PRIVACY_MODE_ERROR) : await this.agentTranscriptService.collectFeedbackTranscript(msg.agentId, msg.feedbackReportId, {
              reportGeneratedAt,
              reportTimeSource: msg.feedbackReportTimeSource ?? "server_request_received",
            }, {
              serverLookup: feedbackTranscriptSessionLookupFromFrame(msg.sessionLookup),
              includeMachineLogTail: msg.includeMachineLogTail === true,
              machineLogPaths: this.runnerLogPathCandidates(),
              daemonVersion,
              requestId: msg.requestId,
            });
            return result;
          },
          send: (result) => {
            this.connection.send({
              type: "agent:diagnostic:feedback_transcript_result",
              agentId: msg.agentId,
              feedbackReportId: msg.feedbackReportId,
              requestId: msg.requestId,
              ...result,
              ...(diagnosticsBundleOutcome ? { diagnosticsBundle: diagnosticsBundleOutcome } : {}),
            });
          },
          uploadOutcome: (result) => this.feedbackUploadService.uploadTranscriptOutcome(
            msg.agentId,
            msg.feedbackReportId,
            msg.requestId,
            result,
            daemonVersion ?? null,
          ),
          // task #1230: own budget, after the frame; never awaited here.
          uploadAgentEventTail: () => this.feedbackUploadService.uploadAgentEventTail(
            msg.agentId,
            msg.feedbackReportId,
            msg.requestId,
            reportGeneratedAt,
          ),
          workerConfigured: !privacyMode && this.feedbackUploadService.configured,
          tag,
        });
        break;
      }

      case "agent:context_view_request":
      case "agent:context_search_request":
        // View Context v0, and an agent's search or read of a context:
        // answered by at most one result POST (never a frame); the legacy
        // host's context view (through the transcript service) validates the
        // frame and never throws.
        void this.agentTranscriptService.handleAgentContextViewRequest(msg);
        break;

      case "agent:activity_probe":
        // Server is asking for ground-truth current activity. Echo
        // back via the same `agent:activity` upstream channel,
        // tagged with the probeId so server can correlate. Keeps
        // this surface unobtrusive: probe response goes through the
        // existing ingest pipeline, with launch-guard / lifecycle
        // checks intact. See agentProcessManager.respondToActivityProbe.
        this.agentHosts.respondToActivityProbe(msg.agentId, msg.probeId);
        break;

      case "machine:workspace:scan": {
        const requestId = typeof msg.requestId === "string" ? msg.requestId.slice(0, 128) : undefined;
        // A migration precheck names its agents: only their workspaces are measured.
        const agentIds = Array.isArray(msg.agentIds)
          ? msg.agentIds.filter((id): id is string => typeof id === "string").slice(0, 1_000).map((id) => id.slice(0, 128))
          : undefined;
        logger.info(`[Daemon] Scanning workspace directories (req=${requestId?.slice(0, 12) ?? "legacy"}, refresh=${msg.refresh === true ? "yes" : "no"}, agents=${agentIds ? agentIds.length : "all"})`);
        this.agentWorkspaceService.scanAllWorkspaces({ refresh: msg.refresh === true, ...(agentIds ? { agentIds } : {}) }).then((directories) => {
          this.connection.send({ type: "machine:workspace:scan_result", directories, ...(requestId ? { requestId } : {}) });
        }, (err) => {
          logger.error("[Daemon] Workspace scan failed", err);
        });
        break;
      }

      case "machine:workspace:delete":
        logger.info(`[Daemon] Deleting workspace directory: ${msg.directoryName}`);
        // Every agent host of this process: the router's OAR starts and sessions too.
        this.agentWorkspaceService.deleteWorkspaceDirectory(
          msg.directoryName,
          (agentId) => this.agentHosts.holdsAgentStart(agentId)
            || this.agentHosts.getRunningAgentIds().some((running) => running.toLowerCase() === agentId.toLowerCase()),
        ).then((success) => {
          if (success) {
            this.localScheduleRuntime.onAgentWorkspaceDeleted(msg.directoryName);
            // A workspace directory is named by its agent id: the agent is gone.
            endAgentDormancy(msg.directoryName, "stop");
            void this.stopProcJobsForAgent(msg.directoryName, "agent_deleted");
            // Worker v1: nothing is handed back to a deleted agent.
            this.workerHost?.parentInbox.forgetParent(msg.directoryName);
            this.workerFocus?.forgetParent(msg.directoryName);
            this.agentHosts.stopSideAsk(msg.directoryName);
            this.agentHosts.stopCodexRealtimeForAgent?.(msg.directoryName, "agent_deleted");
            // #proj-raft-computer:#180: its voice sessions go with it, their
            // transcripts looked up under the homes the hosts made them in.
            forgetVoiceSessions(this.agentsDataDir, msg.directoryName, this.agentHosts.voiceSessionHomeDirs?.() ?? []);
          }
          this.connection.send({ type: "machine:workspace:delete_result", directoryName: msg.directoryName, success });
        });
        break;

      // Re-detect installed runtimes on demand. `emitReady` already re-runs the
      // detector and pushes the fresh capabilities, and the server fans those out
      // as `machine:capabilities` — so re-emitting IS the answer, no bespoke
      // result message needed.
      case "machine:runtimes:rescan":
        // A person's rescan: the update checks the report carries run fresh, not from what was kept.
        this.runtimeAuth.forgetUpdateChecks();
        this.rescanRuntimes();
        break;

      // A person pressed Upgrade on the web: the runtime's own updater, then a rescan (runtimeUpgrade.ts).
      case "machine:runtime:upgrade":
        if (!isRuntimeAuthRequestId(msg.requestId) || !isRuntimeAuthRuntime(msg.runtime)) {
          this.recordDaemonEvent("daemon.runtime.upgrade.message_dropped", { type: msg.type });
          break;
        }
        void this.runtimeUpgrade.upgrade(msg.requestId, msg.runtime);
        break;

      // A person pressed Install on the web: what the runtime's own installer would run, read only (runtimeInstall.ts).
      case "machine:runtime:install_plan":
        if (!isRuntimeAuthRequestId(msg.requestId) || !isRuntimeAuthRuntime(msg.runtime)) {
          this.recordDaemonEvent("daemon.runtime.install.message_dropped", { type: msg.type });
          break;
        }
        void this.runtimeInstall.plan(msg.requestId, msg.runtime);
        break;

      // The person confirmed that plan: the runtime's own installer, then a rescan (runtimeInstall.ts).
      case "machine:runtime:install":
        if (!isRuntimeAuthRequestId(msg.requestId) || !isRuntimeAuthRuntime(msg.runtime)) {
          this.recordDaemonEvent("daemon.runtime.install.message_dropped", { type: msg.type });
          break;
        }
        // OAR's failure reason and the output's redacted tail only for a server (and page) that reads them: an older one's strict parse refuses the key.
        void this.runtimeInstall.install(msg.requestId, msg.runtime, { failureReason: msg.failureReason === true, outputTail: msg.outputTail === true });
        break;

      // A person is about to move an agent here: could its runtime answer? Read only (runtimePreflight.ts).
      case "machine:runtime:preflight":
        if (!isRuntimeAuthRequestId(msg.requestId) || typeof msg.runtime !== "string" || msg.runtime.length > 64
          || (msg.model !== undefined && (typeof msg.model !== "string" || msg.model.length > 256))) {
          this.recordDaemonEvent("daemon.runtime.preflight.message_dropped", { type: msg.type });
          break;
        }
        void this.runtimePreflight.answer(msg.requestId, msg.runtime, msg.model);
        break;

      case "machine:migration:source_workspace_archive": {
        void this.archiveMigrationSourceWorkspaceSerialized(msg.agentId, msg.migrationId, msg.migrationCreatedAt).then(
          (outcome) => {
            this.connection.send({
              type: "machine:migration:source_workspace_archive_result",
              requestId: msg.requestId,
              migrationId: msg.migrationId,
              agentId: msg.agentId,
              outcome,
            });
          },
          (error: unknown) => {
            logger.error(`[Daemon] Failed to archive migrated workspace for ${msg.agentId}`, error);
            const errorCode = migrationTransferFailureDetailCode(error);
            this.connection.send({
              type: "machine:migration:source_workspace_archive_result",
              requestId: msg.requestId,
              migrationId: msg.migrationId,
              agentId: msg.agentId,
              outcome: "error",
              ...(errorCode ? { errorCode } : {}),
            });
          },
        );
        break;
      }

      case "machine:runtime_models:detect": {
        const driver = tryGetDriver(msg.runtime);
        const span = this.tracer.startSpan("daemon.runtime_models.detect", {
          surface: "daemon",
          kind: "internal",
          attrs: {
            runtime: msg.runtime,
            request_id: msg.requestId,
          },
        });
        const joinedInFlight = this.probeGate.activeKeys.includes(`runtime_models:${msg.runtime}`);
        const detect = this.readRuntimeModelOutcome(msg.runtime, span, msg.force === true);
        void detect.then(({ outcome: detectedOutcome, cache }) => {
          const resultMessage = buildRuntimeModelSourceResultMessage(
            msg.requestId,
            detectedOutcome,
            driver?.model.detectedModelsVerifiedAs ?? "suggestion_only",
          );
          const outcome = resultMessage.outcome!;
          this.connection.send(resultMessage);
          if (outcome.kind === "live") {
            span.end("ok", {
              attrs: {
                outcome: "models_returned",
                models_count: outcome.value.models.length,
                joined_in_flight: joinedInFlight,
                cache,
                default_model_present: Boolean(outcome.value.default),
                verified_as: driver?.model.detectedModelsVerifiedAs ?? "suggestion_only",
              },
            });
          } else {
            span.end("ok", {
              attrs: {
                outcome: outcome.kind,
                models_count: 0,
                joined_in_flight: joinedInFlight,
                cache,
              },
            });
          }
        }).catch((err: unknown) => {
          const reason = err instanceof Error ? err.message : String(err);
          this.connection.send({
            type: "machine:runtime_models:result",
            requestId: msg.requestId,
            outcome: { kind: "error", retryable: true },
            error: reason,
          });
          span.end("error", {
            attrs: {
              outcome: "error",
              error_class: errorClassOf(err),
            },
          });
        });
        break;
      }

      // task #17: every field is checked here; anything malformed is dropped
      // (a code is never echoed into a log or a trace, valid or not).
      case "machine:runtime_auth:login:start": {
        const loginId = typeof msg.loginId === "string" ? asRuntimeAuthLoginId(msg.loginId) : null;
        // Kimi's and MiniMax Code's starts carry the region the person chose, and no other runtime's does;
        // Pi's and OpenCode's the provider to sign in, and no other runtime's does;
        // OpenCode's may name the OAuth method the person chose.
        if (!loginId || !isRuntimeAuthRuntime(msg.runtime) || !runtimeAuthLoginRegionFits(msg.runtime, msg.region)
          || !runtimeAuthProviderIdFits(msg.runtime, msg.providerId) || !runtimeAuthOAuthMethodFits(msg.runtime, msg.oauthMethod)) {
          this.recordDaemonEvent("daemon.runtime_auth.message_dropped", { type: msg.type });
          break;
        }
        this.runtimeAuth.startLogin(loginId, msg.runtime, msg.region, msg.providerId, msg.oauthMethod);
        break;
      }
      case "machine:runtime_auth:login:code": {
        const loginId = typeof msg.loginId === "string" ? asRuntimeAuthLoginId(msg.loginId) : null;
        if (!loginId || !isRuntimeAuthPastedCode(msg.code)) {
          this.recordDaemonEvent("daemon.runtime_auth.message_dropped", { type: msg.type });
          break;
        }
        this.runtimeAuth.submitCode(loginId, msg.code);
        break;
      }
      case "machine:runtime_auth:login:cancel": {
        const loginId = typeof msg.loginId === "string" ? asRuntimeAuthLoginId(msg.loginId) : null;
        if (!loginId) {
          this.recordDaemonEvent("daemon.runtime_auth.message_dropped", { type: msg.type });
          break;
        }
        this.runtimeAuth.cancelLogin(loginId);
        break;
      }
      case "machine:runtime_auth:logout":
        if (!isRuntimeAuthRequestId(msg.requestId) || !isRuntimeAuthRuntime(msg.runtime) || !runtimeAuthProviderIdFits(msg.runtime, msg.providerId)) {
          this.recordDaemonEvent("daemon.runtime_auth.message_dropped", { type: msg.type });
          break;
        }
        void this.runtimeAuth.logout(msg.requestId, msg.runtime, msg.providerId);
        break;
      case "machine:runtime_auth:providers":
        if (!isRuntimeAuthRequestId(msg.requestId) || !isRuntimeAuthRuntime(msg.runtime) || !runtimeAuthSupports(msg.runtime, "connect_provider")) {
          this.recordDaemonEvent("daemon.runtime_auth.message_dropped", { type: msg.type });
          break;
        }
        void this.runtimeAuth.listProviders(msg.requestId, msg.runtime);
        break;
      case "machine:runtime_auth:connect_provider": {
        // The message carries a provider's API key. It is checked field by
        // field (no parser error can quote it), handed to the auth host, and
        // dropped from the message, so nothing that reads `msg` later (an
        // error report, a log) can reach it. Never logged or traced, valid or not.
        const input = parseRuntimeAuthProviderConnectInput(msg);
        Reflect.deleteProperty(msg, "apiKey");
        if (!input.ok || !isRuntimeAuthRequestId(msg.requestId) || !isRuntimeAuthRuntime(msg.runtime) || !runtimeAuthSupports(msg.runtime, "connect_provider")) {
          this.recordDaemonEvent("daemon.runtime_auth.message_dropped", { type: msg.type });
          break;
        }
        void this.runtimeAuth.connectProvider(msg.requestId, msg.runtime, input.input);
        break;
      }

      case "machine:runtime_account_usage:refresh": {
        const provider: RuntimeAccountUsageProvider = msg.provider;
        // A server that knows agents' own account folders sends them (Codex, Claude);
        // without them the read is the default account's, exactly as before.
        const accountHomes = parseRuntimeAccountUsageAccountHomes(provider, (msg as { accountHomes?: unknown }).accountHomes);
        let folderCounts: { folders: number; dropped: number } | null = null;
        const read = accountHomes
          ? () => this.runtimeAccountUsageCollector(provider, {
              accountHomes,
              onFolders: (counts) => {
                folderCounts = counts;
                if (counts.dropped > 0) {
                  logger.warn(`[Daemon] Runtime account usage (${provider}): ${counts.folders} agent account folder(s) read, ${counts.dropped} past the cap left unread`);
                }
              },
            })
          : () => this.runtimeAccountUsageCollector(provider);
        // A read for other folders never joins an in-flight default-only read.
        const gateKey = accountHomes
          ? `runtime_account_usage:${provider}:${createHash("sha256").update(JSON.stringify(accountHomes)).digest("hex").slice(0, 16)}`
          : `runtime_account_usage:${provider}`;
        void this.probeGate.run(gateKey, read).then((snapshot: RuntimeAccountUsageSnapshot) => {
          this.reconcileQuotaLimitsFromAccountUsage(provider, snapshot, {});
          this.connection.send({
            type: "machine:runtime_account_usage:snapshot",
            requestId: msg.requestId,
            snapshot: this.snapshotForServer(snapshot),
          });
          this.recordDaemonEvent("daemon.runtime_account_usage.refresh", {
            outcome: "snapshot_sent",
            provider,
            reason: msg.reason,
            account_count: snapshot.accounts.length,
            window_count: snapshot.accounts.reduce((total, account) => total + account.windows.length, 0),
            health_classes: [...new Set(snapshot.accounts.map((account) => account.health))].sort().join(",") || "none",
            parse_unavailable_count: snapshot.accounts.reduce(
              (total, account) => total + account.windows.filter((window) => window.status === "parse_unavailable").length,
              0,
            ),
            ...limitResetsAvailableAttr(snapshot),
            ...(folderCounts ? { account_folder_count: folderCounts.folders, account_folders_dropped: folderCounts.dropped } : {}),
          });
        }).catch((err: unknown) => {
          logger.warn(`[Daemon] Runtime account usage refresh failed (${provider}): ${err instanceof Error ? err.message : String(err)}`);
          this.recordDaemonEvent("daemon.runtime_account_usage.refresh", {
            outcome: "collector_error",
            provider,
            reason: msg.reason,
            error_class: errorClassOf(err),
          });
        });
        break;
      }

      case "machine:runtime_account_usage:limit_reset:redeem":
        if (!isRuntimeAuthRequestId(msg.requestId) || !isRuntimeAccountUsageProvider(msg.provider) || !isRuntimeLimitResetIdempotencyKey(msg.idempotencyKey)
          || (msg.kind !== undefined && !isRuntimeLimitResetKind(msg.kind))) {
          this.recordDaemonEvent("daemon.runtime_account_usage.limit_reset", { outcome: "message_dropped" });
          break;
        }
        void this.redeemRuntimeLimitReset(msg.requestId, msg.provider, msg.idempotencyKey, {
          ...(msg.kind ? { kind: msg.kind } : {}),
          ...(msg.onboardingRequiredReason === true ? { onboardingRequiredReason: true } : {}),
        });
        break;

      case "machine:runtime_account_usage:limit_resets:read":
        if (!isRuntimeAuthRequestId(msg.requestId) || !isRuntimeAccountUsageProvider(msg.provider)) {
          this.recordDaemonEvent("daemon.runtime_account_usage.limit_reset", { operation: "read", outcome: "message_dropped" });
          break;
        }
        void this.readRuntimeLimitResets(msg.requestId, msg.provider, {
          // Anything but an explicit `false` is "at the limit": the refusal is the safe side.
          atFiveHourLimit: msg.atFiveHourLimit !== false,
          atFiveHourLimitConsent: msg.atFiveHourLimitConsent === true,
          includeFiveHour: msg.includeFiveHour === true,
          ...(msg.onboardingRequiredReason === true ? { onboardingRequiredReason: true } : {}),
        });
        break;

      case "machine:migration_transport:lease":
        this.handleMigrationTransportLease(msg);
        break;

      case "machine:migration:cancel":
        void this.handleMigrationCancellation(msg);
        break;

      case "ping":
        this.connection.send({ type: "pong" });
        break;

      case "computer:restart":
      case "computer:upgrade": {
        // Managed-Computer remote control. Only acts when this runner was
        // launched by a Computer service (onComputerControl wired); a raw
        // daemon has no service to drive and ignores it.
        const action = msg.type === "computer:restart" ? "restart" : "upgrade";
        const operationId = msg.operationId ?? msg.requestId;
        const requestId = msg.requestId ?? msg.operationId;
        const alreadyDurable = operationId
          ? this.options.getComputerLifecycleAcks?.().some((ack) =>
              (ack.operationId ?? ack.requestId) === operationId
            ) ?? false
          : false;
        if (operationId && (alreadyDurable || this.handledComputerControlOperationIds.has(operationId))) {
          this.recordDaemonEvent("daemon.computer_control.replayed", {
            action,
            operation_id: operationId,
            outcome: "ignored",
          });
          break;
        }
        if (operationId) this.handledComputerControlOperationIds.add(operationId);
        // Reconciler step 13: only a runner with the drain channel drains
        // (the service drains every runner through it), and never longer
        // than the cap, whatever the Server asked for.
        const drain = msg.type === "computer:upgrade" && this.upgradeDrain ? clampComputerUpgradeDrain(msg.drain) : null;
        this.recordDaemonEvent("daemon.computer_control.received", {
          action,
          handled: Boolean(this.options.onComputerControl),
          ...(operationId ? { operation_id: operationId } : {}),
          ...(requestId ? { request_id: requestId } : {}),
          ...(drain ? { drain_ms: drain.deadlineMs } : {}),
        });
        if (this.options.onComputerControl) {
          const ctx: ComputerControlContext = {
            flushUpgradeSteps: () => { void this.flushComputerUpgradeSteps(false); },
            ...(action === "upgrade" && requestId
              ? { reportUpgradeReceipt: (error: unknown) => this.sendComputerUpgradeFailure(requestId, error) }
              : {}),
            operationId,
            requestId,
            ...(msg.type === "computer:upgrade" && typeof msg.targetVersion === "string" ? { targetVersion: msg.targetVersion } : {}),
            ...(drain ? { drain } : {}),
            readDiskAvailableBytes,
          };
          // May be async while the runner relays supervisor progress; don't
          // block the message loop — surface failures via logs/trace.
          void Promise.resolve()
            .then(() => {
              // #proj-raft-computer:#130: the version goes to the installer's command line; only a plain release version is passed on.
              if (ctx.targetVersion !== undefined && !isComputerUpgradeTargetVersion(ctx.targetVersion)) {
                throw new Error("UPGRADE_START_REJECTED: the target version is not a release version");
              }
              return this.options.onComputerControl!(action, ctx);
            })
            .catch((err) => {
              const message = err instanceof Error ? err.message : String(err);
              logger.error(
                `[Daemon] computer:${action} control handler failed: ${message}`,
              );
              if (!requestId) return;
              if (action === "restart") {
                this.connection.send({
                  type: "computer:restart:done",
                  requestId,
                  ok: false,
                  error: computerControlFailureCode(message),
                });
                return;
              }
              this.sendComputerUpgradeFailure(requestId, err);
            });
        } else {
          logger.info(`[Daemon] Ignoring computer:${action} — not launched by a Computer service.`);
        }
        break;
      }

      case "computer:lifecycle:receipt": {
        if (this.options.onComputerLifecycleReceipt) {
          void Promise.resolve(this.options.onComputerLifecycleReceipt(msg.operationId, msg.phase))
            .catch((err) => {
              logger.warn(
                `[Daemon] lifecycle receipt persistence failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
        }
        break;
      }
    }
  }

  /**
   * One detection path for both the on-demand `runtime_models:detect` request and
   * the unsolicited catalog push. Shares the probe gate key, so a push and a
   * request for the same runtime join one detection instead of spawning twice.
   */
  /**
   * The on-demand read behind a form's model list: served from the
   * stale-while-revalidate cache unless `force` (the form's refresh action).
   * Runtimes without their own detection answer from a static catalog and
   * need no cache.
   */
  private readRuntimeModelOutcome(
    runtime: string,
    span: ActiveSpan,
    force: boolean,
  ): Promise<{ outcome: RuntimeModelSourceOutcome; cache: RuntimeModelCacheRead | "static" }> {
    // RAFT_DAEMON_ALLOWED_RUNTIMES: a runtime this Computer does not run is never spawned to list its models.
    if (!isRuntimeAllowed(runtime)) return Promise.resolve({ outcome: { kind: "unsupported" }, cache: "static" });
    if (typeof tryGetDriver(runtime)?.detectModels !== "function") {
      return this.detectRuntimeModelOutcome(runtime, span).then((outcome) => ({ outcome, cache: "static" as const }));
    }
    return this.runtimeModelCache.read(runtime, (mode) => {
      if (mode === "foreground") return this.detectRuntimeModelOutcome(runtime, span);
      const refreshSpan = this.tracer.startSpan("daemon.runtime_models.refresh", {
        surface: "daemon",
        kind: "internal",
        attrs: { runtime },
      });
      return this.detectRuntimeModelOutcome(runtime, refreshSpan).then(
        (outcome) => {
          refreshSpan.end("ok", { attrs: { outcome: outcome.kind } });
          return outcome;
        },
        (err: unknown) => {
          refreshSpan.end("error", { attrs: { outcome: "error", error_class: errorClassOf(err) } });
          throw err;
        },
      );
    }, { force });
  }

  private detectRuntimeModelOutcome(runtime: string, span: ActiveSpan): Promise<RuntimeModelSourceOutcome> {
    if (this.runtimeModelDetector) return this.runtimeModelDetector(runtime);
    const driver = tryGetDriver(runtime);
    const staticSource = driver ? getStaticRuntimeModelSourceSet(runtime) : undefined;
    if (typeof driver?.detectModels === "function") {
      const runtimeVersion = this.lastReadyRuntimeVersions[runtime];
      return this.probeGate.run(`runtime_models:${runtime}`, () =>
        driver.detectModels!({ tracer: this.tracer, span, ...(runtimeVersion ? { runtimeVersion } : {}) }),
      );
    }
    return Promise.resolve(staticSource ? { kind: "live", value: staticSource } : { kind: "unsupported" });
  }

  /**
   * Push each detected runtime's model list (id + the runtime's own label) so the
   * server holds the single copy every model-name surface reads. Runtimes run one
   * at a time to avoid spawning every CLI at once on connect. Only a live result
   * is sent: an error, missing login or unsupported runtime leaves the server's
   * previous copy in place rather than blanking it.
   */
  /**
   * Single-flight entry for the catalog push. Detection spawns each runtime's CLI
   * (some take seconds), so a flapping connection must not re-run it on every
   * reconnect: a connect-triggered push is skipped when a complete round ran
   * within MODEL_CATALOG_RECONNECT_MIN_INTERVAL_MS and the runtime ids/versions
   * are unchanged, or when any round (complete or not) started within
   * MODEL_CATALOG_RECONNECT_MIN_START_INTERVAL_MS. `rescan` forces a round. A trigger arriving mid-round is
   * folded into one follow-up round after the current one.
   */
  /**
   * Re-detects the installed runtimes and their models, and pushes both: the
   * server's `machine:runtimes:rescan`, and a sign-in change from the web for a
   * runtime whose models follow it (Pi and OpenCode list their signed-in
   * providers' models; Antigravity the account's). Only while connected: the
   * next connect detects anyway.
   */
  private rescanRuntimes(authoritativeFor?: string): void {
    if (!this.connection.connected) return;
    if (authoritativeFor) {
      this.authoritativeCatalogRuntimes.add(authoritativeFor);
      if (authoritativeFor === "pi") this.authoritativeCatalogRuntimes.add("pi-sdk");
    }
    void this.emitReady(undefined, { publishCatalogForce: true }).then((readySent) => {
      // task #1268: with async detection the catalog follows the round's inventory, not the pending frame.
      if (readySent && !this.detectionRound) this.requestRuntimeModelCatalogPublish(true);
    });
  }

  private startClosedModelCatalogRefreshTimer(): void {
    this.stopClosedModelCatalogRefreshTimer();
    const intervalMs = this.options.closedModelCatalogRefreshIntervalMs ?? MODEL_CATALOG_CLOSED_REFRESH_INTERVAL_MS;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    this.closedCatalogRefreshTimer = setInterval(() => {
      if (!this.connection.connected) return;
      const targets = this.lastReadyRuntimes.filter((runtime) => runtimeHasClosedModelCatalog(runtime));
      if (targets.length === 0) return;
      this.requestRuntimeModelCatalogPublish(true, targets);
    }, intervalMs);
    this.closedCatalogRefreshTimer.unref?.();
  }

  /**
   * #proj-raft-computer:#180: voice sessions idle for 7 days are dropped with
   * their transcripts (agentVoiceSession.ts): shortly after start (off the
   * connect path: each transcript lookup scans the runtime's projects), then daily.
   */
  private startVoiceSessionSweep(): void {
    this.stopVoiceSessionSweep();
    this.voiceSessionStartSweepTimer = setTimeout(() => {
      this.voiceSessionStartSweepTimer = null;
      this.sweepIdleVoiceSessions();
    }, VOICE_SESSION_START_SWEEP_DELAY_MS);
    this.voiceSessionStartSweepTimer.unref?.();
    this.voiceSessionSweepTimer = setInterval(() => this.sweepIdleVoiceSessions(), VOICE_SESSION_SWEEP_INTERVAL_MS);
    this.voiceSessionSweepTimer.unref?.();
  }

  private stopVoiceSessionSweep(): void {
    if (this.voiceSessionStartSweepTimer) {
      clearTimeout(this.voiceSessionStartSweepTimer);
      this.voiceSessionStartSweepTimer = null;
    }
    if (this.voiceSessionSweepTimer) {
      clearInterval(this.voiceSessionSweepTimer);
      this.voiceSessionSweepTimer = null;
    }
  }

  /**
   * #200/#201: the agents dir is shared by every server's runner on this
   * Computer: an agent's state there is this runner's to hand back, keep,
   * sweep or remove only when its workspace owner marker names this runner's
   * server. Unknown server, no marker, another server's: not this runner's.
   */
  private ownsAgentState(agentId: string): boolean {
    const serverId = this.localServerId();
    return serverId !== null && readWorkspaceOwnerServerId(this.agentsDataDir, agentId) === serverId;
  }

  private sweepIdleVoiceSessions(): void {
    try {
      const { expired, agents } = sweepIdleVoiceSessions({
        agentsDir: this.agentsDataDir,
        homeDirs: this.agentHosts.voiceSessionHomeDirs?.() ?? [],
        nowMs: currentTimeMs(),
        busy: (agentId) => this.agentHosts.sideAskRunning?.(agentId) ?? false,
        // #201: another server's runner on this Computer sweeps its own agents' sessions.
        owns: (agentId) => this.ownsAgentState(agentId),
      });
      if (expired > 0) this.recordDaemonEvent("daemon.agent.voice_session.expired", { count: expired, agents });
    } catch {
      // Best effort: the next sweep tries again.
    }
  }

  private stopClosedModelCatalogRefreshTimer(): void {
    if (this.closedCatalogRefreshTimer) {
      clearInterval(this.closedCatalogRefreshTimer);
      this.closedCatalogRefreshTimer = null;
    }
  }

  private requestModelUnsupportedCatalogRefresh(agentId: string): void {
    if (!this.connection.connected) return;
    const runtime = this.knownAgentRuntimes.get(agentId);
    if (!runtime) return;
    const now = currentTimeMs();
    const last = this.lastModelUnsupportedRefreshAtMs.get(runtime);
    if (last !== undefined && now - last < MODEL_UNSUPPORTED_CATALOG_REFRESH_COOLDOWN_MS) return;
    this.lastModelUnsupportedRefreshAtMs.set(runtime, now);
    this.requestRuntimeModelCatalogPublish(true, [runtime]);
  }

  private requestRuntimeModelCatalogPublish(force: boolean, onlyRuntimes?: readonly string[]): void {
    const targeted = onlyRuntimes ? [...new Set(onlyRuntimes.filter((r) => r.length > 0))] : null;
    if (targeted && targeted.length === 0) return;
    if (this.catalogPublishInFlight) {
      const prev = this.catalogPublishQueued;
      const mergedRuntimes = !prev
        ? targeted
        : prev.runtimes === null || targeted === null
          ? null
          : [...new Set([...prev.runtimes, ...targeted])];
      this.catalogPublishQueued = { force: force || (prev?.force ?? false), runtimes: mergedRuntimes };
      return;
    }
    const runtimeSignature = this.lastReadyRuntimeSignature;
    const now = currentTimeMs();
    if (!force && targeted === null) {
      if (
        this.lastCatalogPublish?.runtimeSignature === runtimeSignature
        && now - this.lastCatalogPublish.atMs < MODEL_CATALOG_RECONNECT_MIN_INTERVAL_MS
      ) {
        return;
      }
      if (this.lastCatalogRoundStartMs !== null && now - this.lastCatalogRoundStartMs < MODEL_CATALOG_RECONNECT_MIN_START_INTERVAL_MS) {
        return;
      }
    }
    if (targeted === null) this.lastCatalogRoundStartMs = now;
    this.catalogPublishInFlight = true;
    void this.publishRuntimeModelCatalogs(targeted)
      .then((completed) => {
        // Only a full round that reached every runtime while connected counts; a
        // round cut short by a disconnect must not suppress the next connect.
        if (completed && targeted === null) this.lastCatalogPublish = { atMs: currentTimeMs(), runtimeSignature };
      })
      .finally(() => {
        this.catalogPublishInFlight = false;
        const queued = this.catalogPublishQueued;
        this.catalogPublishQueued = null;
        if (queued && this.connection.connected) {
          this.requestRuntimeModelCatalogPublish(queued.force, queued.runtimes ?? undefined);
        }
      });
  }

  /**
   * Returns true only when every runtime's result reached the same connection the
   * round started on. The connection generation moves on every disconnect and
   * connect, so a flap between two runtimes (even one that reconnects before the
   * next check) marks the round incomplete and the next connect pushes again.
   */
  private async publishRuntimeModelCatalogs(onlyRuntimes?: readonly string[] | null): Promise<boolean> {
    const generation = this.lifecycleOriginConnectionGeneration;
    const sameConnection = () => this.connection.connected && generation === this.lifecycleOriginConnectionGeneration;
    const runtimes = (onlyRuntimes ?? this.lastReadyRuntimes).filter((runtime) => runtime !== "builtin" && isRuntimeAllowed(runtime));
    for (const runtime of runtimes) {
      if (!sameConnection()) return false;
      const span = this.tracer.startSpan("daemon.runtime_models.catalog", {
        surface: "daemon",
        kind: "internal",
        attrs: { runtime },
      });
      // Taken before the detection starts: only a detection that began after the
      // sign-in change may clear the list. A round already detecting when it
      // happened leaves the flag to the round queued behind it.
      const authoritative = this.authoritativeCatalogRuntimes.delete(runtime);
      try {
        const outcome = await this.detectRuntimeModelOutcome(runtime, span);
        // The connect-time push always detects afresh; it also warms the form cache.
        this.runtimeModelCache.store(runtime, outcome);
        const frame = runtimeModelCatalogFrame(runtime, outcome, authoritative);
        const models = frame?.models ?? [];
        if (frame) {
          if (!sameConnection()) {
            span.end("ok", { attrs: { outcome: "connection_changed", models_count: models.length } });
            if (authoritative) this.authoritativeCatalogRuntimes.add(runtime);
            return false;
          }
          this.connection.send(frame);
        }
        span.end("ok", { attrs: { outcome: models.length > 0 ? "sent" : frame ? "cleared" : outcome.kind, models_count: models.length } });
      } catch (err) {
        span.end("error", { attrs: { outcome: "error", error_class: errorClassOf(err) } });
      }
    }
    return sameConnection();
  }

  private emitReadyIfConnected(): void {
    if (this.connection.connected) void this.emitReady();
  }

  /** task #1268: may this connection's `ready` defer detection to a child round? Context wins over the handshake header. */
  private asyncDetectionAllowed(): boolean {
    const capabilities = this.serverContextCapabilities ?? new Set(this.connection.handshakeServerCapabilities);
    return capabilities.has(SERVER_CAPABILITY_RUNTIME_DETECTION_ASYNC_V1);
  }

  /** The server's migration summary accepts `excludedIgnoredBySource`. Context wins over the handshake header. */
  private serverAcceptsMigrationIgnoreSources(): boolean {
    if (this.machineContextConflict) return false;
    const capabilities = this.serverContextCapabilities ?? new Set(this.connection.handshakeServerCapabilities);
    return capabilities.has(SERVER_CAPABILITY_MIGRATION_BACKUP_IGNORE_SOURCES_V1);
  }

  /** The server's migration summary accepts `excludedIgnoredPartial`. Context wins over the handshake header. */
  private serverAcceptsMigrationIgnoredPartial(): boolean {
    if (this.machineContextConflict) return false;
    const capabilities = this.serverContextCapabilities ?? new Set(this.connection.handshakeServerCapabilities);
    return capabilities.has(SERVER_CAPABILITY_MIGRATION_IGNORED_PARTIAL_V1);
  }

  /** The server's migration summary accepts `skippedUnreadable`. Context wins over the handshake header. */
  private serverAcceptsMigrationSkippedUnreadable(): boolean {
    if (this.machineContextConflict) return false;
    const capabilities = this.serverContextCapabilities ?? new Set(this.connection.handshakeServerCapabilities);
    return capabilities.has(SERVER_CAPABILITY_MIGRATION_SKIPPED_UNREADABLE_V1);
  }
  /** The server reads `/arrived`'s `skippedLinks` into the migration summary. Context wins over the handshake header. */
  private serverAcceptsMigrationSkippedLinks(): boolean {
    if (this.machineContextConflict) return false;
    const capabilities = this.serverContextCapabilities ?? new Set(this.connection.handshakeServerCapabilities);
    return capabilities.has(SERVER_CAPABILITY_MIGRATION_SKIPPED_LINKS_V1);
  }
  /** The server's migration summary accepts `ignoreLinesNotApplied`. Context wins over the handshake header. */
  private serverAcceptsMigrationIgnoreLinesNotApplied(): boolean {
    if (this.machineContextConflict) return false;
    const capabilities = this.serverContextCapabilities ?? new Set(this.connection.handshakeServerCapabilities);
    return capabilities.has(SERVER_CAPABILITY_MIGRATION_IGNORE_LINES_NOT_APPLIED_V1);
  }
  /** The server's migration summary accepts `includedLargest`. Context wins over the handshake header. */
  private serverAcceptsMigrationIncludedLargest(): boolean {
    if (this.machineContextConflict) return false;
    const capabilities = this.serverContextCapabilities ?? new Set(this.connection.handshakeServerCapabilities);
    return capabilities.has(SERVER_CAPABILITY_MIGRATION_INCLUDED_LARGEST_V1);
  }
  /** The server's migration summary accepts the Phase 0 measures. Context wins over the handshake header. */
  private serverAcceptsMigrationPhase0Measure(): boolean {
    if (this.machineContextConflict) return false;
    const capabilities = this.serverContextCapabilities ?? new Set(this.connection.handshakeServerCapabilities);
    return capabilities.has(SERVER_CAPABILITY_MIGRATION_PHASE0_MEASURE_V1);
  }

  /** The server has the two-pass move's routes and summary field. Context wins over the handshake header. */
  private serverAcceptsMigrationPrecopy(): boolean {
    if (this.machineContextConflict) return false;
    const capabilities = this.serverContextCapabilities ?? new Set(this.connection.handshakeServerCapabilities);
    return capabilities.has(SERVER_CAPABILITY_MIGRATION_PRECOPY_V1);
  }


  /** The server's source-progress report accepts `userIgnoreAdditions`. Context wins over the handshake header. */
  private serverAcceptsMigrationUserIgnoreReceipt(): boolean {
    if (this.machineContextConflict) return false;
    const capabilities = this.serverContextCapabilities ?? new Set(this.connection.handshakeServerCapabilities);
    return capabilities.has(SERVER_CAPABILITY_MIGRATION_USER_IGNORE_RECEIPT_V1);
  }

  /** The server's source-progress report accepts `phase: "draining"`. Context wins over the handshake header. */
  private serverAcceptsMigrationSourceDrainProgress(): boolean {
    if (this.machineContextConflict) return false;
    const capabilities = this.serverContextCapabilities ?? new Set(this.connection.handshakeServerCapabilities);
    return capabilities.has(SERVER_CAPABILITY_MIGRATION_SOURCE_DRAIN_PROGRESS_V1);
  }

  /** The server's usage snapshot schema reads `limitResetsAvailable`. Context wins over the handshake header. */
  private serverReadsLimitResets(): boolean {
    if (this.machineContextConflict) return false;
    const capabilities = this.serverContextCapabilities ?? new Set(this.connection.handshakeServerCapabilities);
    return capabilities.has(SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_LIMIT_RESETS_V1);
  }

  /** Whether the server's usage snapshot schema reads `accounts[].credits`. Context wins over the handshake header. */
  private serverReadsCredits(): boolean {
    if (this.machineContextConflict) return false;
    const capabilities = this.serverContextCapabilities ?? new Set(this.connection.handshakeServerCapabilities);
    return capabilities.has(SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_CREDITS_V1);
  }

  /** Whether the server's usage snapshot schema reads `accounts[].unsupportedReason`. Context wins over the handshake header. */
  private serverReadsUnsupportedReasons(): boolean {
    if (this.machineContextConflict) return false;
    const capabilities = this.serverContextCapabilities ?? new Set(this.connection.handshakeServerCapabilities);
    return capabilities.has(SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_UNSUPPORTED_REASON_V1);
  }

  /**
   * Which window scopes the server's usage snapshot schema reads: every kind
   * (V2, `models` included), `account` and `model` only (V1), or none.
   * Context wins over the handshake header.
   */
  private serverWindowScopes(): "all" | "account_and_model" | "none" {
    if (this.machineContextConflict) return "none";
    const capabilities = this.serverContextCapabilities ?? new Set(this.connection.handshakeServerCapabilities);
    if (capabilities.has(SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_WINDOW_SCOPE_V2)) return "all";
    return capabilities.has(SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_WINDOW_SCOPE_V1) ? "account_and_model" : "none";
  }

  /**
   * A usage snapshot in the shape this server accepts: an older server's
   * strict schema refuses fields it does not know. A `models` scope a V1
   * server does not know leaves its window unscoped, never the snapshot
   * refused.
   */
  private snapshotForServer(snapshot: RuntimeAccountUsageSnapshot): RuntimeAccountUsageSnapshot {
    const withReasons = this.serverReadsUnsupportedReasons() ? snapshot : withoutUnsupportedReasons(snapshot);
    const withCredits = this.serverReadsCredits() ? withReasons : withoutCredits(withReasons);
    const withResets = this.serverReadsLimitResets() ? withCredits : withoutLimitResets(withCredits);
    switch (this.serverWindowScopes()) {
      case "all": return withResets;
      case "account_and_model": return withoutModelsScopes(withResets);
      case "none": return withoutWindowScopes(withResets);
    }
  }

  /**
   * Spends one of the provider account's limit resets (a person's confirmed
   * click on the web; the server checked who may), then reads that provider's
   * usage again whatever the outcome, and answers with both. The read's gate
   * key carries the request id, so it never joins a read that started before
   * this redeem landed, a scheduled one or another person's redeem.
   */
  private async redeemRuntimeLimitReset(
    requestId: string,
    provider: RuntimeAccountUsageProvider,
    idempotencyKey: RuntimeLimitResetIdempotencyKey,
    input: RuntimeLimitResetRedeemInput,
  ): Promise<void> {
    const { kind } = input;
    const startedAt = currentTimeMs();
    let report: RuntimeLimitResetReport = {};
    // The redeemer never throws (a rejection is `unknown`); this guards a test seam that does.
    const result: RuntimeLimitResetResult = await this.runtimeLimitResetRedeemer(provider, idempotencyKey, input, (seen) => { report = seen; })
      .catch((): RuntimeLimitResetResult => ({ kind: "unknown" }));
    const redeemedAtMs = currentTimeMs();
    const snapshot = await this.probeGate
      .run(`runtime_account_usage_after_limit_reset:${provider}:${requestId}`, () => this.runtimeAccountUsageCollector(provider))
      .catch(() => null);
    this.reconcileQuotaLimitsFromAccountUsage(provider, snapshot, { redeemed: result.kind === "reset", ...(result.kind === "reset" ? { evidenceAtMs: redeemedAtMs } : {}) });
    this.connection.send({
      type: "machine:runtime_account_usage:limit_reset:result",
      requestId,
      result,
      ...(snapshot ? { snapshot: this.snapshotForServer(snapshot) } : {}),
    });
    const durationMs = currentTimeMs() - startedAt;
    this.recordDaemonEvent("daemon.runtime_account_usage.limit_reset", {
      outcome: result.kind,
      provider,
      ...("reason" in result ? { reason: result.reason } : {}),
      snapshot_sent: snapshot !== null,
      ...(snapshot?.accounts[0]?.limitResetsAvailable !== undefined ? { limit_resets_available: snapshot.accounts[0].limitResetsAvailable } : {}),
      ...(kind ? { reset_kind: kind } : {}),
      ...(result.kind === "unknown" && result.fiveHourSpent ? { five_hour_spent: true } : {}),
      ...(report.claudeVersion ? { claude_version: report.claudeVersion } : {}),
      ...(report.oarOutcome ? { oar_outcome: report.oarOutcome } : {}),
      ...(report.startupScreen ? { startup_screen: report.startupScreen } : {}),
      ...(report.onboardingCompleted ? { onboarding_completed: true } : {}),
      duration_ms: durationMs,
    });
    logLimitResetAnswer("redeem", requestId, provider, result, report, durationMs);
  }

  /**
   * #proj-runtime:#98: when a limit reset is redeemed or a fresh default-account
   * usage read shows no full account-level window (or an earlier reset), release
   * or shorten matching `quota_exhausted` holds on both hosts. Uses a causality
   * fence (`evidenceAtMs`) so a coalesced/stale read started before a newer
   * quota hit never releases or shortens the newer hold.
   */
  private reconcileQuotaLimitsFromAccountUsage(
    provider: RuntimeAccountUsageProvider,
    snapshot: RuntimeAccountUsageSnapshot | null,
    options: { redeemed?: boolean; evidenceAtMs?: number },
  ): void {
    const ledger = this.providerLimitLedgerService.ledger;
    const key = sharedProviderLimitCredentialKey(provider);
    const now = currentTimeMs();
    const matchesPool = (pool: string | undefined) => provider === "kimi"
      ? isKimiManagedQuotaPool(pool)
      : pool === undefined;
    // #proj-runtime:#102, #proj-runtime:#161: Claude quota holds live in per-model
    // (`model:*`) or per-agent (`self:*`) pools on the shared credential; a
    // redeemed reset or a clear account-wide reading releases them too (leaving
    // third-party `provider:*` gateways untouched).
    const releasesPool = (pool: string | undefined) => matchesPool(pool)
      || (provider === "claude" && pool !== undefined && (pool.startsWith("model:") || pool.startsWith("self:")));
    if (options.redeemed) {
      const evidenceAtMs = options.evidenceAtMs ?? now;
      ledger.releaseMatching(
        key,
        "limit_reset_redeemed",
        { host: "daemon" },
        (record) => record.providerLimitKind === "quota_exhausted"
          && record.recordedAtMs <= evidenceAtMs
          && releasesPool(record.pool),
        now,
      );
      return;
    }
    if (!snapshot || provider === "antigravity") return;
    const collectedMs = Date.parse(snapshot.collectedAt);
    const evidenceAtMs = options.evidenceAtMs ?? (Number.isFinite(collectedMs) ? Math.min(collectedMs, now) : now);
    // The default account is the machine login's; an account read from agents'
    // own folders (`agentIds`) is each of those agents' own credential.
    for (const account of snapshot.accounts) {
      const keys: ProviderLimitCredentialKey[] = account.agentIds === undefined
        ? [key]
        : account.agentIds.map((agentId) => ownProviderLimitCredentialKey(agentId)).filter((own) => ledger.has(own));
      if (keys.length === 0) continue;
      const status = wireAccountQuotaStatus(account, now);
      for (const each of keys) this.reconcileQuotaLimit(ledger, each, status, { now, evidenceAtMs, matchesPool, releasesPool });
    }
  }

  /**
   * A fresh reading of the account `key` signs in with: room in its windows
   * releases its `quota_exhausted` holds; a full window with a known reset
   * moves the hold's end to that reset, so the held deliveries try it then.
   */
  private reconcileQuotaLimit(
    ledger: ProviderLimitLedger,
    key: ProviderLimitCredentialKey,
    status: AccountUsageQuotaStatus,
    at: { now: number; evidenceAtMs: number; matchesPool: (pool: string | undefined) => boolean; releasesPool: (pool: string | undefined) => boolean },
  ): void {
    const { now, evidenceAtMs, matchesPool, releasesPool } = at;
    if (status.kind === "clear") {
      ledger.releaseMatching(
        key,
        "account_usage_available",
        { host: "daemon" },
        (record) => record.providerLimitKind === "quota_exhausted"
          && record.recordedAtMs <= evidenceAtMs
          && releasesPool(record.pool),
        now,
      );
      return;
    }
    if (status.kind === "exhausted" && status.resetsAt) {
      const newDelayMs = providerLimitBackoffDelayMs({
        providerLimit: { kind: "quota_exhausted", resetsAt: status.resetsAt },
        exponentialDelayMs: 0,
        nowMs: now,
      });
      const newUntilMs = now + newDelayMs;
      ledger.shortenMatchingQuotaResets(
        key,
        { untilMs: newUntilMs, resetsAt: status.resetsAt, nowMs: now, maxRecordedAtMs: evidenceAtMs, minShortenMs: 60_000 },
        { host: "daemon" },
        (record) => matchesPool(record.pool),
      );
    }
  }

  /**
   * Reads which limit resets the provider account holds (a person's click on
   * the web; never a poll) and answers with them. Only a runtime with OAR's
   * `inspectLimitResets` (Claude) has kinds to read; an account at its 5-hour
   * limit is refused without consent.
   */
  private async readRuntimeLimitResets(
    requestId: string,
    provider: RuntimeAccountUsageProvider,
    input: RuntimeLimitResetsReadInput,
  ): Promise<void> {
    const startedAt = currentTimeMs();
    let report: RuntimeLimitResetReport = {};
    // The reader never throws (a rejection is `unknown`); this guards a test seam that does.
    const result: RuntimeLimitResetsReadResult = await this.runtimeLimitResetsReader(provider, input, (seen) => { report = seen; })
      .catch((): RuntimeLimitResetsReadResult => ({ kind: "unknown" }));
    this.connection.send({ type: "machine:runtime_account_usage:limit_resets:read:result", requestId, result });
    const durationMs = currentTimeMs() - startedAt;
    this.recordDaemonEvent("daemon.runtime_account_usage.limit_reset", {
      operation: "read",
      outcome: result.kind,
      provider,
      ...("reason" in result ? { reason: result.reason } : {}),
      ...(result.kind === "read" ? {
        ...(result.program ? { program: result.program } : {}),
        ...(result.fiveHourSpent ? { five_hour_spent: true } : {}),
        available_kinds: result.resets.filter((reset) => reset.state === "available").length,
        unknown_kinds: result.resets.filter((reset) => reset.state === "unknown").length,
        // Each kind's state ("weekly:unknown,fable:none,…"): which kind a screen OAR couldn't read belongs to. Fixed ids and states only.
        kind_states: result.resets.map((reset) => `${reset.kind}:${reset.state}`).join(","),
      } : {}),
      ...(report.claudeVersion ? { claude_version: report.claudeVersion } : {}),
      ...(report.oarOutcome ? { oar_outcome: report.oarOutcome } : {}),
      ...(report.startupScreen ? { startup_screen: report.startupScreen } : {}),
      ...(report.onboardingCompleted ? { onboarding_completed: true } : {}),
      duration_ms: durationMs,
    });
    logLimitResetAnswer("read", requestId, provider, result, report, durationMs);
  }

  private observeServerContextCapabilities(capabilities: readonly string[]): void {
    this.serverContextCapabilities = new Set(capabilities);
    const header = new Set(this.connection.handshakeServerCapabilities);
    const headerSaid = header.has(SERVER_CAPABILITY_RUNTIME_DETECTION_ASYNC_V1);
    const contextSays = this.serverContextCapabilities.has(SERVER_CAPABILITY_RUNTIME_DETECTION_ASYNC_V1);
    if (headerSaid === contextSays) return;
    // The header is only a pre-read of the context. A round already started on
    // the header's word keeps running: its final frame carries the full
    // inventory, which a server without the capability reads as an ordinary
    // ready. A header that under-reported simply means the first ready was
    // synchronous; later rescans follow the context.
    logger.warn(`[Daemon] Server capability mismatch for runtime detection: header=${headerSaid} context=${contextSays}; following machine:context`);
    this.recordDaemonEvent("daemon.runtime.detect.capability_mismatch", {
      header_async: headerSaid,
      context_async: contextSays,
      round_in_flight: Boolean(this.detectionRound),
    });
  }

  private abandonDetectionRound(reason: "reconnect" | "disconnect" | "stop" | "superseded_by_sync"): void {
    const round = this.detectionRound;
    this.detectionRescanRequested = false;
    if (!round) return;
    this.detectionRound = null;
    round.abandoned = true;
    this.recordDaemonEvent("daemon.runtime.detect.round_abandoned", {
      round_id: round.roundId,
      reason,
      child_started: Boolean(round.handle),
    }, "cancelled");
    round.handle?.cancel();
  }

  /**
   * Compare this detection's runtime CLI versions with the last ones recorded
   * on this Raft home: every change is a trace event; a downgrade also stays
   * as a notice for `raft-computer status` (see runtimeCliVersionTracker).
   * Runtimes that ship with the Computer are not CLIs on PATH and are left out.
   * Best-effort: a failed read or write never affects detection or ready.
   */
  private trackRuntimeCliVersions(detected: Record<string, string>): void {
    if (!this.raftHomeExplicit) return;
    this.runtimeCliVersionWrite = this.runtimeCliVersionWrite.then(async () => {
      const state = await readRuntimeCliVersionState(this.slockHome);
      const { changes, next } = observeRuntimeCliVersions(state, detected, currentDate(), runtimeIdsShippedWithComputer());
      for (const change of changes) {
        this.recordDaemonEvent("daemon.runtime.cli_changed", {
          runtime: change.runtime,
          from_version: change.from,
          to_version: change.to,
          direction: change.direction,
        }, change.direction === "downgrade" ? "error" : "ok");
        if (change.direction === "downgrade") {
          logger.warn(`[Daemon] ${change.runtime} CLI went from ${change.from} to ${change.to}; an older copy may be earlier on this Computer's PATH (see \`raft-computer status\`)`);
        }
      }
      if (JSON.stringify(next) !== JSON.stringify(state)) await writeRuntimeCliVersionState(this.slockHome, next);
    }).catch((error: unknown) => {
      logger.warn(`[Daemon] Runtime CLI version record not updated: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /**
   * Reconciler step 15 (B12, measure only, Q-4): live processes still running
   * another CLI version than this detection found, one event per runtime with
   * a count (never agent ids). Nothing is restarted; the data decides whether
   * a version change should restart agents at idle. The OAR host is not
   * counted: it keeps no per-process CLI version.
   */
  private traceRuntimeCliVersionDrift(detected: Record<string, string>): void {
    const live = this.agentReportsService.liveRuntimeCliVersions();
    for (const drift of runtimeCliVersionDrift(live, detected)) {
      this.recordDaemonEvent("daemon.agent.cli_version_drift", {
        runtime: drift.runtime,
        from_version: drift.from,
        to_version: drift.to,
        direction: drift.direction,
        live_agents: drift.liveAgents,
        from_versions: drift.fromVersions,
      });
    }
  }

  private applyDetectionInventory(detection: RuntimeDetection): { runtimes: string[]; runtimeVersions: Record<string, string> } {
    const {
      ids: runtimes,
      versions: runtimeVersions,
      diagnostics: runtimeDiagnostics = {},
      unavailableReasons: runtimeUnavailableReasons = {},
    } = detection;
    this.lastReadyRuntimes = runtimes;
    this.lastReadyRuntimeSignature = JSON.stringify(runtimes.map((id) => [id, runtimeVersions[id] ?? null]));
    this.lastReadyRuntimeVersions = runtimeVersions;
    this.trackRuntimeCliVersions(runtimeVersions);
    this.traceRuntimeCliVersionDrift(runtimeVersions);
    const runtimeInfo = runtimes.map((id) => runtimeVersions[id] ? `${id} (${runtimeVersions[id]})` : id);
    logger.info(`[Daemon] Detected runtimes: ${runtimeInfo.join(", ") || "none"}`);
    for (const [runtime, diagnostic] of Object.entries(runtimeDiagnostics)) {
      // A missing optional runtime is an expected inventory state, re-probed on
      // every ready; only installed-but-broken runtimes (or unknown causes) warn.
      const notInstalled = !runtimes.includes(runtime) && runtimeUnavailableReasons[runtime] === "not_installed";
      const message = `[Daemon] Runtime ${runtime} diagnostic: ${diagnostic}`;
      if (notInstalled) logger.info(message);
      else logger.warn(message);
    }
    return { runtimes, runtimeVersions };
  }

  private async emitReady(
    expectedLifecycleGeneration?: number,
    options: { publishCatalogForce?: boolean } = {},
  ): Promise<boolean> {
    if (this.asyncDetectionAllowed()) {
      return this.emitReadyWithDetectionRound(expectedLifecycleGeneration, options.publishCatalogForce ?? false);
    }
    // Every inventory publication, synchronous or from a round, is ordered
    // through the single round record: a synchronous ready supersedes any round
    // still in flight (its result would be older than what is sent now), so a
    // capability downgrade followed by a rescan can never be overwritten later.
    this.abandonDetectionRound("superseded_by_sync");
    this.cancelRuntimeVersionRecheckInFlight();
    const ticket = ++this.readyPublicationSeq;
    const inventory = this.applyDetectionInventory(this.runtimeDetector());
    return this.sendReadyFrame({ inventory }, expectedLifecycleGeneration, ticket);
  }

  /**
   * task #1268: `ready` first (no inventory, `runtimeDetection: pending`), then
   * one detection round in a child; its result lands only on the connection
   * generation that started it and is followed by a second ready carrying the
   * inventory and `complete` / `incomplete`. A rescan during a round queues
   * exactly one more round instead of a parallel one.
   */
  private async emitReadyWithDetectionRound(expectedLifecycleGeneration: number | undefined, publishCatalogForce: boolean): Promise<boolean> {
    const generation = this.lifecycleOriginConnectionGeneration;
    if (this.detectionRound && this.detectionRound.generation === generation) {
      this.detectionRescanRequested = true;
      this.detectionRound.publishCatalogForce ||= publishCatalogForce;
      this.recordDaemonEvent("daemon.runtime.detect.rescan_coalesced", {
        round_id: this.detectionRound.roundId,
        child_started: Boolean(this.detectionRound.handle),
      });
      return true;
    }
    // Reserve the round before the first await: a second rescan arriving while
    // the pending frame is in flight must coalesce, not start a second child.
    const round: DetectionRoundRecord = { handle: null, generation, roundId: ++this.detectionRoundSeq, publishCatalogForce, abandoned: false };
    this.detectionRound = round;
    // One detection child at a time: this round's ready restarts the quiet check's wait.
    this.cancelRuntimeVersionRecheckInFlight();
    this.recordDaemonEvent("daemon.runtime.detect.round_reserved", { round_id: round.roundId, connection_generation: generation });
    const ticket = ++this.readyPublicationSeq;
    const sent = await this.sendReadyFrame({ inventory: null, runtimeDetection: { status: "pending" } }, expectedLifecycleGeneration, ticket);
    // Disconnected, stopped or superseded while the frame was in flight: the
    // record is no longer ours and nothing may start.
    if (round.abandoned || this.detectionRound !== round) return sent;
    if (!sent || generation !== this.lifecycleOriginConnectionGeneration || !this.connection.connected) {
      this.detectionRound = null;
      return sent;
    }
    this.startDetectionRound(round);
    return true;
  }

  private startDetectionRound(round: DetectionRoundRecord): void {
    const run = this.options.runtimeDetectionRound ?? runRuntimeDetectionRound;
    const knownRuntimeIds = activeDetectionRuntimes().map((runtime) => runtime.id);
    const handle = run({
      knownRuntimeIds,
      ...(this.options.runtimeDetectionDeadlineMs !== undefined ? { deadlineMs: this.options.runtimeDetectionDeadlineMs } : {}),
    });
    round.handle = handle;
    this.recordDaemonEvent("daemon.runtime.detect.round_started", { round_id: round.roundId, connection_generation: round.generation });
    void handle.result.then(
      (result) => this.onDetectionRoundSettled(round, result),
      (error) => this.onDetectionRoundSettled(round, {
        status: "incomplete",
        reason: "child_failed",
        detection: { ids: [], versions: {} },
        unfinishedRuntimes: knownRuntimeIds,
        durationMs: 0,
        detail: error instanceof Error ? error.message.slice(0, 200) : "runner rejected",
      }),
    );
  }

  private async onDetectionRoundSettled(round: DetectionRoundRecord, result: RuntimeDetectionRoundResult): Promise<void> {
    const { generation, roundId } = round;
    if (round.abandoned || this.detectionRound !== round) {
      // Abandoned (disconnect, stop, synchronous supersede) or not the current
      // round: the result lands nowhere. Its child was already killed; report
      // whether that kill was confirmed so a leftover probe is visible.
      if (result.status === "incomplete" && result.cleanup && !result.cleanup.childExited) {
        logger.warn(`[Daemon] Abandoned runtime detection round ${roundId}: child exit not confirmed within ${result.cleanup.waitedMs} ms`);
      }
      return;
    }
    this.detectionRound = null;
    // Claim the publication before any await below: a synchronous ready that
    // starts while this frame is being prepared must win over it.
    const ticket = ++this.readyPublicationSeq;
    if (result.status === "incomplete" && result.cleanup && !result.cleanup.childExited) {
      logger.warn(`[Daemon] Runtime detection round ${roundId}: child exit not confirmed within ${result.cleanup.waitedMs} ms after the kill; a probe may still be running`);
    }
    this.recordDaemonEvent("daemon.runtime.detect.round_settled", {
      round_id: roundId,
      status: result.status,
      duration_ms: result.durationMs,
      detected_runtime_count: result.detection.ids.length,
      ...(result.status === "incomplete"
        ? {
            reason: result.reason,
            unfinished_count: result.unfinishedRuntimes.length,
            ...(result.exitCode !== undefined ? { exit_code: result.exitCode ?? -1 } : {}),
            ...(result.detail ? { detail: result.detail } : {}),
            ...(result.cleanup ? { cleanup_child_exited: result.cleanup.childExited, cleanup_waited_ms: result.cleanup.waitedMs } : {}),
          }
        : {}),
    }, result.status === "complete" ? "ok" : "error");
    if (generation !== this.lifecycleOriginConnectionGeneration || !this.connection.connected) {
      logger.info(`[Daemon] Runtime detection round ${roundId} finished after its connection ended; result discarded`);
      return;
    }
    const inventory = this.applyDetectionInventory(result.detection);
    const report: RuntimeDetectionReport = result.status === "complete"
      ? { status: "complete", durationMs: result.durationMs }
      : { status: "incomplete", reason: result.reason, unfinishedRuntimes: result.unfinishedRuntimes, durationMs: result.durationMs };
    if (result.status === "incomplete") {
      logger.warn(`[Daemon] Runtime detection incomplete (${result.reason}${result.detail ? `: ${result.detail}` : ""}); not probed: ${result.unfinishedRuntimes.join(", ") || "none"}. Rescan from the Computer page to retry.`);
    }
    const sent = await this.sendReadyFrame({ inventory, runtimeDetection: report }, generation, ticket);
    if (!sent) return;
    this.requestRuntimeModelCatalogPublish(round.publishCatalogForce);
    if (this.detectionRescanRequested) {
      this.detectionRescanRequested = false;
      void this.emitReady(generation, { publishCatalogForce: true });
    }
  }

  private async sendReadyFrame(
    frame: { inventory: { runtimes: string[]; runtimeVersions: Record<string, string> } | null; runtimeDetection?: RuntimeDetectionReport },
    expectedLifecycleGeneration: number | undefined,
    publicationTicket: number,
  ): Promise<boolean> {
    const runningAgentIds = this.agentHosts.getRunningAgentIds();
    const idleAgentSessions = this.agentReportsService.getIdleAgentSessionIds();
    const runtimeProfileReports = this.agentReportsService.getAgentRuntimeProfileReports();

    let lifecycleAcks = this.options.getComputerLifecycleAcks?.() ?? [];
    if (this.options.getComputerLifecycleReadyAcks) {
      try {
        lifecycleAcks = await this.options.getComputerLifecycleReadyAcks();
      } catch (error) {
        logger.warn(`[Daemon] Computer lifecycle attestation skipped: ${error instanceof Error ? error.message : String(error)}`);
        this.recordConnectLifecycleError("lifecycle_attestation", "attestation_threw", error);
        lifecycleAcks = [];
      }
    }
    let legacyCredentialExposure: LegacyCredentialExposureReport | null = null;
    try {
      legacyCredentialExposure = legacyCredentialExposureForReady(this.slockHome, this.options.apiKey);
    } catch {
      legacyCredentialExposure = null;
    }
    // Awaited only with a Computer seam: a plain daemon's ready keeps its timing.
    const installerRepairHint = this.options.getComputerInstallerRepairHint ? await this.readComputerInstallerRepairHint() : null;
    // A failed read is unknown, never a refusal.
    const upgradeScope = this.options.getComputerUpgradeScope
      ? parseComputerUpgradeScope(await this.options.getComputerUpgradeScope().catch(() => null))
      : null;
    // Once per server after Raft Desktop's move: the first ready that goes out carries it.
    const migratedFrom = this.options.getComputerMigratedFrom && !this.migratedFromSent
      ? await this.options.getComputerMigratedFrom().catch(() => null)
      : null;
    let lastUpgradeReceipt: ComputerLastUpgradeReceipt | null = null;
    if (this.options.getComputerLastUpgradeReceipt) {
      try {
        lastUpgradeReceipt = await this.options.getComputerLastUpgradeReceipt();
      } catch (error) {
        this.recordConnectLifecycleError("last_upgrade_receipt", "receipt_read_threw", error);
        lastUpgradeReceipt = null;
      }
    }
    if (expectedLifecycleGeneration !== undefined
      && (expectedLifecycleGeneration !== this.lifecycleOriginConnectionGeneration
        || !this.connection.connected)) {
      return false;
    }
    if (publicationTicket !== this.readyPublicationSeq) {
      // A newer ready publication started while this frame waited on the
      // awaits above; sending it now would put an older inventory (or a
      // pending with no round behind it) after the newer one.
      this.recordDaemonEvent("daemon.ready.superseded", {
        runtime_detection_status: frame.runtimeDetection?.status ?? "complete",
        ticket: publicationTicket,
        newest_ticket: this.readyPublicationSeq,
      }, "cancelled");
      return false;
    }
    const osVariant = hostOsVariant();
    // Started in start(); a ready sent before it finishes (macOS runs
    // system_profiler, ~0.3 s) omits it, and the inventory-carrying ready that
    // follows runtime detection, the one the Server persists, has it.
    const { deviceClass, hostProvider, osRelease, osId, osIdLike } = knownHostFacts();
    const { installKind, nodeOnPath } = daemonInstallFacts();
    // #wg-rbac:#27: read here, after the last await and in the same tick as the
    // send, so a credential minted while this frame was prepared is listed
    // once its process or start holds it. One minted later is not listed.
    // The hosts hold each launch's first id; a renewed launch is reported by
    // its current id (and the replaced one during its overlap).
    // #154: a dormant launch's credential is held here too (else a reconcile could revoke it).
    const runnerCredentialIds = heldRunnerCredentialIdsWithRenewals([...this.agentHosts.getHeldRunnerCredentialIds(), ...dormantRunnerCredentialIds()]);
    const oarHostFacts: OarHostFacts = {
      oarHostEnabled: this.oarHostEnabled,
      platform: this.platform,
      cursorSdkAvailable: this.oarHostEnabled && cursorSdkAvailable(),
      cursorSdkAdvertised: this.oarHostEnabled && cursorSdkAdvertised(),
      piRpcAvailable: this.oarHostEnabled && piRpcAvailable({ platform: this.platform }),
      kimiNativeSupportedTarget: this.oarHostEnabled && isKimiNativeSupportedTarget(),
      kimiNativeReady: this.oarHostEnabled && isKimiNativeReady(),
    };
    this.connection.send({
      type: "ready",
      capabilities: [
        "agent:start",
        "agent:stop",
        "agent:deliver",
        "workspace:files",
        DAEMON_CAPABILITY_SEQUENCED_STATUS,
        DAEMON_CAPABILITY_INTERRUPT_TURN,
        DAEMON_CAPABILITY_INTERRUPT_SUBAGENT,
        // #wg-runtime-form:#22: status now and side questions (agentSideAsk.ts).
        DAEMON_CAPABILITY_AGENT_SIDE_ASK,
        // A person's Stop of one `raft proc` job from the Computer page (machine:proc_job:stop); not on Windows (v1).
        ...(daemonRunsProcJobs() ? [DAEMON_CAPABILITY_PROC_STOP] : []),
        // Worker v1: a person's Stop of one Worker from its Workers panel (agent:worker:stop); only with the OAR host's Workers.
        ...(this.workerHost ? [DAEMON_CAPABILITY_WORKER_STOP] : []),
        // #proj-raft-computer:#180: voice calls answered by a voice Worker (agentVoiceWorker.ts); with the OAR host's
        // Workers, whatever the server's worker_v1 says (the voice flag gates it).
        ...(this.workerHost ? [DAEMON_CAPABILITY_AGENT_VOICE_WORKER] : []),
        // #oar-raft:#97: experimental Codex Realtime WebRTC voice calls on live OAR Codex sessions (agentCodexRealtime.ts).
        DAEMON_CAPABILITY_CODEX_REALTIME_VOICE,
        // Worker observability: `agent:worker:events` and the snapshot's new fields (sent only to a server that reads them).
        ...(this.workerHost ? [DAEMON_CAPABILITY_WORKER_EVENTS] : []),
        // Its Workers are told their ending note is posted in the conversation; it reads agent:worker:waits:end.
        ...(this.workerHost ? [DAEMON_CAPABILITY_WORKER_ENDING_NOTE, DAEMON_CAPABILITY_WORKER_WAIT_SIGNALS, DAEMON_CAPABILITY_WORKER_END_REPORT] : []),
        // #22: it answers /worker/delegate and /worker/undelegate, and sends holdings to a server that reads them
        // (docs/contracts/worker-holdings.md).
        ...(this.workerHost ? [DAEMON_CAPABILITY_WORKER_HOLDINGS] : []),
        // "On this computer" checks: computer:checks:config / refresh, answered by computer:checks:report.
        DAEMON_CAPABILITY_COMPUTER_CHECKS,
        DAEMON_CAPABILITY_RUNTIME_AUTH,
        // Kimi and Qoder sign in and out too (RUNTIME_AUTH_RUNTIMES).
        DAEMON_CAPABILITY_RUNTIME_AUTH_V2,
        // Qwen Code: its providers listed and a provider's API key saved from the web.
        DAEMON_CAPABILITY_RUNTIME_AUTH_QWEN_PROVIDER,
        // Antigravity's status and login (OAR 0.97), and its logout (OAR 0.98).
        DAEMON_CAPABILITY_RUNTIME_AUTH_ANTIGRAVITY,
        DAEMON_CAPABILITY_RUNTIME_AUTH_ANTIGRAVITY_LOGOUT,
        // A runtime's own updater when a person presses Upgrade (OAR `Runtime.upgrade`),
        // with post-failure broken-CLI detection (#18017) and rescan.
        DAEMON_CAPABILITY_RUNTIME_UPGRADE,
        DAEMON_CAPABILITY_RUNTIME_UPGRADE_BROKEN_CHECK,
        // A runtime's own installer when a person presses Install and confirms its plan (OAR `Runtime.installPlan` / `install`), then a rescan.
        DAEMON_CAPABILITY_RUNTIME_INSTALL,
        // Migration preflight: whether an agent moved here could answer, read only (runtimePreflight.ts).
        DAEMON_CAPABILITY_RUNTIME_PREFLIGHT,
        // Pi's sign-ins per provider: status, OAuth login, logout, API key (OAR's createPiProviderAuth).
        DAEMON_CAPABILITY_RUNTIME_AUTH_PI,
        // Grok Build's status, device-code login and logout (OAR 0.99).
        DAEMON_CAPABILITY_RUNTIME_AUTH_GROK,
        // OpenCode 2's sign-ins per provider: status, OAuth login, logout, API key (OAR 0.100 createOpencodeProviderAuth).
        DAEMON_CAPABILITY_RUNTIME_AUTH_OPENCODE,
        // Meta Muse Code's status, device-code login and logout (OAR 0.147).
        DAEMON_CAPABILITY_RUNTIME_AUTH_MUSE,
        // MiniMax Code's device-code login, in MiniMax Global or China (OAR 0.150 community runtime); no logout or status query.
        DAEMON_CAPABILITY_RUNTIME_AUTH_MINIMAX_CODE,
        // Spends an account's limit reset from the web (OAR `redeemLimitReset`, Codex).
        DAEMON_CAPABILITY_RUNTIME_LIMIT_RESET,
        // Reads Antigravity's account usage: the bundled OAR (0.142.0+) reads
        // `antigravityRuntime.accountUsage` directly for both manual and
        // automatic background refreshes (#oar-raft:#93).
        DAEMON_CAPABILITY_RUNTIME_ACCOUNT_USAGE_ANTIGRAVITY,
        DAEMON_CAPABILITY_RUNTIME_ACCOUNT_USAGE_ANTIGRAVITY_AUTO,
        // Claude's limit resets by kind, and reading them (OAR 0.102
        // `inspectLimitResets` / `redeemLimitReset` with a `resetId`): only
        // where OAR drives Claude Code (Linux). Elsewhere (macOS) the card
        // keeps showing nothing, never a consent step for a read that could
        // only answer `unsupported_platform`.
        ...(claudeLimitResetsDrivable(this.platform) ? [DAEMON_CAPABILITY_RUNTIME_LIMIT_RESET_CLAUDE_KINDS] : []),
        // `agent:runtime:ready` on a launch's first runtime output.
        DAEMON_CAPABILITY_STARTUP_READINESS,
        // RFC 071: agent:runtime:outcome v1, process spawned/exited, rebind
        // ack processInstanceId, catchupBatchId echo.
        DAEMON_CAPABILITY_RUNTIME_OUTCOME_V1,
        // Task v2: POST /tasks from a message attests its thread (agentCredentialProxy).
        DAEMON_CAPABILITY_TASK_CREATE_FRESHNESS,
        // RFC 060: reads `AgentConfig.runtimeHost` and can run a launch on an
        // OAR session; the server asks for it only from a daemon offering this.
        // Per runtime (`runtime-host:oar:<id>`): runtimeCapabilityReport.ts,
        // which `runtimeCapabilities` below reads too.
        ...oarRuntimeHostCapabilities(oarHostFacts),
        // View Context v0: answers `agent:context_view_request` with one result
        // POST and sends `agent:context_view_availability` (agentContextView/),
        // for agents whose config has `agentContextView` on.
        DAEMON_CAPABILITY_AGENT_CONTEXT_VIEW_V0,
        // Agents searching a context (#wg-ax:#15): `agent:context_search_request`.
        DAEMON_CAPABILITY_AGENT_CONTEXT_SEARCH_V0,
        // A Codex agent's context is read only from its rollouts (#13469).
        DAEMON_CAPABILITY_AGENT_CONTEXT_VIEW_CODEX_ROOT_V1,
        // #wg-rbac:#27: `runnerCredentialIds` below lists every runner
        // credential held here; the server revokes this machine's others.
        DAEMON_CAPABILITY_RUNNER_CREDENTIAL_RECONCILE_V1,
        // #wg-rbac:#27: runner credentials minted for it expire (7 days); the
        // daemon renews them at half-life and on a 401 agent_credential_expired
        // (runnerCredentialRenewal.ts).
        DAEMON_CAPABILITY_RUNNER_CREDENTIAL_RENEW_V1,
        // Reconciler step 11: takes `agent:config` (a new config for a
        // running agent, applied at idle) instead of a restart.
        DAEMON_CAPABILITY_AGENT_CONFIG_PUSH,
        // #wg-runtime-form:#27: reads and launches `runtimeConfig.mode.serviceTier`.
        DAEMON_CAPABILITY_CODEX_SERVICE_TIER_V1,
        // Task #113: reads `runtimeConfig.codexAccess` and runs Codex in that mode
        // or refuses the start (agentHost/oarCodexAccess.ts), never with full access.
        DAEMON_CAPABILITY_CODEX_ACCESS_V1,
        // #oar-raft:#82: writes `runtimeConfig.context` as a Bottega agent's
        // `defaults.context` (agentHost/bottegaProviderHome.ts).
        DAEMON_CAPABILITY_BOTTEGA_CONTEXT_V1,
        // #proj-runtime:#124: registers the deprecated in-process `pi-sdk` driver directly.
        DAEMON_CAPABILITY_RUNTIME_PI_SDK,
        // RFC 071 F9: a runtime-profile control start also renders its
        // resume catch-up (startupInput.ts), so the server may count it as
        // the start that carried the owed catch-up.
        DAEMON_CAPABILITY_CONTROL_START_CATCHUP_V1,
        // #wg-ax:#60: renders `AgentMessage.catchup_skipped_earlier` directly
        // above a conversation's first catch-up message, so the server may use
        // newest-first selection on cold-start catch-up.
        DAEMON_CAPABILITY_CATCHUP_NEWEST_FIRST_V1,
        // Every agent:activity frame states the agent's delivery hold
        // (`deliveryHold`, both hosts); a frame without it: not held.
        DAEMON_CAPABILITY_DELIVERY_HOLD_V1,
        // #136: to a server that reads delivery holds, both hosts ack a
        // delivery once the runtime took it, state their holds
        // (`agent:delivery:hold`, again after every ready), hand held
        // deliveries back and renew pending ones.
        DAEMON_CAPABILITY_DELIVER_ACK_ON_TAKE_V1,
        // #proj-runtime:#139: both hosts emit `agent:turn_failed` after any
        // auto-rewake fails/skips, handle `agent:retry_turn`, and emit
        // `agent:retry_turn_started` once the retried turn starts.
        DAEMON_CAPABILITY_FAILED_TURN_NOTICE,
        // task #1357 item 1: `agent:model_limits` for every Pi session built,
        // each live session's last one sent again after a reconnect.
        DAEMON_CAPABILITY_MODEL_LIMITS_REPORT_V1,
        // #proj-runtime:#67: turn-end compaction resets its context facts after
        // a compaction boundary and waits for a deferred or held inbox drain,
        // so the server may send `turnEndCompaction` here.
        DAEMON_CAPABILITY_TURN_END_COMPACTION_V2,
        // #oar-raft:#58: warm wake recycle carries #proj-runtime:#87 guards
        // (#16004) and excludes `antigravity`, so the server may send
        // `wakeRecycleWarm` here.
        DAEMON_CAPABILITY_WAKE_RECYCLE_WARM_V2,
        // #proj-runtime:#80: every non-resume fresh start builds unified
        // constructed initial context from prior session state, so the server
        // may clear the session on model switches across all runtimes.
        DAEMON_CAPABILITY_CONSTRUCTED_INIT_V1,
        // #proj-runtime:#80: `agent:config` `{ interrupt: true }` writes a
        // one-shot interrupted-turn handoff note so the server may interrupt
        // and immediately restart busy turns on explicit config edits.
        DAEMON_CAPABILITY_AGENT_CONFIG_INTERRUPT,
        // Focus (docs/contracts/agent-focus.md): both hosts and a start's
        // first input write a message tagged `focused` in full and report it
        // read, so the Server may send `AgentConfig.agentFocus` and the tag.
        DAEMON_CAPABILITY_AGENT_FOCUS_V1,
        // The CLI this daemon ships has `raft message resolve --forwarded`, so
        // a forward delivered here may name it for a cut forwarded message.
        FORWARDED_RESOLVE_CAPABILITY,
        // Prints a delivered message's `open_card_hint` (agentRuntimeInput.ts),
        // so the Server may attach it for a card an agent here asked.
        OPEN_CARD_HINT_CAPABILITY,
        // #proj-runtime:#165: Built-in optimistically passes unlisted preset
        // models through on known single-transport providers + OpenRouter and
        // stops pushing the static 1,185-entry `builtin` catalog into Redis.
        DAEMON_CAPABILITY_BUILTIN_OPTIMISTIC_PRESET_MODELS,
        ...BUILT_IN_READY_CAPABILITIES,
        ...(this.options.computerControlViaSupervisor
          ? [COMPUTER_CAPABILITY_SUPERVISOR_MUTATIONS]
          : []),
        // Reconciler step 13: a web upgrade may carry `drain` (computerUpgradeDrain.ts).
        ...(this.upgradeDrain ? [DAEMON_CAPABILITY_COMPUTER_UPGRADE_DRAIN_V1] : []),
        // #140: the Server may push `computer:upgrade:prefetch` (computerUpgradePrefetch.ts).
        ...(this.upgradePrefetch ? [COMPUTER_CAPABILITY_UPGRADE_PREFETCH_V1] : []),
        // #132: a Computer that packs diagnostics bound to this server, and a
        // feedback upload receiver to send them to (fixed at construction);
        // the server sends `diagnosticsBundle` only to daemons advertising this.
        ...(this.options.exportComputerReportIssueDiagnostics && this.feedbackUploadService.configured
          ? [DAEMON_CAPABILITY_FEEDBACK_DIAGNOSTICS_BUNDLE]
          : []),
        ...(this.options.computerServiceIpcUnreachable
          ? [COMPUTER_CAPABILITY_SERVICE_IPC_UNREACHABLE]
          : []),
      ],
      daemonInstanceId: this.daemonInstanceId,
      ...(this.runtimeOutcomeOutbox.unreliableAgents().length > 0
        ? { runtimeOutcomeUnreliableAgents: this.runtimeOutcomeOutbox.unreliableAgents() }
        : {}),
      // task #1268: a pending ready carries NO inventory fields at all.
      ...(frame.inventory ? { runtimes: frame.inventory.runtimes, runtimeVersions: frame.inventory.runtimeVersions } : {}),
      // #proj-runtime:#94: the host routes each runtime of this frame can run here (same frame as `runtimes`).
      ...(frame.inventory
        ? { runtimeCapabilities: runtimeCapabilityReport({ runtimes: frame.inventory.runtimes, runtimeVersions: frame.inventory.runtimeVersions, oarHost: oarHostFacts }) }
        : {}),
      ...(frame.runtimeDetection ? { runtimeDetection: frame.runtimeDetection } : {}),
      runningAgents: runningAgentIds,
      runnerCredentialIds,
      runningAgentConfigRevisions: this.runningAgentConfigRevisions(runningAgentIds),
      hostname: this.options.hostname ?? os.hostname(),
      os: this.options.osDescription ?? `${os.platform()} ${os.arch()}`,
      ...(osVariant ? { osVariant } : {}),
      ...(deviceClass ? { deviceClass } : {}),
      ...(hostProvider ? { hostProvider } : {}),
      ...(osRelease ? { osRelease } : {}),
      ...(osId ? { osId } : {}),
      ...(osIdLike ? { osIdLike } : {}),
      ...(installKind ? { installKind } : {}),
      nodeOnPath,
      daemonVersion: this.daemonVersion,
      ...(this.computerVersion ? { computerVersion: this.computerVersion } : {}),
      migrationTransport: this.getMigrationTransportReady(),
      ...((this.options.getComputerLifecycleAcks || this.options.getComputerLifecycleReadyAcks)
        ? { lifecycleAcks }
        : {}),
      ...(lastUpgradeReceipt ? { lastUpgradeReceipt } : {}),
      ...(legacyCredentialExposure ? { legacyCredentialExposure } : {}),
      ...(installerRepairHint ? { installerRepairHint } : {}),
      ...(upgradeScope ? { upgradeScope } : {}),
      ...(isComputerMigratedFrom(migratedFrom) ? { migratedFrom } : {}),
    });
    if (isComputerMigratedFrom(migratedFrom) && this.connection.connected) {
      this.migratedFromSent = true;
      void this.options.onComputerMigratedFromSent?.().catch((error: unknown) => {
        logger.warn(`[Daemon] migrated-from note not cleared: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    this.lastReadyCarriedUpgradeReceipt = lastUpgradeReceipt !== null;
    // #136: a ready from a new daemon instance clears this machine's holds on
    // the server, so every ready is followed by the current ones (the ready
    // carries `daemonInstanceId`, which the server's hold record names).
    if (this.serverReadsDeliveryHolds) {
      this.agentHosts.restateDeliveryHolds?.();
      this.restateMigrationSourceReleases();
    }
    this.reportedInstallerRepairHint = JSON.stringify(installerRepairHint);
    // Fresh disk and memory reports shortly after every (re)connect, then
    // hourly (disk) and every 5 minutes (memory).
    this.scheduleDiskStatusReport(DISK_STATUS_FIRST_REPORT_DELAY_MS);
    this.scheduleMemoryStatusReport(DISK_STATUS_FIRST_REPORT_DELAY_MS);
    this.scheduleProcJobsSnapshot(PROC_JOBS_SNAPSHOT_DEBOUNCE_MS);
    this.scheduleWorkersSnapshot(WORKERS_SNAPSHOT_CHANGE_DELAY_MS);
    // A ready with an inventory has just detected: the quiet check counts from it.
    if (frame.inventory) this.scheduleRuntimeVersionRecheck();
    this.recordDaemonEvent("daemon.ready.sent", {
      runtimes_count: frame.inventory ? frame.inventory.runtimes.length : -1,
      runtime_detection_status: frame.runtimeDetection?.status ?? "complete",
      running_agents_count: runningAgentIds.length,
      idle_agents_count: idleAgentSessions.length,
      runtime_profile_reports_count: runtimeProfileReports.length,
      runner_credentials_count: runnerCredentialIds.length,
      runner_credentials_expiring_count: expiringRunnerCredentialCount(),
      ...(isComputerMigratedFrom(migratedFrom) ? { migrated_from: migratedFrom } : {}),
    });
    // View Context: the Server keeps the latest availability per agent; a new
    // connection hears it again for every running agent with the feature on.
    this.agentContextViewService.reportAllRunning("ready");
    // task #17: each web-loginable runtime's auth status follows every ready
    // that carries an inventory (startup, reconnect, rescan).
    if (frame.inventory) {
      this.runtimeAuthInventory = [...frame.inventory.runtimes];
      if (this.serverRuntimeAuthRuntimes) this.reportRuntimeAuthStatus("ready", this.runtimeAuthInventory);
      this.syncSharedCredentialWatch();
    }
    return true;
  }

  /**
   * #proj-raft-computer:#68: the login facts this runner persists, in its
   * machine dir. They go back into the ledger before any agent starts, and
   * every change is sent to a server that reads them.
   */
  private openRuntimeReadiness(machineDir: string): void {
    const ledger = this.providerLimitLedgerService.ledger;
    if (this.runtimeReadiness) return;
    try {
      const store = new RuntimeReadinessStore({ file: path.join(machineDir, RUNTIME_READINESS_FILE) });
      store.load();
      store.attach(ledger);
      // A hold restored from the file is tried before agents wait on it again.
      const trials = credentialTrialsFor(ledger);
      for (const key of ledger.invalidKeys()) trials.trialNow(key, "restored");
      store.onChange(() => this.sendRuntimeReadiness());
      // #proj-raft-computer:#69: the machine logins are shared with the other
      // runners on this Computer; keep reading what they saw.
      store.startSharedLoginSync();
      this.runtimeReadiness = store;
    } catch (error) {
      logger.warn(`[Daemon] Runtime readiness store unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** A trial of a machine login (`shared:<runtime>`) with the default account's usage read; null for an agent's own credential or a runtime with no reading. */
  private sharedCredentialTrialProbe(key: ProviderLimitCredentialKey): CredentialTrialProbe | null {
    if (!key.startsWith("shared:")) return null;
    const provider = key.slice("shared:".length);
    if (!isRuntimeAccountUsageProvider(provider)) return null;
    return {
      host: "daemon",
      run: async () => {
        const snapshot = await this.probeGate.run(`runtime_account_usage:${provider}`, () => this.runtimeAccountUsageCollector(provider));
        return credentialTrialVerdictOfHealth(snapshot.accounts.find((account) => account.agentIds === undefined)?.health);
      },
      trace: (attrs) => this.recordDaemonEvent("daemon.credential.trial", { ...attrs, runtime: provider }),
    };
  }

  /** The full readiness snapshot, to a connected server that reads it (on connect and on change; never on a timer). */
  private sendRuntimeReadiness(): void {
    if (!this.runtimeReadiness || !this.serverReadsRuntimeReadiness || !this.connection.connected) return;
    this.connection.send({ type: "machine:runtime_readiness", ...this.runtimeReadiness.report() });
  }

  /**
   * Reconciler step 15 (PR 3): the shared credential homes are watched while
   * the connected server reads both the status report and the change frame,
   * for the runtimes detection found that it reads. The daemon is not told
   * which agents the server keeps paused for a sign-in, and a status query
   * cannot say (a revoked Codex token still reads `logged_in`), so the watch
   * does not wait for a status other than `logged_in`: a stat per source a
   * tick, and the status query only after a change.
   */
  private syncSharedCredentialWatch(): void {
    const watch = this.credentialDiskWatch;
    if (!watch) return;
    const reads = this.serverRuntimeAuthRuntimes;
    const active = this.connection.connected && this.serverReadsRuntimeCredentialsChanged && reads !== null && this.runtimeAuthInventory !== null;
    if (active) {
      const detected = new Set(this.runtimeAuthInventory!.map((runtime) => runtimeAuthRuntimeFor(runtime)));
      watch.setSharedHomes(reads!.filter((runtime) => detected.has(runtime)));
    }
    watch.setSharedHomesActive(active);
  }

  /**
   * A runtime's shared credential changed on disk: the status report follows
   * (the Computer card), and only when that fresh query reads it signed in
   * does the server hear `machine:runtime_credentials:changed`, which lifts
   * the sign-in pauses of the runtime's agents on the shared sign-in. A plain
   * status report never lifts anything. A status-only runtime (DeepSeek
   * Harness: no sign-in, so never `logged_in`) needs only the change, unless
   * the fresh status says it cannot run here at all (`unavailable`): its
   * credentials file changing is the sign-in.
   */
  private async reportSharedCredentialsChanged(runtime: RuntimeAuthRuntime): Promise<void> {
    let status: Awaited<ReturnType<RuntimeAuthHost["reportFreshStatus"]>> = null;
    try {
      status = await this.runtimeAuth.reportFreshStatus("credentials_changed_on_disk", runtime);
    } catch (error) {
      logger.warn(`[Daemon] Runtime auth status after a credential change failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    let signedIn = runtimeAuthStatusOnly(runtime)
      ? status?.kind !== "unavailable" && status?.kind !== "logged_out"
      : status?.kind === "logged_in";
    // #proj-runtime:#124: bundled `pi-sdk` shares `~/.pi/agent/auth.json` with
    // `pi` without needing the external `pi` CLI installed. When `pi`'s status
    // is `unavailable` (CLI absent or too old) while `pi-sdk` is present here,
    // check the Pi auth store directly so disk sign-in fixes still wake paused
    // `pi-sdk` agents.
    if (!signedIn && runtime === "pi" && status?.kind === "unavailable" && this.runtimeAuthInventory?.includes("pi-sdk")) {
      const storeStatus = await this.runtimeAuth.readStatus("pi", "pi-sdk").catch(() => null);
      if (storeStatus?.kind === "logged_in") {
        status = storeStatus;
        signedIn = true;
      }
    }
    const sent = signedIn && this.connection.connected && this.serverReadsRuntimeCredentialsChanged;
    if (sent) this.connection.send({ type: "machine:runtime_credentials:changed", runtime });
    this.recordDaemonEvent("daemon.runtime_credentials.changed", {
      runtime,
      auth_status: status?.kind ?? "none",
      outcome: sent ? "sent" : "not_sent",
    });
  }

  private reportRuntimeAuthStatus(trigger: string, inventory: readonly string[]): void {
    void this.runtimeAuth.reportStatus(trigger, inventory).catch((error: unknown) => {
      logger.warn(`[Daemon] Runtime auth status report failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /**
   * Reconciler step 15 (B13): a daemon-local restart stopped at its first
   * failure because the runtime is missing here, and the server paused the
   * agent ("runtime unavailable"). The server lifts that pause when a `ready`
   * lists the runtime again, but nothing sends one while the connection stays
   * up. A self-updating CLI is missing only for the moment it swaps its
   * binary, so re-detect once, RUNTIME_ABSENT_REDETECT_DELAY_MS later: the
   * same re-emit a web rescan does. Several stops in that window share one.
   */
  private scheduleRuntimeRedetectAfterAbsent(runtime: string): void {
    this.recordDaemonEvent("daemon.runtime.absent_redetect.scheduled", { runtime, delay_ms: this.runtimeAbsentRedetectDelayMs });
    if (this.runtimeRedetectTimer !== null) return;
    this.runtimeRedetectTimer = setTimeout(() => {
      this.runtimeRedetectTimer = null;
      if (!this.connection.connected) return;
      void this.emitReady(undefined, { publishCatalogForce: true }).then((readySent) => {
        if (readySent && !this.detectionRound) this.requestRuntimeModelCatalogPublish(true);
      });
    }, this.runtimeAbsentRedetectDelayMs);
    this.runtimeRedetectTimer.unref?.();
  }

  private scheduleRuntimeVersionRecheck(): void {
    // Cleared only by stop(), before it cancels the check: no re-arming after.
    if (!this.machineStatusReportsEnabled) return;
    if (this.runtimeVersionRecheckTimer !== null) clearTimeout(this.runtimeVersionRecheckTimer);
    this.runtimeVersionRecheckTimer = setTimeout(() => {
      this.runtimeVersionRecheckTimer = null;
      void this.recheckRuntimeVersions();
    }, this.runtimeVersionRecheckIntervalMs);
    this.runtimeVersionRecheckTimer.unref?.();
  }

  private cancelRuntimeVersionRecheck(): void {
    if (this.runtimeVersionRecheckTimer !== null) clearTimeout(this.runtimeVersionRecheckTimer);
    this.runtimeVersionRecheckTimer = null;
    this.cancelRuntimeVersionRecheckInFlight();
  }

  private cancelRuntimeVersionRecheckInFlight(): void {
    this.runtimeVersionRecheckHandle?.cancel();
    this.runtimeVersionRecheckHandle = null;
  }

  /**
   * RUNTIME_VERSION_RECHECK_INTERVAL_MS: detect in a child, compare with what
   * the last ready announced, and re-announce (`rescanRuntimes`) only when a
   * runtime's presence or CLI version differs. Nothing goes to the server
   * otherwise. Skipped while disconnected (the next connect detects anyway) or
   * while a detection round runs (its ready restarts the wait); an incomplete
   * check decides nothing, since it may simply have missed a runtime.
   *
   * Only where detection itself runs in the same child (async detection): an
   * older server's ready comes from the in-process `probe()`s, which can see
   * less than the child's `probeAsync` (OpenCode's npm shim on Windows), so the
   * two would differ for good and every check would rescan. For the same
   * reason a detection the check already rescanned for does not rescan again.
   */
  private async recheckRuntimeVersions(): Promise<void> {
    if (!this.connection.connected || this.runtimeVersionRecheckHandle) return;
    if (this.detectionRound || !this.asyncDetectionAllowed()) {
      this.scheduleRuntimeVersionRecheck();
      return;
    }
    const generation = this.lifecycleOriginConnectionGeneration;
    const run = this.options.runtimeDetectionRound ?? runRuntimeDetectionRound;
    const handle = run({
      knownRuntimeIds: activeDetectionRuntimes().map((runtime) => runtime.id),
      ...(this.options.runtimeDetectionDeadlineMs !== undefined ? { deadlineMs: this.options.runtimeDetectionDeadlineMs } : {}),
    });
    this.runtimeVersionRecheckHandle = handle;
    let result: RuntimeDetectionRoundResult | null = null;
    try {
      result = await handle.result;
    } catch {
      result = null;
    }
    if (this.runtimeVersionRecheckHandle !== handle) return; // cancelled (stop or disconnect)
    this.runtimeVersionRecheckHandle = null;
    if (!this.connection.connected || generation !== this.lifecycleOriginConnectionGeneration) return;
    if (!result || result.status !== "complete") {
      this.recordDaemonEvent("daemon.runtime.version_recheck", { outcome: "incomplete" });
      this.scheduleRuntimeVersionRecheck();
      return;
    }
    const changed = changedRuntimeVersions(
      { ids: this.lastReadyRuntimes, versions: this.lastReadyRuntimeVersions },
      result.detection,
    );
    const signature = runtimeDetectionSignature(result.detection);
    const repeated = changed.length > 0 && signature === this.runtimeVersionRecheckTriggerSignature;
    this.recordDaemonEvent("daemon.runtime.version_recheck", {
      outcome: changed.length === 0 ? "unchanged" : repeated ? "changed_already_rescanned" : "changed",
      ...(changed.length > 0 ? { changed_runtimes: changed.join(",") } : {}),
    });
    // Unchanged: the last rescan converged, so a later return to that same
    // detection is a real change again.
    if (changed.length === 0) this.runtimeVersionRecheckTriggerSignature = null;
    if (changed.length === 0 || repeated) {
      this.scheduleRuntimeVersionRecheck();
      return;
    }
    this.runtimeVersionRecheckTriggerSignature = signature;
    logger.info(`[Daemon] Runtime CLI changed while connected (${changed.join(", ")}); re-detecting runtimes and models`);
    // Its ready schedules the next check.
    this.rescanRuntimes();
  }

  private scheduleDiskStatusReport(delayMs: number): void {
    if (this.diskStatusTimer !== null) clearTimeout(this.diskStatusTimer);
    this.diskStatusTimer = setTimeout(() => {
      this.diskStatusTimer = null;
      void this.sendDiskStatus().finally(() => {
        if (this.machineStatusReportsEnabled) this.scheduleDiskStatusReport(DISK_STATUS_REPORT_INTERVAL_MS);
      });
    }, delayMs);
    this.diskStatusTimer.unref?.();
  }

  private scheduleMemoryStatusReport(delayMs: number): void {
    if (this.memoryStatusTimer !== null) clearTimeout(this.memoryStatusTimer);
    this.memoryStatusTimer = setTimeout(() => {
      this.memoryStatusTimer = null;
      void this.reportComputerInstallerRepairHintChange();
      void this.sendMemoryStatus().finally(() => {
        if (this.machineStatusReportsEnabled) this.scheduleMemoryStatusReport(MEMORY_STATUS_REPORT_INTERVAL_MS);
      });
    }, delayMs);
    this.memoryStatusTimer.unref?.();
  }

  /** Null when there is nothing to hint, when unknown (no Computer seam) and when the read failed. */
  private async readComputerInstallerRepairHint(): Promise<ComputerInstallerRepairHint | null> {
    try {
      return (await this.options.getComputerInstallerRepairHint?.()) ?? null;
    } catch {
      return null;
    }
  }

  /** Tell the server when the hint changed since this connection last said it. */
  private reportComputerInstallerRepairHintChange(): Promise<void> {
    if (!this.options.getComputerInstallerRepairHint) return Promise.resolve();
    this.installerRepairHintReport = this.installerRepairHintReport.then(async () => {
      const hint = await this.readComputerInstallerRepairHint();
      const encoded = JSON.stringify(hint);
      if (encoded === this.reportedInstallerRepairHint || !this.connection.connected) return;
      this.connection.send({ type: "machine:installer_repair_hint", hint });
      this.reportedInstallerRepairHint = encoded;
    });
    return this.installerRepairHintReport;
  }

  private async sendMemoryStatus(): Promise<void> {
    const memory = await readMachineMemoryStatus().catch(() => null);
    if (!memory || !this.connection.connected) return;
    this.connection.send({ type: "machine:memory_status", ...memory });
  }

  private async sendDiskStatus(): Promise<void> {
    const disk = await readVolumeCapacity(this.agentsDataDir);
    if (!disk || !this.connection.connected) return;
    if (!isValidMachineDiskStatus(disk)) return;
    this.connection.send({ type: "machine:disk_status", ...disk });
  }

  private invalidateLifecycleOriginReconcile(): number {
    this.lifecycleOriginConnectionGeneration += 1;
    if (this.lifecycleOriginRetryTimer !== null) {
      this.lifecycleOriginClock.clearTimeout(this.lifecycleOriginRetryTimer);
      this.lifecycleOriginRetryTimer = null;
    }
    return this.lifecycleOriginConnectionGeneration;
  }

  private async reconcileComputerLifecycleOrigin(
    connectionGeneration: number,
    attempt: number,
    expectedOperationId?: string,
  ): Promise<void> {
    if (!this.options.reconcileComputerLifecycleOrigin
      || !this.connection.connected
      || connectionGeneration !== this.lifecycleOriginConnectionGeneration) {
      return;
    }
    try {
      const result = await this.options.reconcileComputerLifecycleOrigin();
      if (!this.connection.connected
        || connectionGeneration !== this.lifecycleOriginConnectionGeneration) {
        return;
      }
      const normalized = typeof result === "boolean"
        ? result
          ? { status: "adopted" as const, operationId: expectedOperationId }
          : { status: "not_adopted" as const }
        : result;
      const observedOperationId = "operationId" in normalized
        ? normalized.operationId
        : undefined;
      if (expectedOperationId && observedOperationId !== expectedOperationId) {
        logger.warn("[Daemon] Computer lifecycle origin reconcile stopped after operation identity changed");
        return;
      }
      if (normalized.status === "adopted") {
        await this.emitReady(connectionGeneration);
        return;
      }
      if (normalized.status !== "retryable_ready_pending") return;
      if (attempt >= COMPUTER_LIFECYCLE_ORIGIN_RECONCILE_MAX_ATTEMPTS) {
        logger.warn(
          `[Daemon] Computer lifecycle origin reconcile stopped after ${attempt} ready-pending attempts`,
        );
        return;
      }
      const operationId = expectedOperationId ?? normalized.operationId;
      this.lifecycleOriginRetryTimer = this.lifecycleOriginClock.setTimeout(() => {
        this.lifecycleOriginRetryTimer = null;
        void this.reconcileComputerLifecycleOrigin(
          connectionGeneration,
          attempt + 1,
          operationId,
        );
      }, COMPUTER_LIFECYCLE_ORIGIN_RECONCILE_RETRY_MS);
    } catch (err) {
      logger.warn(
        `[Daemon] Computer lifecycle origin reconcile skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.recordConnectLifecycleError("lifecycle_origin_reconcile", "reconcile_threw", err);
    }
  }

  private handleConnect() {
    const lifecycleOriginConnectionGeneration = this.invalidateLifecycleOriginReconcile();
    // task #1268: capabilities and detection rounds are per connection.
    this.serverContextCapabilities = null;
    // Worker observability: per connection too (its machine:context says again).
    this.serverReadsWorkerEvents = false;
    this.workerServerCapabilities = null;
    this.workerHost?.events.setServerReads(false);
    this.abandonDetectionRound("reconnect");
    // Computer readiness tracks the live websocket handshake, not runtime
    // inventory. Publish that lifecycle edge before any synchronous probe can
    // delay the event loop (notably PowerShell Get-Command on fresh Windows
    // hosts). A failed hook must not suppress the daemon's fresh ready report.
    // Reconciler step 13 (Tenny f8ae3b79 condition 2): the upgrade intent of
    // the old connection is gone; a drain still holding lets go.
    this.upgradeDrain?.onConnected();
    this.beginReconnectInboxRevalidation();
    try {
      this.options.lifecycleHooks?.onConnect?.();
    } catch (err) {
      logger.warn(`[Daemon] Connection lifecycle hook failed: ${err instanceof Error ? err.message : String(err)}`);
      this.recordConnectLifecycleError("lifecycle_hook", "lifecycle_hook_threw", err);
    }

    // One-shot on first connect: bring existing per-agent opencli wrappers to
    // the current self-healing form. A long-running agent whose wrapper predates
    // a package-tree mutation (e.g. an npm→SEA computer switch) otherwise keeps a
    // stale hardcoded path until it respawns. The per-spawn writer handles new
    // launches; this covers agents that don't respawn across the switch.
    if (!this.opencliWrappersRegenerated) {
      this.opencliWrappersRegenerated = true;
      try {
        const { scanned, rewritten, skipped } = regenerateExistingOpencliWrappers(this.agentsDataDir);
        if (scanned > 0) {
          logger.info(`[Daemon] Refreshed ${rewritten}/${scanned} opencli wrapper(s) to current self-healing form`);
        }
        if (skipped > 0) {
          // A workspace wrapper (or its `.slock`) that is not a plain file is left alone: never written through.
          this.recordDaemonEvent("daemon.opencli_wrapper_refresh.skipped", { skipped_count: skipped, scanned_count: scanned });
        }
      } catch (err) {
        logger.warn(`[Daemon] opencli wrapper refresh skipped: ${err instanceof Error ? err.message : String(err)}`);
        this.recordConnectLifecycleError("opencli_wrapper_refresh", "wrapper_refresh_threw", err);
      }
    }
    // #proj-raft-computer task #38: once per daemon process, remove the
    // credential-bearing chat-bridge entries older daemons left in agent
    // workspaces. Idempotent; launches clean their own workspace too, this
    // covers agents that do not start again.
    if (!this.legacyBridgeArtifactsMigrated) {
      this.legacyBridgeArtifactsMigrated = true;
      try {
        const summary = migrateAllLegacyBridgeArtifacts(this.agentsDataDir, { machineKey: this.options.apiKey || null });
        if (summary.removedEntries + summary.unlinked + summary.skipped > 0) {
          this.recordDaemonEvent("daemon.legacy_bridge_artifacts.migrated", {
            scanned_count: summary.scanned,
            removed_count: summary.removedEntries,
            unlinked_count: summary.unlinked,
            skipped_count: summary.skipped,
          });
        }
        if (summary.currentKeyExposed > 0) {
          // The file held this machine's CURRENT key, readable by the agent before
          // the cleanup: deleting it cannot undo that. Counts only, never the key.
          this.recordDaemonEvent("daemon.legacy_bridge_artifacts.current_key_exposed", { artifact_count: summary.currentKeyExposed }, "error");
          // A legacy key: kept so every `ready` tells the server (the owner is asked
          // to move this machine to a Computer credential). A Computer key: trace only.
          if (isLegacyMachineKey(this.options.apiKey)) {
            try {
              recordLegacyCredentialExposure(this.slockHome, this.options.apiKey, Date.now());
            } catch (err) {
              logger.warn(`[Daemon] credential exposure not recorded: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
      } catch (err) {
        logger.warn(`[Daemon] legacy bridge artifact cleanup skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Once per daemon process: older daemons wrote the Computer's own key to
    // `agent-token` files the agents' runtimes can read, and nothing prunes
    // old launch directories. Counts only, never paths or contents.
    if (!this.staleAgentTokensRemoved) {
      this.staleAgentTokensRemoved = true;
      try {
        const { removed, skipped } = removeStaleAgentTokenFiles(this.slockHome, this.agentsDataDir);
        if (removed + skipped > 0) {
          logger.info(`[Daemon] Removed ${removed} stale agent-token file(s) left by older daemons; ${skipped} not a plain file, left alone`);
          this.recordDaemonEvent("daemon.stale_agent_tokens.removed", { removed_count: removed, skipped_count: skipped });
        }
      } catch (err) {
        logger.warn(`[Daemon] stale agent-token cleanup skipped: ${err instanceof Error ? err.message : String(err)}`);
        this.recordConnectLifecycleError("stale_agent_token_cleanup", "cleanup_threw", err);
      }
    }
    const initialReady = this.emitReady(lifecycleOriginConnectionGeneration);
    void initialReady.then((readySent) => {
      if (readySent) this.requestRuntimeModelCatalogPublish(false);
      // task #1357 item 1: after the ready that declares the capability, each
      // live Pi session's last limits report again (one sent while
      // disconnected was lost). The same session result, never a new session.
      if (readySent) {
        // A legacy host that never bound core's service (a test double) has none to re-send.
        for (const frame of this.agentReportsService.getModelLimitsReports()) this.connection.send(frame);
      }
      if (readySent) {
        this.flushComputerDeviceSessionRetire();
        this.flushComputerMachineLockConflicts();
        void this.flushComputerUpgradeSteps(this.lastReadyCarriedUpgradeReceipt);
        if (!this.lastReadyCarriedUpgradeReceipt) this.startComputerUpgradeOutcomeWatch();
      }
    });
    if (this.options.reconcileComputerLifecycleOrigin) {
      void initialReady
        .then((readySent) => readySent
          ? this.reconcileComputerLifecycleOrigin(lifecycleOriginConnectionGeneration, 1)
          : undefined)
        .catch((err) => {
          logger.warn(
            `[Daemon] Computer lifecycle origin reconcile skipped: ${err instanceof Error ? err.message : String(err)}`,
          );
          this.recordConnectLifecycleError("lifecycle_origin_reconcile", "reconcile_threw", err);
        });
    }
    // task #1103: wake requests parked while offline go out once per connect edge.
    this.serverStartLedgerService.resendPendingServerWakes();
    const runningAgentIds = this.agentHosts.getRunningAgentIds();
    const idleAgentSessions = this.agentReportsService.getIdleAgentSessionIds();
    const runtimeProfileReports = this.agentReportsService.getAgentRuntimeProfileReports();

    if (this.options.onComputerRestartReconcile) {
      void Promise.resolve()
        .then(() =>
          this.options.onComputerRestartReconcile!((done) => {
            this.connection.send({ type: "computer:restart:done", ...done });
            this.recordDaemonEvent("daemon.computer_restart.reconciled", {
              request_id: done.requestId,
              ok: done.ok,
            });
          }),
        )
        .catch((err) => {
          logger.error(
            `[Daemon] computer restart reconcile failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          this.recordConnectLifecycleError("computer_restart_reconcile", "reconcile_threw", err);
        });
    }

    for (const agentId of runningAgentIds) {
      const sessionId = this.agentHosts.getAgentSessionId(agentId);
      const launchId = this.agentHosts.getAgentLaunchId(agentId);
      if (sessionId) {
        // TODO(lifecycle-v2/daemon-protocol): reconnect session replay should
        // be a canonical session_resynced/runtime_ready event with reconnect
        // window identity, not only legacy `agent:session`.
        this.connection.send({ type: "agent:session", agentId, sessionId, launchId: launchId || undefined });
      }
    }

    // Idle agents (Codex and others that exit normally between turns) also need
    // session resync so the server can preserve resume state across reconnects.
    for (const { agentId, sessionId, launchId } of idleAgentSessions) {
      // TODO(lifecycle-v2/daemon-protocol): idle session replay needs the same
      // canonical session_resynced/runtime_ready producer as running agents;
      // keep this legacy frame until the server no longer relies on adapter
      // inference for reconnect readiness.
      this.connection.send({ type: "agent:session", agentId, sessionId, launchId: launchId || undefined });
    }

    for (const report of runtimeProfileReports) {
      const span = this.tracer.startSpan("daemon.runtime_profile.report.sent", {
        surface: "daemon",
        kind: "producer",
        attrs: {
          agentId: report.agentId,
          launchId: report.launchId || undefined,
          runtime: report.facts.runtime,
          report_source: "connect",
          model_present: Boolean(report.facts.model),
          session_ref_present: Boolean(report.facts.sessionRef),
          workspace_ref_present: Boolean(report.facts.workspaceRef || report.facts.workspacePathRef),
        },
      });
      this.connection.send({
        type: "agent:runtime_profile",
        agentId: report.agentId,
        facts: report.facts,
        launchId: report.launchId || undefined,
        traceparent: formatTraceparent(span.context),
        source: "connect",
      });
      span.end("ok");
    }

    // Refill from the server's authoritative view. snapshot() applies
    // per-agent, so each request only replaces that agent's entries — no
    // global clear (which would race: the last snapshot to arrive would wipe
    // timers installed by earlier ones).
    const agentsForSnapshot = new Set<string>(runningAgentIds);
    for (const { agentId } of idleAgentSessions) {
      agentsForSnapshot.add(agentId);
    }
    this.localScheduleRuntime.onConnect();
    for (const agentId of agentsForSnapshot) {
      this.localScheduleRuntime.requestSnapshot(agentId);
    }

  }

  private handleDisconnect() {
    this.holdInboxesOnDisconnect();
    this.serverAcksRuntimeOutcomes = false;
    this.agentManager.setServerSendIntentCapable?.(false);
    this.agentManager.setServerInboxRowsCapable?.(false);
    this.agentHosts.setServerTurnEndedCapable?.(false);
    this.agentHosts.setServerStickyFailureReasonsCapable?.(false);
    this.agentHosts.setServerAgentScreenCapable?.(false);
    this.serverReadsDeliveryHolds = false;
    this.agentHosts.setServerDeliveryHoldCapable?.(false);
    this.localScheduleRuntime.setServerIdleTaskReminderCapable(false);
    // A request cannot be answered across a dropped connection; the next
    // context asks again.
    this.serverFeaturesCapable = false;
    this.serverFeaturesRefresh.reset();
    // #431: what waits for an attestation goes over HTTP now.
    this.scopeAttestationSocket.connectionClosed();
    this.agentManager.setServerFeaturesCapable?.(false);
    // The next connection's server sends its own check switches first.
    this.computerChecks.reset();
    // task #17: a login's link, code and result cannot cross a dropped
    // connection, so stop it rather than leave it holding the runtime.
    this.serverRuntimeAuthRuntimes = null;
    // Each connection sends its own inventory ready; a context arriving first must not probe the old one.
    this.runtimeAuthInventory = null;
    this.runtimeAuth.cancelAll();
    // The shared homes keep their last state; checks resume with the next context and ready.
    this.serverReadsRuntimeCredentialsChanged = false;
    this.serverReadsRuntimeUpgradable = false;
    this.serverReadsRuntimeUpgradeBroken = false;
    this.serverReadsRuntimeUpgradeFailedReason = false;
    this.serverReadsRuntimeInstallable = false;
    this.serverReadsRuntimeUpdates = false;
    this.serverReadsRuntimeLastAccount = false;
    // Worker observability: nothing goes until the next context says the server reads it.
    this.serverReadsWorkerEvents = false;
    this.workerServerCapabilities = null;
    this.workerHost?.events.setServerReads(false);
    this.credentialDiskWatch?.setSharedHomesActive(false);
    this.serverContextCapabilities = null;
    this.abandonDetectionRound("disconnect");
    this.cancelRuntimeVersionRecheck();
    this.agentHosts.stopAllCodexRealtime?.("computer_disconnected");
    this.runtimeOutcomeOutbox.onDisconnected();
    this.invalidateLifecycleOriginReconcile();
    logger.warn("[Daemon] Lost connection — agents continue running locally");
    this.recordDaemonEvent("daemon.connection.local_disconnect_observed", {
      running_agents_count: this.agentHosts.getRunningAgentIds().length,
      idle_agents_count: this.agentReportsService.getIdleAgentSessionIds().length,
    }, "cancelled");
    this.options.lifecycleHooks?.onDisconnect?.();
  }

  private handleHandshakeRejected(event: { statusCode: number; reason: string | null; code?: string | null }) {
    this.options.lifecycleHooks?.onHandshakeRejected?.(event);
  }

  /**
   * #proj-runtime:#144 PR 2: Fail-closed disconnect hold. While disconnected
   * from the server, no host or Worker may release held/pending updates into a
   * model (even if a turn ends while offline).
   */
  private holdInboxesOnDisconnect(): void {
    this.inboxReconnectEpoch += 1;
    this.inboxReconnectAbortController?.abort();
    this.inboxReconnectAbortController = null;
    this.agentHosts.setServerDisconnected?.(true);
    this.workerHost?.setServerDisconnected(true);
    for (const agentId of [...this.reconnectRevalidatingAgents]) {
      this.reconnectRevalidatingAgents.delete(agentId);
      this.agentHosts.setReconnectRevalidating?.(agentId, false);
      this.workerHost?.setReconnectRevalidating(agentId, false);
    }
  }

  /**
   * #proj-runtime:#144 PR 2: On reconnect, hold any agent that still has
   * unreleased inbox updates until the server revalidates those message IDs
   * under the agent's own credential. Only after revalidation completes (or
   * fails closed by dropping them) are the remaining updates released.
   */
  private beginReconnectInboxRevalidation(): void {
    const epoch = ++this.inboxReconnectEpoch;
    this.inboxReconnectAbortController?.abort();
    const controller = new AbortController();
    this.inboxReconnectAbortController = controller;

    const agentIds = new Set<string>();
    for (const [agentId, pending] of this.coreStartPendingDeliveries) {
      if (pending.length > 0) agentIds.add(agentId);
    }
    for (const [agentId, pending] of this.coreInFlightStartReplayDeliveries) {
      if (pending.length > 0) agentIds.add(agentId);
    }
    for (const agentId of this.coreInFlightWakeBehindHandBack.keys()) {
      agentIds.add(agentId);
    }
    for (const id of this.agentHosts.getAgentsWithHeldInboxMessages?.() ?? []) agentIds.add(id);
    for (const id of this.workerHost?.getAgentsWithHeldInboxMessages() ?? []) agentIds.add(id);

    // Clear any stale per-agent flags before establishing this epoch's set.
    for (const staleId of [...this.reconnectRevalidatingAgents]) {
      if (!agentIds.has(staleId)) {
        this.reconnectRevalidatingAgents.delete(staleId);
        this.agentHosts.setReconnectRevalidating?.(staleId, false);
        this.workerHost?.setReconnectRevalidating(staleId, false);
      }
    }
    for (const agentId of agentIds) {
      this.reconnectRevalidatingAgents.add(agentId);
      this.agentHosts.setReconnectRevalidating?.(agentId, true);
      this.workerHost?.setReconnectRevalidating(agentId, true);
    }

    // Lift the global disconnect gate only AFTER per-agent revalidation holds
    // are in place so no held updates escape before their check finishes.
    this.agentHosts.setServerDisconnected?.(false);
    this.workerHost?.setServerDisconnected(false);

    for (const agentId of agentIds) {
      void this.revalidateHeldInboxAfterReconnect(agentId, epoch, controller.signal);
    }
  }

  private async requestHeldInboxRevalidation(
    agentId: string,
    items: readonly AgentInboxRevalidateItem[],
    signal: AbortSignal,
  ): Promise<AgentInboxRevalidateResponse | null> {
    if (this.options.revalidateHeldInboxMessages) {
      return this.options.revalidateHeldInboxMessages(agentId, items, signal);
    }
    const response = await fetchAgentApiAsAgent(agentId, "/internal/agent-api/inbox/revalidate", {
      method: "POST",
      body: { items },
      signal,
    });
    if (!response || !response.ok) return null;
    const body = await response.json() as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    if (!Array.isArray(body.dropMessageIds) || !body.dropMessageIds.every((id) => typeof id === "string" && id.length > 0)) {
      return null;
    }
    if (!Array.isArray(body.messageUpdates)) return null;
    const messageUpdates: AgentInboxMessageUpdate[] = [];
    for (const entry of body.messageUpdates) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
      const rec = entry as Record<string, unknown>;
      if (typeof rec.messageId !== "string" || rec.messageId.length === 0 || typeof rec.content !== "string") return null;
      if (rec.editedAt !== undefined && (typeof rec.editedAt !== "string" || rec.editedAt.length === 0)) return null;
      messageUpdates.push({
        messageId: rec.messageId,
        content: rec.content,
        ...(typeof rec.editedAt === "string" ? { editedAt: rec.editedAt } : {}),
      });
    }
    let deletedAtByMessageId: Record<string, string> | undefined;
    if (body.deletedAtByMessageId !== undefined) {
      if (!body.deletedAtByMessageId || typeof body.deletedAtByMessageId !== "object" || Array.isArray(body.deletedAtByMessageId)) {
        return null;
      }
      deletedAtByMessageId = {};
      for (const [id, iso] of Object.entries(body.deletedAtByMessageId as Record<string, unknown>)) {
        if (!id || typeof iso !== "string" || iso.length === 0) return null;
        deletedAtByMessageId[id] = iso;
      }
    }
    return {
      dropMessageIds: body.dropMessageIds as string[],
      messageUpdates,
      ...(deletedAtByMessageId ? { deletedAtByMessageId } : {}),
    };
  }

  private mutateCoreStartPendingDeliveries(
    agentId: string,
    request: Parameters<NonNullable<AgentLifecycleHost["purgeInboxMessages"]>>[1],
  ): { removedCount: number; updatedCount: number } {
    const filter = normalizeAgentInboxPurgeFilter(request);
    if (filter.isEmpty) return { removedCount: 0, updatedCount: 0 };
    let removedCount = 0;
    let updatedCount = 0;

    const mutateMap = (map: Map<string, AgentDeliverMessage[]>) => {
      const pending = map.get(agentId);
      if (!pending || pending.length === 0) return;
      const retained: AgentDeliverMessage[] = [];
      let mapRemoved = 0;
      let mapUpdated = 0;
      for (const delivery of pending) {
        const outcome = applyInboxMessageMutation(delivery.message, filter);
        if (outcome.kind === "drop") {
          mapRemoved += 1;
          if (delivery.mentionDelivery) {
            this.sendMentionDeliveryTerminalError(delivery, "DELIVERY_REJECTED", delivery.traceparent);
          }
          continue;
        }
        if (outcome.kind === "update") {
          retained.push({ ...delivery, message: outcome.message });
          mapUpdated += 1;
          continue;
        }
        retained.push(delivery);
      }
      removedCount += mapRemoved;
      updatedCount += mapUpdated;
      if (retained.length === 0) map.delete(agentId);
      else if (mapRemoved > 0 || mapUpdated > 0) map.set(agentId, retained);
    };

    mutateMap(this.coreStartPendingDeliveries);
    mutateMap(this.coreInFlightStartReplayDeliveries);

    const wakeBehind = this.coreInFlightWakeBehindHandBack.get(agentId);
    if (wakeBehind) {
      const outcome = applyInboxMessageMutation(wakeBehind, filter);
      if (outcome.kind === "drop") {
        this.coreInFlightWakeBehindHandBack.delete(agentId);
        removedCount += 1;
      } else if (outcome.kind === "update") {
        this.coreInFlightWakeBehindHandBack.set(agentId, outcome.message);
        updatedCount += 1;
      }
    }
    return { removedCount, updatedCount };
  }

  private async revalidateHeldInboxAfterReconnect(
    agentId: string,
    epoch: number,
    connectionSignal: AbortSignal,
  ): Promise<void> {
    const wakeBehind = this.coreInFlightWakeBehindHandBack.get(agentId);
    const held = [
      ...(this.coreStartPendingDeliveries.get(agentId)?.map((delivery) => delivery.message) ?? []),
      ...(this.coreInFlightStartReplayDeliveries.get(agentId)?.map((delivery) => delivery.message) ?? []),
      ...(wakeBehind ? [wakeBehind] : []),
      ...(this.agentHosts.listHeldInboxMessages?.(agentId) ?? []),
      ...(this.workerHost?.listHeldInboxMessages(agentId) ?? []),
    ];
    const refs = collectHeldInboxMessageRefs(held);
    const hasUnverifiableIdlessMessage = held.some((message) => {
      if (isNonConversationSystemNotice(message)) return false;
      const effectiveId = message.third_party_event
        ? ((typeof message.third_party_event.id === "string" && message.third_party_event.id.length > 0)
          ? message.third_party_event.id
          : message.message_id)
        : message.message_id;
      return typeof effectiveId !== "string" || effectiveId.length === 0;
    });

    const releaseHold = () => {
      if (this.inboxReconnectEpoch !== epoch) return;
      this.reconnectRevalidatingAgents.delete(agentId);
      this.agentHosts.setReconnectRevalidating?.(agentId, false);
      this.workerHost?.setReconnectRevalidating(agentId, false);
    };

    const applyPurge = (request: Parameters<NonNullable<AgentLifecycleHost["purgeInboxMessages"]>>[1]) => {
      const startRes = this.mutateCoreStartPendingDeliveries(agentId, request);
      const hostRes = this.agentHosts.purgeInboxMessages
        ? this.agentHosts.purgeInboxMessages(agentId, request)
        : { removedCount: 0, updatedCount: 0 };
      const workerRes = this.workerHost?.purgeInboxMessages(agentId, request) ?? { removedCount: 0, updatedCount: 0 };
      return {
        removedCount: startRes.removedCount + hostRes.removedCount + workerRes.removedCount,
        updatedCount: startRes.updatedCount + hostRes.updatedCount + workerRes.updatedCount,
      };
    };

    const failClosed = (failureReason: string) => {
      if (this.inboxReconnectEpoch !== epoch) return;
      const purgeRes = applyPurge({
        channelIds: [],
        messageIds: refs.map((ref) => ref.messageId),
        ...(hasUnverifiableIdlessMessage ? { dropWithoutMessageId: true } : {}),
        contextDropPlaceholder: UNAVAILABLE_HELD_MESSAGE_PLACEHOLDER,
        reason: "reconnect_revalidation_failed",
      });
      logger.warn(
        `[Agent ${agentId}] Reconnect inbox revalidation failed (${failureReason}); dropped ${purgeRes.removedCount} held message(s) fail-closed`,
      );
      this.recordDaemonEvent("daemon.agent.inbox.reconnect_revalidated", {
        agentId,
        outcome: "failed_closed",
        reason: failureReason,
        checked_count: refs.length,
        removed_count: purgeRes.removedCount,
        updated_count: purgeRes.updatedCount,
      }, "error");
    };

    try {
      if (held.length === 0) return;
      if (refs.length === 0) {
        if (hasUnverifiableIdlessMessage) failClosed("missing_message_ids");
        return;
      }

      const dropMessageIds = new Set<string>();
      const messageUpdates = new Map<string, AgentInboxMessageUpdate>();
      const deletedAtByMessageId: Record<string, string> = {};
      const timeoutMs = Math.max(100, this.options.reconnectRevalidateTimeoutMs ?? 10_000);

      for (let start = 0; start < refs.length; start += AGENT_INBOX_REVALIDATE_MAX_ITEMS) {
        if (this.inboxReconnectEpoch !== epoch) return;
        const batch = refs.slice(start, start + AGENT_INBOX_REVALIDATE_MAX_ITEMS);
        const batchSignal = AbortSignal.any([connectionSignal, AbortSignal.timeout(timeoutMs)]);
        let answer: AgentInboxRevalidateResponse | null;
        try {
          answer = await this.requestHeldInboxRevalidation(agentId, batch, batchSignal);
        } catch (err) {
          if (this.inboxReconnectEpoch !== epoch) return;
          const reason = err instanceof Error ? err.name || err.message : String(err);
          failClosed(`request_error:${reason}`);
          return;
        }
        if (this.inboxReconnectEpoch !== epoch) return;
        if (!answer) {
          failClosed("unavailable_or_rejected");
          return;
        }
        for (const id of answer.dropMessageIds) {
          if (typeof id === "string" && id.length > 0) dropMessageIds.add(id);
        }
        for (const update of answer.messageUpdates) {
          if (
            update
            && typeof update.messageId === "string"
            && update.messageId.length > 0
            && typeof update.content === "string"
          ) {
            messageUpdates.set(update.messageId, update);
          }
        }
        if (answer.deletedAtByMessageId) {
          for (const [id, iso] of Object.entries(answer.deletedAtByMessageId)) {
            if (typeof id === "string" && id.length > 0 && typeof iso === "string" && iso.length > 0) {
              deletedAtByMessageId[id] = iso;
            }
          }
        }
      }

      if (this.inboxReconnectEpoch !== epoch) return;
      let removedCount = 0;
      let updatedCount = 0;
      if (dropMessageIds.size > 0 || messageUpdates.size > 0 || hasUnverifiableIdlessMessage) {
        const res = applyPurge({
          channelIds: [],
          messageIds: [...dropMessageIds],
          messageUpdates: [...messageUpdates.values()],
          ...(Object.keys(deletedAtByMessageId).length > 0 ? { deletedAtByMessageId } : {}),
          ...(hasUnverifiableIdlessMessage ? { dropWithoutMessageId: true } : {}),
          contextDropPlaceholder: UNAVAILABLE_HELD_MESSAGE_PLACEHOLDER,
          reason: "reconnect_revalidated",
        });
        removedCount = res.removedCount;
        updatedCount = res.updatedCount;
      }
      this.recordDaemonEvent("daemon.agent.inbox.reconnect_revalidated", {
        agentId,
        outcome: "ok",
        checked_count: refs.length,
        removed_count: removedCount,
        updated_count: updatedCount,
      });
    } finally {
      releaseHold();
    }
  }
}

/**
 * task #1357 item 1: `config` stamped with the server's revision of it
 * (`AgentConfig.configRevision`); unchanged when the server named none.
 */
export function withConfigRevision(config: AgentConfig, revision: number | undefined): AgentConfig {
  if (typeof revision !== "number" || !Number.isFinite(revision)) return config;
  return { ...config, configRevision: revision };
}

