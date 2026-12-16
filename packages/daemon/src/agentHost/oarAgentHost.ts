// Agent host backed by OAR sessions (RFC 060).
//
// The legacy host is AgentProcessManager plus the runtime drivers. This host
// runs the same agents on an OAR `Session`: OAR owns the process, the record
// stream, turn boundaries and typed control results; this host owns Raft's
// part around them (launch preparation, the first input, delivery policy,
// status, activity and the RFC 071 runtime-outcome frames). It never sees a
// `ParsedEvent`.
//
// It reuses the legacy host's own pieces wherever they are not tied to a
// driver: the start ladder (`planStartupInput`), wake session recycling, the
// startup MEMORY.md block, the standing-prompt refresh, the launch's spawn
// config and CLI transport, the RFC 071 gate. What it cannot run it hands
// back before anything ran (`supports()` before the start, `fallback` during
// it), and the legacy host runs that start. A runtime with no legacy driver
// (`RuntimeDriver.oarOnly`: Qwen Code, Qoder, DeepSeek Harness) is never handed back: the router
// fails what this host cannot run (agentHostRouter.ts).
//
// Scope today: antigravity, codex, cursor, grok, opencode, qwen, qoder, dsh, bottega, muse, devin, minimax-code (`OAR_LAUNCHES`). See README.md in this directory.

import { BottegaScreenRelay } from "./oarBottegaScreen";
import { agentScreenByteLength, type AgentScreenWire } from "@botiverse/raft-shared";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AccountUsageSnapshot, AuthStatus, Event, FailedTurn, FailureClass, OpenStep, RawEvent, RejectionCode, Session, SessionCapabilityDeclaration, TurnOutcome, Unsubscribe } from "@botiverse/oar";
import type { CodexRealtimeSession } from "@botiverse/oar/runtimes/codex";
import { OarCodexRealtimeManager, type CodexRealtimeStartResponse } from "./oarCodexRealtime";
import { activityTurnTokensFrom } from "../runtimeTurnTokens";
import { resolveRaftHome } from "../raftHome";
import { refusedRunnerCredentialHold, refusedRunnerCredentialHoldText } from "../runnerCredentialRenewal";
import type { CodexAccessSide } from "../procRuntimeAccess";
import { SessionSummaryRecorder, SessionSummaryStore, sessionSummaryDir } from "./oarSessionSummary";
import {
  ANTIGRAVITY_SYNTHETIC_WARNING_EVENT,
  ANTIGRAVITY_SYNTHETIC_WARNING_MAX_TEXT_CHARS,
  detectAntigravitySyntheticWarning,
} from "./antigravitySyntheticWarning";
import {
  CLAUDE_ZERO_USAGE_EMPTY_TURN_EVENT,
  claudeZeroUsageEmptyTurnTraceAttrs,
  detectOarClaudeZeroUsageEmptyTurn,
} from "../claudeZeroUsageEmptyTurn";
import {
  AGENT_INBOX_DROPPED_APP_EVENTS_MAX_IDS,
  AGENT_TURN_ENDED_MAX_SHOWN_TARGETS,
  applyInboxMessageMutation,
  normalizeAgentInboxPurgeFilter,
  type AgentActivityDetailKind,
  type AgentActivityKind,
  type AgentCodexRealtimeStartRequest,
  type AgentCodexRealtimeStopRequest,
  type AgentConfig,
  type AgentInboxAppItem,
  type AgentMessage,
  type AgentRuntimeOutcome,
  type AgentServerFeatures,
  type AgentSideAskOutcome,
  type AgentSideAskRequest,
  type AgentStartNotSpawnedReason,
  type AgentSubagentInterruptOutcome,
  type AgentTurnEndedOutcome,
  type MachineToServerMessage,
  type RuntimeAccountUsageProvider,
  type RuntimeErrorActivityDiagnostic,
  type RuntimeErrorClass,
  type SpawnFailureReason,
  type CredentialHoldActivityDiagnostic,
  type RaftCredentialHoldActivityDiagnostic,
  type DeliveryHoldActivityDiagnostic,
  type DeliveryHoldReason,
  type AgentDeliveryHoldReleaseCause,
  type AgentRetryTurnFrame,
  type FailedTurnTarget,
  type TrajectoryEntry,
  type TraceContext,
  type Tracer,
  hydrateRuntimeConfig,
  runtimeConfigCodexAccess,
  isRuntimeProgressDetailKind,
  pickAgentServerFeatures,
  withAgentServerFeatures,
  runtimeConfigToLaunchFields,
  PARENT_WORKERS_PROMPT_SECTION,
  formatWorkerRuntimesNotice,
  type WorkerRuntimesFeature,
  sameDeliveryHold,
  isStatedDeliveryHold,
  isProviderLimitWindow,
  AGENT_DELIVERY_PENDING_RENEW_MS,
  RETRYABLE_FAILED_TURN_CLASSES,
  formatIdleWithWorkers,
  IDLE_WITH_WORKERS_PREFIX,
  isLowerReasoningEffort,
  parseActivityReasoningEffort,
  parseActivityServiceTier,
  errorClassOf,
  formatTraceparent,
} from "@botiverse/raft-shared";
import { getActiveTraceContext } from "@botiverse/raft-trace-client";
import { DEFAULT_DELIVERY_CUSTODY_TIMINGS, DeliveryTrialBreaker, type DeliveryCustodyTimings, type DeliveryTrialBound } from "./oarDeliveryCustody";
import {
  buildFailedTurnRetryPrompt,
  classifyFailedTurnFailure,
  extractFailedTurnTargets,
  failureClassForCredentialInvalidReason,
  mergeFailedTurnTargets,
  type FailedTurnProviderLimitKind,
} from "../failedTurnNoticeHelper";
import type { AgentFailedTurnRetryOutcome, AgentInboxPurgeRequest } from "./agentLifecycleHost";
import { LegacyActivitySink, type ActivityProducerContext, type ActivitySink } from "../activity/activitySink";
import type { AgentAppInboxNoticeOptions, AgentAppInboxStore } from "../agentAppInbox";
import { AGENT_DRAIN_MAX_DEADLINE_MS, AgentDrains, type AgentDrainNotQuiet, type AgentDrainNotRunnable, type AgentDrainOptions, type AgentDrainProgress, type AgentDrainSummary } from "../agentDrain";
import {
  claudeSideQuestionArgs,
  SIDE_ASK_FORK_MAX_CONTEXT_TOKENS,
  SideQuestionRunner,
  sideAskStatusText,
  sideAskTimeoutMs,
  sideQuestionEnv,
  sideQuestionPrompt,
} from "../agentSideAsk";
import {
  planClaudeVoiceSession,
  readVoiceSessionStore,
  settleClaudeVoiceSession,
  voiceAskerKey,
  type VoiceSessionPlan,
  voiceSessionStateFile,
  voiceSessionTraceAttrs,
} from "../agentVoiceSession";
import { agentStateFile, writeAgentStateText } from "../agentStateFiles";
import {
  agentNotIdleReason,
  agentNotRunnableReason,
  agentStopWaitReason,
  type AgentIdleFacts,
  type AgentIdleOptions,
  type AgentNotIdleReason,
  type AgentRunnableFacts,
  type AgentStopWait,
} from "../agentIdle";
import { AgentIdleHoldTracker } from "../agentIdleHold";
import { appInboxItemNoticed, appInboxNoticeText, inboxItemsLaunchAtMs } from "../agentAppInboxNotice";
import { reportThirdPartyEventsDelivered, type AgentProxyTaskWriteFreshness } from "../agentCredentialProxy";
import { focusedBodyTraceAttrs, modelSeenReportItems, modelSeenReportable } from "../focusBodies";
import { breaksNoticeHold, isNoticeHoldEnabled, noticeHoldAppliesTo, OutstandingNoticeHold, type NoticeHoldReleaseReason } from "../outstandingNoticeHold";
import { initializeLaunchWorkspace, withLocalRuntimeContext } from "../agentLaunchWorkspace";
import {
  RUNTIME_PROFILE_DAEMON_NOTICE_MESSAGE_PREFIX,
  selectFocusedBodies,
  type FocusedBodySelection,
  formatConcreteMessagesRuntimeInput,
  formatInboxUpdateRuntimeInput,
  reportInboxPreviews,
  formatRuntimeProfileControlPrompt,
  inboxUpdateRenderOptions,
  formatServerContextPrefix,
  formatOpenToolCapNotice,
  formatSubagentsFinishedRuntimeInput,
  formatSystemNoticeRuntimeInput,
  isServerContextMessage,
  projectThreadJoinContextsForRuntimeInput,
  threadJoinContextReceipts,
  renderedUnreadSummaryTargets,
  runtimeProfileNotificationFromMessage,
  axSurface,
  axSurfaceLiteral,
  composeAxSurfaces,
  type AxSurfaceText,
} from "../agentRuntimeInput";
import type { AgentStartAcceptance } from "../agentStartDispatchProjection";
import {
  claudeSideQuestionProviderEnv,
  getDriver,
  isClaudeCustomProviderConfig,
  resolveRuntimeSessionRef,
  startClaudeSideQuestion,
} from "../drivers/index";
import type { ParsedEvent, RuntimeCompactionReporting, RuntimeDriver, SpawnContext } from "../drivers/types";
import { CodexSessionTraces } from "./oarCodexTraces";
import { OarTaskRows, type OarTaskRow } from "./oarTaskActivity";
import { codexCommunicationGapAttrs, type TurnSpanEventLimits } from "../runtimeCommunicationTrace";
import { hashRuntimeProfileKey, messagesTraceAttrs } from "../runtimeTurnTrace";
import { appInboxTurnTriggerAttrs, messageTurnTriggerAttrs } from "../turnTriggerTrace";
import { runtimeTelemetryVersionAttrs, sanitizeRuntimeTelemetryPayloadAttrs } from "../runtimeTelemetrySanitization";
import { spawnCliTransportDir } from "../drivers/cliTransport";
import { singleExecutableHost } from "../oarLoader";
import { AGENT_STOP_KILL_CONFIRM_MS, AGENT_STOP_KILL_GRACE_MS, agentStopTraceAttrs, type AgentStopReason } from "../drivers/processStop";
import { bindContextGenerationToSession, configPassiveAx, planSpawnContextGeneration, readContextGeneration, rememberSessionContext, writeContextGeneration } from "../contextGeneration";
import { passiveRenderTraceAttrs, takePassiveRenderCounts } from "../passiveRenderCounts";
import { senderLedgerPath } from "../senderLedger";
import { keepLaunchDormantForJobs } from "../agentDormantLaunch";
import { cleanupLaunchProxies, cleanupLaunchProxiesForLaunch } from "../launchProxyCleanup";
import { logger } from "../logger";
import { credentialTrialsFor, credentialTrialVerdictOfSnapshotKind, type CredentialTrialOptions, type CredentialTrialProbe, type CredentialTrials } from "../credentialTrials";
import { cursorSdkAvailable, loadOarObserve, loadOarRuntime, loadOarSessionRuntime, oarInstalledSessionCapabilities, piRpcAvailable, type OarObserve } from "../oarLoader";
import {
  ProviderLimitLedger,
  agentCredentialFingerprint,
  credentialInvalidAppliesToModel,
  credentialInvalidNoticeKey,
  isAccountUsageQuotaLookupEligible,
  ownProviderLimitCredentialKey,
  providerLimitAppliesToPool,
  providerLimitModelOutputReleasesRecord,
  providerLimitCredentialKey,
  providerLimitCredentialKeyKind,
  workerProviderLimitCredentialKey,
  providerLimitPoolForAgent,
  providerLimitRecordPool,
  providerLimitDeliveryHold,
  ledgerReleaseCause,
  type CredentialInvalidReason,
  type CredentialInvalidRecord,
  type CredentialInvalidVisibility,
  type ProviderLimitBackoffRecord,
  type ProviderLimitChange,
  type ProviderLimitCredentialKey,
  type SharedCredentialsChangedEvent,
} from "../providerLimitLedger";
import {
  QUOTA_HOLD_RECHECK_INTERVAL_MS,
  QUOTA_HOLD_RECHECK_ON_DELIVERY_COOLDOWN_MS,
  accountUsageQuotaStatus,
  fullWindowsResetAt,
} from "../runtimeAccountUsage/oarAdapter";
import { claudeQuotaHitModelWindow, claudeQuotaScopeForHold, claudeUnknownModelPool } from "../claudeModelQuota";
import { RecentDeliveryIds } from "../recentDeliveryIds";
import { bucketMs } from "../runtimeBusyDeliveryCoordinator";
import { runtimeDiagnosticTrajectoryEntry } from "../runtimeDiagnosticEntry";
import { runtimeDiagnosticTraceAttrs, type RuntimeDiagnosticEvent } from "../runtimeEventTrace";
import { carryHeldRunnerCredential, revokeManagedRunnerCredential } from "../runnerCredentialRevoke";
import { oarRuntimeFailureStartFailure, oarRuntimeFailureTraceAttrs } from "./oarRuntimeFailure";
import {
  buildBoundedVisibleCrashDetail,
  buildRuntimeErrorActivityDiagnostic,
  buildRuntimeErrorDiagnosticEnvelope,
  CREDENTIAL_PROBLEM_MESSAGES,
  formatCredentialInvalidHeldNotice,
  formatRuntimeBillingExhaustedMessage,
  formatRuntimeImmediateStartFailureMessage,
  formatRuntimeInputTooLargeMessage,
  formatRuntimeLoginRequiredMessage,
  formatRuntimeMessageTooLargeMessage,
  formatRuntimePlanAccessMessage,
  formatRuntimeStartupInputTooLargeMessage,
  formatRuntimeResetSessionGuidance,
  isGenericRuntimeErrorFallbackMessage,
  runtimeDisplayName,
  type RuntimeErrorPhase,
} from "../runtimeErrorDiagnostics";
import {
  buildZeroProgressTransientRewakePrompt,
  isProviderStreamFailureText,
  isRuntimeUsageLimitText,
  providerLimitBackoffDelayMs,
  providerLimitExponentialBackoffMaxMs,
  providerLimitReportedResetInMs,
  QUOTA_RESET_BACKOFF_MAX_MS,
  RUNTIME_ERROR_DELIVERY_BACKOFF_BASE_MS,
  RUNTIME_ERROR_DELIVERY_BACKOFF_MAX_MS,
  recoverableRuntimeProcessCloseReason,
  runtimeErrorDeliveryBackoffDelayMs,
  ZERO_PROGRESS_TRANSIENT_REWAKE_JITTER_RATIO,
  zeroProgressTransientRewakeReason,
  type RuntimeErrorProviderLimit,
  type ZeroProgressTransientRewakeOptions,
  type ZeroProgressTransientRewakeReason,
} from "../runtimeErrorDeliveryPolicy";
import { terminalFailureFromRawText } from "../runtimeOutcome";
import type { CapabilityWait, RecoveryGrant, StartRefusalDecision } from "../runtimeOutcomeOutbox";
import {
  StandingPromptLedger,
  applyStandingPromptUpdate,
  planStandingPromptRefresh,
  stableStandingPromptConfig,
  standingPromptHash,
  standingPromptRecordForReportedSession,
  standingPromptSessionBinding,
} from "../standingPromptRefresh";
import { LastSessionStore } from "../lastSessionStore";
import { CodexThreadAccessStore, codexInheritConfigHash, codexResumeDecision, codexThreadRecord, type CodexLaunchMode, type CodexThreadAccessStoreLike } from "./codexThreadAccess";
import { planStartupInput, type ThreadJoinContextProjector } from "../startupInput";
import { thirdPartyEventIdsFromEvents } from "../thirdPartyEventDeliveryReporter";
import { TurnSummaryTracker, turnOutcomeForActivity, turnTriggerFromMessages } from "../turnSummaryTracker";
import { serverFeaturesDrift, ServerFeaturesStopWindow, type ServerFeaturesStopWindowOptions } from "../serverFeaturesRefresh";
import { AgentConfigRevisions } from "../agentConfigRevisions";
import { SpecHandbacks } from "../specHandbacks";
import { ambientProcessEnv } from "../processEnvPatch";
import { credentialAccountCheck, createCredentialAccountReader, type CredentialAccount, type CredentialAccountCheck, type CredentialAccountReader } from "../credentialSource";
import { isCursorSdkSessionId, runtimeHostSessionDrop, runtimeSpecDrift, runtimeSpecOf, sessionDropReason, sessionDropReasonText, SessionSpecMemory, type RuntimeSpecDriftKind, type RuntimeSpecReconcileTrigger, type RuntimeSpecSnapshot } from "../runtimeSpec";
import {
  OPEN_TOOL_CAP_MS,
  openToolCapVerdict,
  STALLED_REPLACEMENT_MAX_STREAK,
  STALLED_WITH_WORK_THRESHOLDS,
  StalledReplacementStreaks,
  stalledWithWork,
  type StalledWithWorkDeliveryHold,
  type StalledWithWorkFacts,
  type StalledWithWorkThresholds,
} from "../stalledWithWork";
import { chooseSession, RESUME_FAILURE_THRESHOLD } from "../chooseSession";
import { AgentVisibleDeliveryLedger, canonicalVisibleTarget, formatAgentMessageVisibleTarget } from "../agentVisibleDeliveryLedger";
import { projectAgentInboxWholePreviewMessages } from "../agentInboxProjection";
import { SESSION_NEEDS_RESET_THRESHOLD, SessionCompactionFailureLedger } from "../sessionCompactionFailureLedger";
import { RuntimeSessionNeedsResetError } from "../spawnFailureErrors";
import {
  ExitStreaks,
  formatCrashStreakExhaustedMessage,
  formatZeroEvidenceStreakMessage,
  planExit,
  type ExitExpectedTermination,
  type ExitFacts,
  type ExitPlan,
  type RecoverableExitError,
} from "../planExit";
import { startFailureActivity } from "../spawnFailureClassification";
import { reportedStickyFailureReason, type SessionResetCause } from "../stickyFailureRecords";
import { TURN_END_COMPACTION_EVENT, TurnEndCompactionArming, turnEndCompactionAllowed, turnEndCompactionLogLine, decideTurnEndCompaction, resolveTurnEndCompactionConfig, turnEndCompactionTraceAttrs, type TurnEndContextFacts } from "../turnEndCompaction";
import { InterruptedTurnStore } from "../interruptedTurnStore";
import { buildPanelActiveState, collectClaudeWorkingState, maskSecrets, todosFromItems, type PanelActiveProcJob, type PanelActiveState } from "../wakeBriefingPanel";
import { COLD_IDLE_RUNTIME_VERSION_FLOORS, COLD_IDLE_SWEEP_MS, IDLE_PROCESS_STOP_RUNTIMES, idleProcessStopMs, WakeRecycleFailureMemory, applyFreshConstructedInit, applyInterruptedTurnNote, applyWakeRecycleBriefing, buildFreshConstructedInit, coldIdleGate, decideColdIdle, describeAppliedWakeRecycle, describeRecycledWakeLogLine, priorityTargetsFromStartupMessages, readRuntimeSessionResumeFacts, recycleThresholdTraceAttrs, planWakeSessionRecycle, resolveWakeRecycleConfig, runtimeVersionAllowsColdIdle, sessionSummaryResumeFacts, summarySuppliesResumeFacts, wakeRecycleActivityEntry, wakeRecycleKindTraceAttrs } from "../wakeSessionRecycle";
import { WARM_RECYCLE_CANCELLED_EVENT, WARM_RECYCLE_MARKED_EVENT, WARM_RECYCLE_STOPPED_EVENT, WarmRecycleMarks, decideWarmRecycleMark, describeWarmRecycleCancelled, describeWarmRecycleMarked, describeWarmRecycleStopped, resolveWarmRecycleConfig, warmRecycleCoversRuntime, warmRecycleSenderKind, type WarmRecycleCancelReason, type WarmRecycleConfig, type WarmRecycleMark, type WarmRecycleSenderKind, type WarmRecycleTimers } from "../wakeRecycleWarm";
import { BACKGROUND_TASK_SILENT_MS, backgroundTasksWaitingDetail } from "../backgroundTaskHealth";
import type { AgentDeliveryContext, AgentIdleNoticeDelivery, AgentIdleNoticeFacts, AgentStartRequest, AgentTurnInterruptReport, HostedAgentSession } from "./agentLifecycleHost";
import { OarActivityProjector, type OarToolClassifier } from "./oarActivity";
import { OarTurnTrace, isOarModelWork, oarTraceCounterKinds, refusalEventAttrs, refusalTraceAttrs, type OarTokenTotals, type OarTurnStart } from "./oarTurnTrace";
import { withOarOomPreference } from "./oarOomPreference";
import { prepareAntigravityOarLaunch } from "./oarAntigravityLaunch";
import { isOarClaudeVersion, prepareClaudeOarLaunch } from "./oarClaudeLaunch";
import { CodexActivityReader } from "./oarCodexActivity";
import { CODEX_OAR_SERVICE_TIER, prepareCodexOarLaunch } from "./oarCodexLaunch";
import { cursorAuthEnv, cursorCliOnSpawnPath, cursorSdkCredentialPresent, cursorSdkLoadFailureCause, cursorSdkSignIn, prepareCursorOarLaunch } from "./oarCursorLaunch";
import { prepareGrokOarLaunch } from "./oarGrokLaunch";
import { kimiNativeStartFailureCause, prepareKimiOarLaunch } from "./oarKimiLaunch";
import { preparePiOarLaunch } from "./oarGenericLaunch";
import { prepareOarOnlyLaunch } from "./oarOnlyLaunch";
import { isOarOpencodeVersion, prepareOpencodeOarLaunch } from "./oarOpencodeLaunch";
import { launchSteers, planOarBusyFallback, planOarDelivery } from "./oarDelivery";
import { listTimeoutCohort, openSessionOptions, openStepTraceAttrs, type ListTimeoutCohort, type OpenStepCall, type OpenStepCalls } from "./oarOpenSteps";
import {
  OarLaunchDeclined,
  oarLaunchNeedsStandingPromptInFirstInput,
  prependOarFirstInputStandingPrompt,
  type OarLaunch,
  type PrepareOarLaunch,
} from "./oarLaunch";
import { isKimiNativeSupportedTarget, reportKimiNativeStartFailure } from "../runtimeNative/kimiNative";
import {
  cursorSdkSettled,
  cursorSdkStatus,
  ensureCursorSdkInstalled,
  reportCursorSdkStartFailure,
  reportCursorSdkStartSucceeded,
  type CursorSdkResolution,
} from "../runtimeNative/cursorSdk";
import { CURSOR_SDK_INSTALLING_AGENT_TEXT, cursorSdkFailedAgentText } from "../runtimeNative/cursorSdkText";

/** How each runtime this host runs turns a Raft launch into an OAR launch. */
const OAR_LAUNCHES: Readonly<Record<string, PrepareOarLaunch>> = {
  antigravity: (ctx) => prepareAntigravityOarLaunch(ctx),
  // #oar-raft:#48, behind `agent_runtime_oar_claude` and `runtime-host:oar:claude` (oarClaudeLaunch.ts).
  claude: (ctx) => prepareClaudeOarLaunch(ctx),
  codex: (ctx) => prepareCodexOarLaunch(ctx),
  // #oar-raft:#10, behind `agent_runtime_oar_cursor` (oarCursorLaunch.ts).
  cursor: (ctx) => prepareCursorOarLaunch(ctx),
  grok: (ctx) => prepareGrokOarLaunch(ctx),
  // #oar-raft:#66, behind `agent_runtime_oar_kimi` and `runtime-host:oar:kimi` (oarKimiLaunch.ts).
  "kimi-sdk": (ctx) => prepareKimiOarLaunch(ctx),
  // Routed by `runtime-host:oar:opencode` (flag retired, #oar-raft:#46; oarOpencodeLaunch.ts).
  opencode: (ctx) => prepareOpencodeOarLaunch(ctx),
  // #proj-runtime:#124: Pi external CLI via OAR subprocess RPC (`runtime-host:oar:pi`, oarGenericLaunch.ts).
  pi: (ctx) => preparePiOarLaunch(ctx),
  qwen: (ctx) => prepareOarOnlyLaunch("qwen", ctx),
  qoder: (ctx) => prepareOarOnlyLaunch("qoder", ctx),
  dsh: (ctx) => prepareOarOnlyLaunch("dsh", ctx),
  // #oar-raft:#79: admitted only behind the server's `agent_runtime_oar_bottega` (default off).
  bottega: (ctx) => prepareOarOnlyLaunch("bottega", ctx),
  // #oar-raft:#102: admitted only behind the server's `agent_runtime_oar_muse` (default off).
  muse: (ctx) => prepareOarOnlyLaunch("muse", ctx),
  // #oar-raft:#105: admitted only behind the server's `agent_runtime_oar_devin` (default off).
  devin: (ctx) => prepareOarOnlyLaunch("devin", ctx),
  // #oar-raft:#116: admitted only behind the server's `agent_runtime_oar_minimax_code` (default off).
  "minimax-code": (ctx) => prepareOarOnlyLaunch("minimax-code", ctx),
};

/**
 * What OAR keeps of one session's records in this process (#wg-ax:#3, M1):
 * past it the oldest frames keep their kind, `seq`, usage and text but lose
 * native frames and tool input and output (`elided`). Raft reads every record
 * live, from the session's first record (`afterSeq: -1` at open), and reads
 * stored records only for the exit code, which an elided frame keeps; so the
 * payloads OAR would otherwise hold for a session's whole life serve nothing.
 */
export const OAR_RETAINED_BYTES = 4 * 1024 * 1024;

/** A launch with the host's record bound, unless the launch set its own. */
export function withOarRecordRetention(launch: OarLaunch): OarLaunch {
  if (launch.options.retainedBytes !== undefined) return launch;
  return { ...launch, options: { ...launch.options, retainedBytes: OAR_RETAINED_BYTES } };
}

/** Runtimes this host can run; one with a legacy driver still needs its server flag (`agent_runtime_oar_<runtime>`). */
export const OAR_HOSTED_RUNTIMES: ReadonlySet<string> = new Set(Object.keys(OAR_LAUNCHES));

/** The OAR launch of a runtime's start (`OAR_LAUNCHES`); the OAR host's and the Worker host's. */
export const prepareOarLaunch: PrepareOarLaunch = (ctx) => {
  const prepare = OAR_LAUNCHES[ctx.config.runtime || "claude"];
  if (!prepare) throw new Error(`OAR host cannot launch runtime ${ctx.config.runtime}`);
  return prepare(ctx);
};

/** OAR's session open for a prepared launch; the OAR host's and the Worker host's. */
export const openOarSession: OpenOarSession = async (launch) => {
  // #raft-feature-flag:#41: OAR's `privateTempDir` calls `mkdtemp(path.join(os.tmpdir(), ...))`.
  // When a machine's custom `TMPDIR` points to a directory that does not exist yet, ensure it
  // exists before opening so `mkdtemp` does not fail with ENOENT.
  await mkdir(os.tmpdir(), { recursive: true }).catch(() => undefined);
  return (await loadOarSessionRuntime(launch.runtimeId)).session(launch.installation, launch.options);
};

const HEARTBEAT_INTERVAL_MS = 60_000;
/** #oar-raft:#10: how long a Cursor start waits for the SDK's sign-in status (its first load included). */
const CURSOR_SIGN_IN_READ_MS = 20_000;
/** #oar-raft:#10: Cursor CLI sessions remembered as already reported moved (`cursorMigrationsNoted`), oldest dropped past this. */
const CURSOR_MIGRATIONS_NOTED_MAX = 1_000;
/**
 * #oar-raft:#10: why a Cursor start failed when the SDK's sign-in could not be
 * read and the agent's session is the SDK's (`cursor_sdk_status_unknown`):
 * what happened and what to do, in the owner's words.
 */
export const CURSOR_SIGN_IN_UNREADABLE_TEXT = "The agent didn't start because Raft couldn't check this Computer's Cursor sign-in (the check failed or took too long). Its Cursor session is kept. Start the agent again; if this keeps happening, restart the Computer.";
/**
 * #proj-runtime:#118: why a Cursor start failed when the SDK is signed out
 * (`cursor_sdk_signed_out`) and the Cursor CLI the start would otherwise go
 * back to is not on this Computer (`cursor_sdk_signed_out_no_cli`): what
 * happened and the one way to sign the SDK in from Raft (`CURSOR_API_KEY` in
 * the agent's env vars, read by `cursorSignIn`; Raft has no Cursor sign-in
 * of its own to offer). Saving env vars does not start a stopped agent (the
 * server's PATCH /agents/:id applies config to a running one only); the
 * failure is uncounted (runtime_signed_out), so the next message wakes it.
 */
export const CURSOR_SIGNED_OUT_NO_CLI_TEXT = "The agent didn't start: Cursor isn't signed in on this Computer, and the Cursor CLI (cursor-agent) isn't installed here to use instead. To fix it, add CURSOR_API_KEY with an API key from cursor.com/dashboard to this agent's Environment variables (agent settings, under Advanced). It starts with the next message it gets.";
/**
 * The Activity Log row when an OpenCode 2.x session OAR will not resume in the
 * agent's workspace (made before #14872 under the daemon's directory) is left
 * for a new session.
 */
export const OPENCODE_SESSION_ELSEWHERE_TEXT = "Raft now keeps OpenCode sessions in the agent's workspace, and this agent's earlier OpenCode session was kept elsewhere, so it started a new OpenCode session. Its memory and Raft history are unchanged.";
/**
 * The Activity Log row when OpenCode 2.x doesn't list the agent's session
 * (`not_listed`): mostly one made by OpenCode 1.x before an upgrade (2.x keeps
 * its own session store), so the session is left for a new one.
 */
export const OPENCODE_SESSION_NOT_LISTED_TEXT = "OpenCode couldn't find this agent's earlier session (one made by OpenCode 1.x is not kept by OpenCode 2.x), so it started a new OpenCode session. Earlier runtime context may not be restored; its memory and Raft history are unchanged.";
/**
 * The Activity Log row when `agy` doesn't list the agent's session (`not_listed`):
 * mostly one from the legacy driver, rarely one of OAR's that never got a prompt
 * or lives under another `GEMINI_HOME`, so it names no cause.
 */
export const ANTIGRAVITY_SESSION_NOT_LISTED_TEXT = "Antigravity couldn't find this agent's earlier session, so it started a new Antigravity session. Earlier runtime context may not be restored; its memory and Raft history are unchanged.";
/**
 * #proj-raft-computer:#151: the Activity Log row when `agy` lists the agent's
 * session under another folder (`other_cwd`: the agent's workspace folder
 * changed on this Computer); `agy` resumes only in the saved folder.
 */
export const ANTIGRAVITY_SESSION_ELSEWHERE_TEXT = "This agent's earlier Antigravity session was saved in another folder, so it started a new Antigravity session. Earlier runtime context may not be restored; its memory and Raft history are unchanged.";
/** #proj-raft-computer:#152: the Activity Log row when a stored Grok session cannot be resumed in the agent's workspace. */
export const GROK_SESSION_UNRESUMABLE_TEXT = "Grok Build couldn't resume this agent's earlier session in this workspace, so it started a new Grok Build session. Earlier runtime context may not be restored; its memory and Raft history are unchanged.";
/** #proj-raft-computer:#152: user-facing guidance when Windows Grok's first `grok.exe` unpack exceeds OAR's 60-second initialize timeout. */
export const GROK_WINDOWS_UNPACK_TIMEOUT_TEXT = "Grok timed out after 60 seconds while unpacking grok.exe for its first run on this Computer. Starting the agent again usually works once unpacking finishes. If it fails again, run `grok --version` once in a terminal on this Computer, then start the agent again.";
/** #oar-raft:#10: the Activity Log row when a Cursor CLI session is left for a new SDK session. */
export const CURSOR_SESSION_MIGRATED_TEXT = "Raft now runs Cursor through the Cursor SDK, which can't continue sessions from the Cursor CLI, so this agent started a new Cursor session. Its memory and Raft history are unchanged.";
/** Steers the runtime may refuse in one turn before held deliveries wait for its end. */
const STEER_REFUSALS_PER_TURN = 3;
/** Focus: how many reported seqs are kept per target for the agent's sends (the newest). */
const SEEN_SEQS_PER_TARGET_MAX = 500;
/** The taken-id window (`HostedAgent.delivered`): past the server's longest re-send of a delivery. */
const TAKEN_ID_LIMIT = 4096;
const TAKEN_ID_MAX_AGE_MS = 60 * 60_000;
/** Ends whose dropped deliveries the server carries by design (a stop); others are logged as warnings. */
const OAR_STOP_REASONS: ReadonlySet<string> = new Set(["explicit_stop", "silent_stop", "stopped_start", "spec_restart", "stalled_recovery"]);
/** Releases that stop the agent (a person's stop, a delete, the daemon's shutdown); every other release ends a session it runs on after. */
const AGENT_STOP_RELEASE_REASONS: ReadonlySet<string> = new Set(["explicit_stop", "silent_stop", "stopped_start"]);
/** Idle hand-overs: their dropped app events are not reported (the legacy host's IDLE_HANDOVER_EXIT_PATHS); they run with nothing held. */
const IDLE_HANDOVER_REASONS: ReadonlySet<string> = new Set(["cold_idle_recycle", "idle_process_stop", "warm_recycle"]);
const TEXT_COALESCE_MS = 1_000;
const DELIVERY_ORIGIN = { kind: "notification", source: "raft" } as const;

export type OarHostSupport = { ok: true } | { ok: false; reason: string };

/**
 * #116: the pinned Cursor SDK of a single-file (SEA) Computer
 * (runtimeNative/cursorSdk.ts), as the OAR host uses it. Absent outside a
 * SEA, where the SDK ships beside the daemon.
 */
export interface CursorSdkInstallDeps {
  /** What is known now, without touching the disk. */
  status(): CursorSdkResolution;
  /** Fire and forget: single-flight, never rejects, never waits on the network before returning. */
  ensureInstalled(): Promise<CursorSdkResolution>;
  /** Resolves when no verify of the tree on disk runs (never waits for a download). */
  settled(): Promise<void>;
  reportStartFailure(cause: string): void;
  /** A session's child loaded the SDK: ends a run of transient load failures. */
  reportStartSucceeded(): void;
}

const SEA_CURSOR_SDK: CursorSdkInstallDeps = {
  status: cursorSdkStatus,
  ensureInstalled: () => ensureCursorSdkInstalled({ trigger: "oar_launch" }),
  settled: cursorSdkSettled,
  reportStartFailure: reportCursorSdkStartFailure,
  reportStartSucceeded: reportCursorSdkStartSucceeded,
};

/** The causes for which this host never installs the SDK: the start just stays on the Cursor CLI. */
const CURSOR_SDK_HOST_REFUSALS: ReadonlySet<string> = new Set(["unsupported_platform", "unsupported_target", "node_too_old"]);

/** Opens an OAR session for a launch; replaceable in tests (OAR's `scriptedRuntime`). */
export type OpenOarSession = (launch: OarLaunch) => Promise<Session>;

/** The RFC 071 gate (`runtimeOutcomeOutbox.ts`), the same object the legacy host uses. */
export interface OarRuntimeProcessGate {
  openProcess(agentId: string, processInstanceId: string, spawnLaunchId: string | null): boolean;
  processExitedLocally(agentId: string, processInstanceId: string): void;
  processNotStarted(agentId: string, processInstanceId: string): void;
  startRefusal(agentId: string, launchId: string | null, recoveryGrant: RecoveryGrant | null): StartRefusalDecision | null;
  restoreRecoveryGrant?(grant: RecoveryGrant | null | undefined): void;
  waitForCapability(): CapabilityWait;
}

/** RFC 071 launch results; the accepted-launch ledger is the legacy host's, shared per agent. */
export interface OarLaunchLedger {
  /** Every accepted launch of the agent still waiting for its result (named by `process_spawned`). */
  take(agentId: string): string[];
  /** A launch no longer waiting keeps the result it has. */
  settleNotSpawned(agentId: string, launchId: string, reason: AgentStartNotSpawnedReason): void;
  settleRebound(agentId: string, launchId: string, processInstanceId: string): void;
}

/** The oldest Grok Build the OAR Grok adapter runs (the fleet's 1.0.70 and 1.0.77 lines, #oar-raft:#4). */
export const OAR_GROK_MIN_CLI_VERSION = [1, 0, 70] as const;

/**
 * Grok Build itself (`grok 1.0.77`, optionally its build hash and channel:
 * `grok 1.0.77 (50ca579fa996) [stable]`) at or above
 * OAR_GROK_MIN_CLI_VERSION. Another program in the slot (`raft-devin-adapter
 * 0.2.0`, `grok 0.9.0 (raft-acp-bridge 0.3.0)`, `aiderdesk 0.1.0`) or no
 * version at all is not.
 */
export function isVerifiedGrokCli(version: string | undefined): boolean {
  const match = /^grok (\d+)\.(\d+)\.(\d+)(?: \([0-9a-f]{7,40}\))?(?: \[[a-z]+\])?$/i.exec(version?.trim() ?? "");
  if (!match) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let i = 0; i < 3; i++) {
    if (parts[i]! !== OAR_GROK_MIN_CLI_VERSION[i]) return parts[i]! > OAR_GROK_MIN_CLI_VERSION[i]!;
  }
  return true;
}

export interface OarAgentHostDeps {
  dataDir: string;
  /**
   * The server this daemon itself logged into (never one a start's config
   * names): its agents' workspaces carry it as their owner marker, and a
   * workspace another server owns is refused (agentLaunchWorkspace.ts).
   */
  workspaceOwnerServerId?: () => string | null;
  /** The runtime CLI's version as the last ready reported it (`grok 1.0.77 [stable]`); Grok starts need a verified one (#oar-raft:#4). */
  detectedRuntimeCliVersion?: (runtimeId: string) => string | undefined;
  /** Reconciler step 15: reads the account an agent's runtime signs in as (credentialSource.ts); tests fake it. */
  credentialAccountReader?: CredentialAccountReader;
  /** #oar-raft:#97: test seam for resolving `experimentalCodexRealtime(session)` and heartbeat/duration timers. */
  getCodexRealtimeSession?: (session: Session) => Promise<CodexRealtimeSession | null>;
  codexRealtimeHeartbeatIntervalMs?: number;
  codexRealtimeMaxDurationMs?: number;
  serverUrl: string;
  daemonApiKey: string;
  slockCliPath: string;
  slockHome?: string;
  /** Where the agents' session summaries live (daemon state, never a workspace); `<raft home>/agent-session-summaries` by default. */
  sessionSummaryDir?: string;
  daemonVersion?: string | null;
  computerVersion?: string | null;
  /** The agent frame route: RFC 071 frames go through the outbox, the rest straight to the server. */
  sendToServer(msg: MachineToServerMessage): void;
  /** The shared per-agent client sequence (RFC 069 §8). */
  nextClientSeq(agentId: string): number;
  daemonInstanceId(): string | null;
  /** The config a launch runs with; the legacy host's `buildSpawnConfig`. */
  buildSpawnConfig(agentId: string, config: AgentConfig): Promise<AgentConfig>;
  /** task #365: the start was claimed against another server connection than the current one. */
  isStaleClaim(claimedConnectionEpochId: string | null): boolean;
  gate: OarRuntimeProcessGate | null;
  launches: OarLaunchLedger;
  appInboxForAgent?(agentId: string): AgentAppInboxStore;
  /**
   * The agent went from Working to Idle: a turn ended and nothing more was
   * waiting to be handed over. The legacy host's `onAgentWorkingToIdle` (the
   * built-in apps' idle hook: MEMORY.md cleaner, idle task reminder).
   */
  onAgentWorkingToIdle?(agentId: string): void;
  /** View Context stays with the legacy host's manager (`agentContextView/`): this host tells it of its sessions and sends. */
  contextView?: {
    /** `enabled`: the agent's gate now, which the launch's config (`session.config`) may be behind. */
    sessionStarted(agentId: string, session: HostedAgentSession, enabled: boolean): void;
    messageCommitted(agentId: string, input: { messageId: string; route: "send" | "task_reply" }): void;
  };
  /** The legacy host's `agent:runtime_profile` report, for a session of this host (`session_init` at the commit, `stop` after an explicit stop). */
  sendRuntimeProfileReport?(agentId: string, session: HostedAgentSession, source: "session_init" | "stop"): void;
  /** `parent`: the trace the event joins (a turn's), else the active span's. */
  recordEvent(name: string, attrs: Record<string, unknown>, status?: "ok" | "error" | "cancelled", parent?: TraceContext | null): void;
  /**
   * #proj-raft-computer:#46: the provider limits per credential, shared with
   * the legacy host (`ProviderLimitLedgerService.ledger`), so a limit either host's
   * agent hits on a shared sign-in holds the agents of both. A ledger of this
   * host's own by default.
   */
  providerLimits?: ProviderLimitLedger;
  /**
   * Reconciler step 7: the runtime and model each agent's last session
   * started on, shared with the legacy host (its `sessionSpecs`), so a start
   * on either host does not resume a session another runtime or model ran.
   * One of this host's own by default.
   */
  sessionSpecs?: SessionSpecMemory;
  /**
   * #proj-runtime:#80: last committed `(runtime, sessionId)` per agent on disk,
   * shared with the legacy host so cross-host runtime switches can read prior
   * transcripts for constructed initial context.
   */
  lastSessions?: LastSessionStore;
  /** Task #113: where each agent's Codex thread's access mode is recorded; the agents dir's by default. */
  codexThreadAccess?: CodexThreadAccessStoreLike;
  /** Task #113: stops the agent's `raft proc` jobs (core's job manager); awaited before an Auto or Inherit Codex launch opens. Never rejects. */
  stopProcJobsForAgent?(agentId: string, reason: "codex_access"): Promise<void>;
  /**
   * #proj-runtime:#80: one-shot interrupted-turn handoff note written when an
   * explicit config edit interrupts an active foreground turn; shared with the
   * legacy host so cross-host switches pick it up too.
   */
  interruptedTurns?: InterruptedTurnStore;
  /**
   * Reconciler step 11: the order of the configs the server sends each
   * agent, and a push held until a host registers the agent; shared with the
   * legacy host (its `configRevisions`). One of this host's own by default.
   */
  configRevisions?: AgentConfigRevisions;
  /**
   * Reconciler step 11c: the agents a spec stop handed to the server, shared
   * with the legacy host (its `specHandbacks`), whose refusal of the next
   * delivery then reports a start. One of this host's own by default.
   */
  specHandbacks?: SpecHandbacks;
  /**
   * The wait for a provider limit with no reported reset, and (reconciler
   * step 10b) the crash streak's restart backoff: the legacy host's delivery
   * backoff policy, as both of its uses there (tests shorten it).
   */
  providerLimitBackoff?: { baseMs?: number; maxMs?: number; jitterRatio?: number; jitterRandom?: () => number };
  /** #triage:#744 (item 3): backoff settings for single zero-progress transient auto-rewake (tests shorten them). */
  zeroProgressTransientRewake?: ZeroProgressTransientRewakeOptions;
  /** #proj-runtime:#98: intervals for re-checking live account usage during a long `quota_exhausted` hold (tests shorten them). */
  quotaHoldRecheck?: { intervalMs?: number; deliveryCooldownMs?: number };
  /** The sign-in trials of an invalid credential (credentialTrials.ts); tests shorten the waits. */
  credentialTrial?: CredentialTrialOptions;
  /** #136: the delivery trial's waits and window, and the pending renewal (oarDeliveryCustody.ts); tests shorten them. */
  deliveryCustody?: Partial<DeliveryCustodyTimings>;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  /** Where runtimes keep their sessions (wake recycle reads transcripts there); the user's home by default. */
  runtimeSessionHomeDir?: string;
  now?(): number;
  /** RFC 070 §6.5: the warm-recycle quiet timer (tests fire it by hand); real timers when absent. */
  warmRecycleTimers?: WarmRecycleTimers;
  openSession?: OpenOarSession;
  /**
   * #proj-runtime:#75: the account's live usage windows, read with the
   * session's installation and env (so an agent's own `CODEX_HOME` reads its
   * own account), after a failed turn that hit a used-up quota with no reset.
   */
  readAccountUsage?: (launch: OarLaunch) => Promise<AccountUsageSnapshot>;
  /** OAR's capability answer for a launch's installation; the runtime's own `oarInstalledSessionCapabilities` by default (tests fake an installation's declaration). */
  sessionCapabilities?: (launch: OarLaunch) => Promise<SessionCapabilityDeclaration>;
  /** OAR's observe entry (`observeStalls`); the bundled one by default (tests delay it). */
  loadObserve?: () => Promise<OarObserve>;
  prepareLaunch?: PrepareOarLaunch;
  platform?: NodeJS.Platform;
  /**
   * #oar-raft:#10: whether this daemon can run Cursor through the SDK
   * (`cursorSdkAvailable`: Linux, non-SEA, the SDK resolves); tests fake it.
   */
  cursorSdkAvailable?: () => boolean;
  /**
   * #116: on a single-file (SEA) Computer, the pinned Cursor SDK install
   * (`SEA_CURSOR_SDK` when the daemon is a SEA, null otherwise); tests fake it.
   */
  cursorSdkInstall?: CursorSdkInstallDeps | null;
  /**
   * #116: asks the Server for an ordinary start of an agent whose start
   * failed while the Cursor SDK was being installed, once it is ready
   * (ServerStartLedgerService.requestRuntimeInstalledWake).
   */
  requestRuntimeInstalledWake?: (agentId: string, runtimeId: string, version: string) => void;
  /**
   * #oar-raft:#48: whether this daemon can run Pi through OAR's subprocess RPC
   * (`piRpcAvailable`: Linux/macOS, non-SEA, Pi's rpc-entry resolves); tests fake it.
   */
  piRpcAvailable?: () => boolean;
  /** #oar-raft:#66: whether this host has a pinned native kimi build (`isKimiNativeSupportedTarget`); tests fake it. */
  kimiNativeSupportedTarget?: () => boolean;
  /** #oar-raft:#65: records a pinned native kimi start failure (`reportKimiNativeStartFailure`); tests fake it. */
  reportKimiNativeStartFailure?: (cause: string) => void;
  /** #oar-raft:#10: the Cursor SDK's sign-in status (OAR's local `authStatus`) in the environment given (`cursorAuthEnv`); tests fake it. */
  cursorAuthStatus?: (env: Record<string, string>) => Promise<AuthStatus>;
  /**
   * #proj-runtime:#118: whether the Cursor CLI driver's spawn for this start
   * would find `cursor-agent` (`cursorCliOnSpawnPath`: its PATH, its working
   * directory); tests fake it.
   */
  cursorCliOnPath?: (request: AgentStartRequest, workingDirectory: string) => boolean;
  /** How many taken ids a launch remembers for dedup (tests). */
  takenIdLimit?: number;
  /**
   * Reconciler step 5: resolves once a stopped legacy-host process of the
   * agent has been seen to exit (at once if none is exiting), or once
   * `signal` aborts. A launch waits for it: two processes never run one agent.
   */
  legacyRuntimeExited?(agentId: string, signal: AbortSignal): Promise<void>;
  /** Reconciler step 5: the stop grace and the exit confirmation window (tests shorten them). */
  stopKill?: { graceMs?: number; confirmMs?: number };
  /**
   * Reconciler steps 6, 7 and 9: how often sessions held from their runtime
   * spec, or with deliveries waiting, are decided again (the legacy host's
   * sweep interval by default).
   */
  featuresSweepMs?: number;
  /** Interval for live activity heartbeats; `HEARTBEAT_INTERVAL_MS` by default (tests shorten it). */
  heartbeatIntervalMs?: number;
  /** Reconciler step 9: the stall thresholds (stalledWithWork.ts; tests shorten them). Also the "No runtime output" report's. */
  stalledWithWorkThresholds?: StalledWithWorkThresholds;
  /** #proj-raft-computer:#183 step 3: open tool cap threshold (`OPEN_TOOL_CAP_MS` by default; tests shorten it). */
  openToolCapMs?: number;
  /** #proj-raft-computer:#183 step 3: how long to wait for `session.abort()` to end the turn before replacing the session (`OPEN_TOOL_CAP_ABORT_GRACE_MS` by default; tests shorten it). */
  openToolCapAbortGraceMs?: number;
  /** Silence after which a turn with nothing waiting is ended (`silentTurnEnd`); `SILENT_TURN_END_MS` by default. */
  silentTurnEndMs?: number;
  /** How long a config-change spec restart waits for the parent's live Workers; `SPEC_RESTART_WORKERS_CAP_MS` by default (tests shorten it). */
  specRestartWorkersCapMs?: number;
  /** The window an idle agent's server features stop is spread over (tests pick its length). */
  serverFeaturesStopWindow?: ServerFeaturesStopWindowOptions;
  /**
   * Reconciler step 9: the stalled-replacement streaks, shared with the
   * legacy host (its lifecycle records). One of this host's own by default.
   */
  stalledReplacements?: StalledReplacementStreaks;
  /** #wg-ax:#3: prior sessions whose wake-recycle start failed before readiness, shared with the legacy host. */
  wakeRecycleFailures?: WakeRecycleFailureMemory;
  /**
   * Reconciler step 10b: the exit streaks (crash and cap streaks, the
   * early-crash record of a resumed session; planExit.ts), shared with the
   * legacy host: one per daemon, from core.ts. One of this host's own by default.
   */
  exitStreaks?: ExitStreaks;
  /**
   * Reconciler step 5, the orphan sweep: a session opened (its runtime is
   * recorded), a session was disposed (the record goes once it is gone).
   */
  runtimeProcesses?: { opened(agentId: string, launchId: string | null): void; closed(agentId: string): void };
  /** The `daemon.runtime.turn` span's event cap; the legacy host's by default (tests shrink it). */
  turnSpanEventLimits?: TurnSpanEventLimits;
  /** How long a turn cut short waits for the exit (OAR_TURN_EXIT_WAIT_MS by default; tests change it). */
  turnExitWaitMs?: number;
  /** #proj-raft-computer:#151: retry backoff delays for Codex `SessionUnavailableError(in_use)` resume retries (CODEX_RESUME_IN_USE_BACKOFF_MS by default; tests shrink it). */
  codexResumeInUseBackoffMs?: readonly number[];
  /** #wg-runtime-form:#22 / #oar-raft:#48: spawns the read-only Claude side-ask fork (`startClaudeSideQuestion` by default; tests fake it). */
  startClaudeSideQuestion?: typeof startClaudeSideQuestion;
  /**
   * Worker v1: a launch of the agent was given up. Its runner credential is
   * revoked here, which its Workers run on, so the Worker host ends them:
   * `stopped` for a stop (a person's, a delete, the daemon's), `restarted`
   * for every other end (an exit or crash, a stall replacement, a spec
   * restart), where the Workers' conversations are taken back.
   */
  onAgentReleased?(agentId: string, release: AgentRelease): void;
  /**
   * S-8: a launch of the agent took a new config (an `agent:config` push or
   * a rebound start): the config its next session runs with, while this one
   * runs on. The Worker host ends at once the Workers that run outside the
   * Codex access it names (`WorkerHost.parentConfigChanged`).
   */
  onAgentConfigTaken?(agentId: string, config: AgentConfig): void;
  /** Worker v1: messages the runtime took written in full (not only previewed in a notice). */
  onMessagesShownWhole?(agentId: string, messages: readonly AgentMessage[]): void;
  /** Worker v1: a session of the agent was committed (it takes deliveries now): what its Workers handed back goes to it. */
  onAgentCommitted?(agentId: string): void;
  /**
   * #200: the agent's workspace was checked as this server's and marked so,
   * before its runtime starts: the Worker host takes the leftovers its start
   * left alone, not knowing the agent as this server's (`WorkerHost.parentLaunching`).
   * The launch waits for it (#201); a rejection is recorded and does not fail the launch.
   */
  onAgentWorkspaceOwned?(agentId: string): void | Promise<void>;
  /** Worker v1: the agent's live Workers; one keeps it from being idle (`AgentIdleFacts.liveWorkers`). */
  liveWorkerCount?(agentId: string): number;
  /** Of liveWorkerCount, those on another runtime's sign-in (agentIdle.ts `crossRuntimeWorkers`); unset: unknown. */
  liveCrossRuntimeWorkerCount?(agentId: string): number;
  /** Worker v1: the agent's running Workers, named in its idle status line so it never reads as plain idle while one works. */
  runningWorkers?(agentId: string): ReadonlyArray<{ name: string; object: string; since: string }>;
  /** Worker v1: the agent's Workers that hold an object, starting ones too (the idle task reminder leaves their tasks out). */
  holdingWorkers?(agentId: string): ReadonlyArray<{ name: string; object: string; since: string }>;
  /** `raft proc` (procJobs.ts): currently running background jobs of this agent, for constructed wake panels. */
  runningProcJobs?(agentId: string): ReadonlyArray<PanelActiveProcJob>;
}

/** Worker v1: why a launch of the agent was given up (`onAgentReleased`): the host's release reason, and what it means for its Workers. */
export interface AgentRelease {
  /** The host's release reason (`explicit_stop`, `runtime_exited`, `stalled_recovery`, `spec_restart`, ...), for the Workers' end traces. */
  reason: string;
  /** `stopped`: a stop of the agent; `restarted`: its session ended any other way. */
  cause: "stopped" | "restarted";
}

/** Worker v1: what a Worker of an agent runs on, from the agent's committed launch here (`workerParent`). */
export interface WorkerParentLaunch {
  agentId: string;
  runtimeId: string;
  /** The launch's effective config (`buildSpawnConfig`'s): its runtime, model, and runner credential. */
  launchConfig: AgentConfig;
  /**
   * S-8: the Codex access of the config the launch has taken (`agent.request.config`:
   * an `agent:config` push or a rebound start) but runs on without until it
   * restarts; a new Worker stays within it too (`startCodexAccess`).
   */
  taken: CodexAccessSide;
  /** The server features the agent runs with now (the latest `server:features`, else its start's). */
  serverFeatures: AgentServerFeatures;
}

/**
 * One delivery the host holds until the runtime takes it. A server delivery
 * (`custody`) was acked to the core when the host took it, as the legacy host
 * acks what it queues: an ack is custody, not consumption, and a message the
 * runtime never took stays unread on the server for the next start's catch-up
 * (task #353). The host's own inputs (app Inbox and release notices) settle
 * when the runtime takes them. #136: to a server that reads delivery holds a
 * server delivery is not `custody` either (its context's `ackOnTake`): it
 * settles, and is acked, when the runtime takes it, and goes back to the
 * server (`onRejectedHeld`) instead of waiting out a delivery hold here.
 */
interface Delivery {
  message: AgentMessage;
  contexts: AgentDeliveryContext[];
  custody: boolean;
  /** A tracked mention's `daemon_pending` was sent (it waits for a turn end or the commit). */
  pendingReported: boolean;
  /** #136: when `agent:delivery:pending` was first sent for its ack-on-take contexts (renewed while it waits). */
  pendingSentAtMs?: number;
  /** #136: the agent this delivery is its sign-in's trial for: handed over past the hold, acked only once the trial passed. */
  trial?: string;
  /** #136: an ack-on-take delivery the runtime refused or that went with it on a stop: acked as a custody one was (its app event reported dropped). */
  ackedUntaken?: boolean;
  /** Pre-rendered input (app Inbox notice): handed over as is, never batched. */
  rawInput?: string;
  /** A start's own first input, held at its commit (a credential hold): it belongs to that launch. */
  firstInput?: true;
  /**
   * A start's own input (its held first input, or a message deferred from
   * it): the app events it carries (the wake of a refused push the server
   * converted into this start, `converted_to_wake`). The server re-sends none
   * of them, so dropped they are reported as custody deliveries are.
   */
  startEventIds?: readonly string[];
  /** When this host took it (the turn span's `local_wait_ms`). */
  receivedAtMs: number;
  /** A pre-rendered input's turn span start (its reason and trigger); ordinary messages carry theirs. */
  turnStart?: OarTurnStart;
  /** The runtime took it; `taken` says how the input landed and what the turn showed before the write. */
  onAccepted?: (taken: InputTaken) => void;
  /**
   * Focus: this focused message alone was refused as one input too long
   * (`input_too_large`). From then on it is a row of the notice, as it would
   * be without the tag, and is not reported read.
   */
  focusBodyTooLong?: boolean;
  settled: Promise<boolean>;
  settle(accepted: boolean | Promise<boolean>): void;
}

/**
 * How the runtime took an input, with what the host knew of the turn just
 * before the write: a prompt's bodies count as shown only in the turn that
 * prompt opened (`turnEnds` unchanged), and output the turn already had by
 * the time the write settled (`turnOutput` grown) is that turn's.
 * `turnOpenBefore`: a turn ran when the write went out, so an input that
 * landed `prompted` after all was a steer OAR turned into a prompt once that
 * turn had ended: its turn is the first one started after `turnStartsBefore`.
 */
interface InputTaken {
  landed: "prompted" | "steered" | "queued";
  turnEndsBefore: number;
  turnOutputBefore: number;
  turnOpenBefore: boolean;
  turnStartsBefore: number;
  /**
   * The write was a prompt the runtime rejected as busy, then a busy
   * delivery (a prompt-first launch). OAR records a `turn_started` for the
   * rejected prompt too, so the turn counts no longer say which turn a
   * `prompted` landing of that delivery opened.
   */
  afterBusyPrompt: boolean;
}

/** A delivery handed to another host after a fallback; `settle` with that host's answer. */
export interface HeldDelivery {
  message: AgentMessage;
  context: AgentDeliveryContext;
  /** Its app events the server re-sends none of (`droppedAppEventIds`): dropped, they go in `reportDroppedAppEvents`. */
  droppedAppEventIds?: readonly string[];
  settle(accepted: boolean | Promise<boolean>): void;
}

export type OarStartOutcome =
  | { kind: "started" }
  | { kind: "rebound" }
  | { kind: "stopped" }
  /**
   * Nothing runs on OAR: the legacy host runs `request`, then takes `held`.
   * For an OAR-only runtime the router fails the start instead: `cause` is
   * the launch error, `refusal` the RFC 071 gate's decision, when either is why.
   */
  | {
    kind: "fallback";
    reason: string;
    request: AgentStartRequest;
    held: HeldDelivery[];
    cause?: unknown;
    refusal?: StartRefusalDecision;
    /** RFC 071: grant spent at OAR's start gate before this launch handed back (router restores it only when forwarding to legacy). */
    spentRecoveryGrant?: RecoveryGrant;
    /** #oar-raft:#10: not for the legacy host (it would drop the session): the router fails the start with this sentence. */
    failHere?: string;
    /** With `failHere`: the start failure's class (default `runtime_spawn_failed`). */
    failHereReason?: SpawnFailureReason;
    /** #raft-feature-flag:#85: expected pre-launch compatibility route (e.g. old Claude CLI < 2.1.280), not an OAR runtime fallback. */
    prelaunchRoute?: boolean;
  };

/** How long a turn-end compaction is waited for (its wait, not the compaction: OAR never cancels it). */
const TURN_END_COMPACTION_WAIT_MS = 10 * 60_000;

/** #136: what an agent's stated delivery hold is (`OarAgentHost.custodyHolds`, by agent id). */
interface CustodyHold {
  /** The launch the frames name: the agent's latest here. */
  launchId: string | null;
  /** The sign-in it holds (the ledger's credential key): one trial breaker per key. */
  key: ProviderLimitCredentialKey;
  /** The ledger's last statement of it (`deliveryHold` on activity frames once the ledger's wait is over). */
  diagnostic: DeliveryHoldActivityDiagnostic;
  sinceMs: number;
  /** What the last `agent:delivery:hold` frame said, to send only a change (or a restatement). */
  stated: { reason: DeliveryHoldReason; untilMs?: number; nextTrialAtMs: number } | null;
  /** #proj-runtime:#107: stated for a sign-in on probation (its record expired): the expired record. */
  probation?: CredentialInvalidRecord;
}

/** #136: a trial delivery the runtime took: acked when the sign-in shows it works, handed back held when it does not. */
interface TrialAwaiting {
  delivery: Delivery;
  takenAtMs: number;
  landed: "prompted" | "steered" | "queued";
  turnStartsAtTake: number;
  /** How the runtime took it: what its deferred `onAccepted` (a first input's) gets once the trial passed. */
  taken: InputTaken | null;
  /** A newer trial took over (this one was overdue): its pass still releases the sign-in; its failure only acks it. */
  superseded?: boolean;
}

interface HostedAgent {
  agentId: string;
  request: AgentStartRequest;
  runtimeId: string;
  driver: RuntimeDriver;
  /** True when spawned by `restartAfterEnd` (in-place local restart); never hands off to the legacy host on failure. */
  localRestart: boolean;
  committed: boolean;
  stopping: boolean;
  abort: AbortController;
  launchId: string | null;
  /** The accepted launches this start took on: its own and the ones rebound onto it before the commit. */
  launchIds: string[];
  /** The launch its launch proxies were registered for (`prepareLaunch`); null before. */
  proxyLaunch: { launchId: string | null } | null;
  /** This start's run; a later start of the agent waits for it once it was stopped. */
  finished: Promise<unknown>;
  /** The launch the process was born with (RFC 071 `spawnLaunchId`). */
  birthLaunchId: string | null;
  processInstanceId: string;
  processOpened: boolean;
  /** RFC 071: grant spent at OAR's start gate when the gate admitted this launch. */
  spentRecoveryGrant?: RecoveryGrant | null;
  /** RFC 071: set once this launch has passed OAR's start gate check. */
  pastStartGate?: boolean;
  /** RFC 071: set when OAR's start gate refused this launch (grant already spent). */
  refusedAtGate?: boolean;
  launch: OarLaunch | null;
  /**
   * OAR's answer for `launch`'s installation (`oarInstalledSessionCapabilities`),
   * read once the launch is prepared: what decides turn-end compaction and
   * whether the session summary supplies resume facts. Null before, or when
   * it could not be read (every capability off).
   */
  sessionCapabilities: SessionCapabilityDeclaration | null;
  session: Session | null;
  /** Live service tier reported by OAR (open readback or `service_tier` event), carried on activity frames. */
  serviceTier: string | null;
  serviceTierFallbackRecorded: boolean;
  pendingServiceTierFallbackDiagnostic: RuntimeDiagnosticEvent | null;
  /** Live applied reasoning effort reported by OAR (`session.effort()` or `effort` event), carried on activity frames. */
  appliedReasoningEffort: string | null;
  /** Highest record seq already folded into `session.effort()` at open; replay events <= this seq are ignored. */
  effortObservedThroughSeq: number;
  effortFallbackRecorded: boolean;
  pendingEffortFallbackDiagnostic: RuntimeDiagnosticEvent | null;
  runtimeConfig: AgentConfig | null;
  launchConfig: AgentConfig | null;
  /**
   * RFC 072 §7.2 (glimpse G0): the launch's transport directory, where its
   * context id is published, the session it planned to resume, its passive
   * AX gate, effective compaction reporting and current published context id;
   * null before the spawn is planned.
   */
  contextGeneration: { transportDir: string; resumeSessionId: string | null; passiveAx: boolean; compaction: RuntimeCompactionReporting; contextId: string | null } | null;
  /** The agent's CLI ledger (`agent-state/<id>/state.db`); undefined for an id that cannot name one. */
  agentLedgerPath: string | undefined;
  /** Glimpse layer 2: the last turn end could not take the CLI's render counts, so the next one carries them over. */
  passiveRenderTakeFailed: boolean;
  credentialReleased: boolean;
  capabilityWait: CapabilityWait | null;
  /** Deliveries the first input names while it is in flight. */
  carried: Delivery[];
  /** Messages baked into a held first input (`wakeMessage` / `resumeMessages` / `carried`) while held on a provider limit or disconnect. */
  heldFirstInputMessages: AgentMessage[];
  /** Deliveries not yet handed to the runtime, in arrival order. */
  pending: Delivery[];
  /** #136: this launch began with a stated hold of the agent's already kept (an in-place restart): no trial at once for it. */
  custodyAtStart: boolean;
  /** #136: the sign-in's trial delivery the runtime took, waiting for its verdict (its ack, or its hand-back). */
  trialAwaiting: TrialAwaiting | null;
  /** #136: renews `agent:delivery:pending` for the ack-on-take deliveries that wait (AGENT_DELIVERY_PENDING_RENEW_MS). */
  pendingRenewTimer: ReturnType<typeof setTimeout> | null;
  /**
   * Message ids and server delivery ids the runtime has taken in this launch,
   * kept longer than the server re-sends one (30 min for a held mention) and
   * bounded in number.
   */
  delivered: RecentDeliveryIds;
  unsubscribe: Unsubscribe[];
  /** #wg-ax task #3: the session's durable summary (`.raft/session-summary.json`); null before the session is observed. */
  summary: SessionSummaryRecorder | null;
  /** The session's events read into activity facts; null before the session is observed. */
  activity: OarActivityProjector | null;
  /** OAR's tool classification for this runtime; null when its observe entry didn't load. */
  classifyTool: OarToolClassifier | null;
  /** Codex only: what its native frames add to its events (legacy tool names, commentary, warnings). */
  codexActivity: CodexActivityReader | null;
  codexTraces: CodexSessionTraces | null;
  heartbeat: ReturnType<typeof setInterval> | null;
  /**
   * The last published activity. `credentialHold` (reconciler step 4b) is set
   * only while it is the idle status showing the held notice, so every frame
   * that re-states it (heartbeat, probe reply, diagnostic, released turn)
   * carries the reason too. So is `raftCredentialHold` (#proj-o11y:#47),
   * while it is the idle status saying its Raft credential is refused.
   */
  last: { activityKind: AgentActivityKind; detail: string; detailKind: AgentActivityDetailKind; credentialHold?: CredentialHoldActivityDiagnostic; raftCredentialHold?: RaftCredentialHoldActivityDiagnostic; runtimeError?: RuntimeErrorActivityDiagnostic; observedAtMs?: number };
  flushing: boolean;
  flushAgain: boolean;
  /**
   * How many held messages still go one at a time: the runtime refused them
   * together as one input too long (OAR `input_too_large`, a batch or a
   * first input), so only a message too long on its own is refused. Later
   * messages batch again once they are through.
   */
  deliverSingly: number;
  turn: {
    textEvents: number;
    toolCalls: number;
    runtimeErrors: number;
    thinkingEvents: number;
    deferredAntigravityWarningModelOutput?: boolean;
    antigravityDeferredText?: string;
    antigravityModelConfirmed?: boolean;
  };
  /**
   * #wg-ax:#3 D1/D2, a launch that steers (`busyDelivery: "now"`): while the
   * turn compacts, reconnects to the provider (`retry`, #proj-runtime:#162),
   * or codex reviews, a delivery is held, as the legacy host holds it; a steer
   * the runtime refused stays held and is tried again at the next tool start,
   * at most STEER_REFUSALS_PER_TURN times a turn, then at the turn end.
   */
  steerHold: { compacting: boolean; refusals: number; reconnecting: boolean };
  /**
   * Task #triage:#399: a pure inbox notice landed in the session and the
   * agent has not read since (outstandingNoticeHold.ts): busy notices wait in
   * `pending` until it reads, the turn ends or a compaction ends; a new
   * @mention or DM breaks through.
   */
  noticeHold: OutstandingNoticeHold;
  /**
   * Focus (docs/contracts/agent-focus.md): focused bodies a write that opened
   * a turn carried (an idle prompt, the first input), each with the session
   * that took the write. Reported as `agent:model-seen` at that session's
   * next model output; dropped, unreported, when the turn ends without any or
   * the session changes. A refused write adds nothing.
   */
  pendingModelSeen: { sessionId: string; message: AgentMessage; afterTurnStart: number | null }[];
  /**
   * Focus: the seqs reported as seen (`reportModelSeen`), by the target the
   * agent names in a send (canonicalVisibleTarget). The agent's proxy adds
   * them to its sends as `seenExactSeqs`: the report alone cannot move the
   * Server's read position within the settle window, so a reply sent at once
   * would be held for the message it answers. They speak for the model's
   * current context only: forgotten when the session changes and when a
   * compaction starts.
   */
  seenSeqsByTarget: Map<string, Set<number>>;
  /**
   * #proj-raft-computer:#206: task-write unread-check ledger for this launch
   * (visible reads, held-write 10-minute spans from #18989, conversation id
   * aliases, and whole-preview / thread-context / focus deliveries).
   */
  visibleDelivery: AgentVisibleDeliveryLedger;
  /**
   * Focus: the steers the runtime accepted that carried focused bodies, by
   * input id. An accept only puts the input in the running turn's buffer:
   * the model reads it with its next request, which follows the end of the
   * tool calls open at the accept. So its bodies are reported at the first
   * model output after the last of those ends (`stepPassed`), or when that
   * turn ends `completed`, whichever comes first, and never when
   * the runtime reports the input dropped (`input_dropped`), which hands the
   * whole input back (`onInputDropped`). After a turn that did not complete
   * (`turnEnded`) an entry is kept, unreportable, until the next turn end, so
   * a drop reported just after the turn end still finds its deliveries.
   */
  steeredFocusBodies: { inputId: string; sessionId: string; bodies: AgentMessage[]; deliveries: Delivery[]; turnEnded: boolean; stepPassed: boolean }[];
  /** Turn starts seen in this launch (`InputTaken.turnStartsBefore`): the number of the turn that is open, or that ended last. */
  turnStarts: number;
  /** Turn ends seen in this launch (`InputTaken.turnEndsBefore`). */
  turnEnds: number;
  /**
   * #proj-runtime:#54 phase 3: native compaction at a turn end past the size
   * threshold (turnEndCompaction.ts). While one is in flight, deliveries are
   * held here and handed over when it settles.
   */
  turnEndCompaction: { arming: TurnEndCompactionArming; inFlight: { startedAtMs: number; heldSinceMs: number | null } | null; lastSkipKey: string | null };
  catchupBatch: { launchId: string; batchId: string; renderedRows: number } | null;
  shownUnreadTargets: string[];
  /**
   * #wg-ax:#3: prior session id retired by wake-recycle on this launch, held
   * until real model/turn progress (`commitFreshSession`). While set, the new
   * session is not reported to the server and any failure/exit before progress
   * falls back to resuming this prior session without re-recycling.
   */
  recycledFromSessionId: string | null;
  /**
   * #proj-runtime:#93: true for any freshly opened session (`!launch.options.resume`)
   * until it produces real model/turn progress (`commitFreshSession`). While true,
   * the session is not reported (`agent:session`) or persisted as resumable
   * (`lastSessions`, `sessionSpecs`, `sessionSummaries`), so a session that never
   * ran a turn (e.g. held for a provider limit or failing turn 1 with zero model
   * output) is never later resumed into `SessionNotFoundError`.
   */
  freshSessionAwaitingProgress: boolean;
  turnEndedReported: boolean;
  runtimeReadySent: boolean;
  processExitedSent: boolean;
  /** When the running (or last) turn started (`turn_started`), on OAR's clock; null before the first. */
  turnStartedAtMs: number | null;
  /**
   * #proj-runtime:#162: last real turn progress timestamp (`event.receivedAt`,
   * same clock as OAR's `status.lastEventAt`). Updated on actual model/tool/
   * compaction/task progress, NOT on provider `retry` reconnect loops or
   * accepted steers, so neither can endlessly reset the stall clock.
   */
  lastTurnProgressAtMs: number | null;
  /** True once a non-progress event (`retry` or accepted steer) has bumped `status.lastEventAt` past `lastTurnProgressAtMs`. */
  nonProgressEventSinceProgress: boolean;
  /**
   * #proj-raft-computer:#46: the agent's credential is at a provider limit and
   * held deliveries (the first input of a start included) wait for it to end
   * (`handOff`). The timer ends the wait at `untilMs`; a release ends it
   * early (`onProviderLimitChange`).
   */
  providerLimitWait: { untilMs: number; timer: ReturnType<typeof setTimeout> } | null;
  /** #proj-runtime:#98: periodic account-usage re-check while messages wait on a long `quota_exhausted` hold. */
  providerLimitRecheckTimer: ReturnType<typeof setTimeout> | null;
  /**
   * Reconciler step 4a: what the agent shows of the invalid credential
   * holding it, its own error or the held notice (`credentialInvalidHeldNotice`).
   */
  credentialInvalidVisibility: CredentialInvalidVisibility | null;
  /**
   * Reconciler step 6: the server features this agent should run with, the
   * latest `server:features` answer applied since its start (null: none; its
   * start's own values then stand). Its session started on its launch's
   * `runtimeConfig`; the two differ is the drift (`reconcileSpec`).
   */
  serverFeatures: AgentServerFeatures | null;
  /**
   * Reconciler step 7: the runtime spec its session started with (of its
   * launch's `runtimeConfig`; runtimeSpec.ts, in memory only); null before
   * the launch is planned. Its request's config, which a rebind replaces,
   * holds the one it should run with: the two differ is the drift (`reconcileSpec`).
   */
  startedSpec: RuntimeSpecSnapshot | null;
  /** Task #113: the Codex access mode its launch runs under (codexThreadAccess.ts); undefined before it is planned or for another runtime. */
  codexLaunchMode?: CodexLaunchMode;
  /**
   * Reconciler step 15: the provider account its launch signed in as
   * (credentialSource.ts; a digest, in memory only); null before the launch
   * is planned or when its runtime's account is not read.
   */
  credentialAccount: CredentialAccount | null;
  /** Reconciler step 15: its released credential now signs in as another (or an unreadable) account: a drift. */
  credentialAccountChanged: boolean;
  /**
   * Worker v1: when this session's config-change spec restart first became
   * pending (`reconcileSpec`); null while none is. Its wait for live Workers
   * is measured from here (`SPEC_RESTART_WORKERS_CAP_MS`).
   */
  specRestartPendingSinceMs: number | null;
  /**
   * Reconciler step 11: a pushed config naming another runtime than this
   * launch's, which arrived before the launch was planned (its driver is
   * fixed at the start). The request takes it once the launch is planned;
   * the drift then ends the session once idle.
   */
  pushAfterPlan: AgentConfig | null;
  /**
   * Reconciler step 9: the root agent's tool calls of the running turn that
   * started (`tool_call_started`) and have not ended (`tool_call_ended`);
   * cleared at each turn end/exit, in insertion order so the first entry is the
   * oldest open call (used by `sideAsk` status). OAR has no tool diagnostic
   * snapshots, so an open one is never proven idle (`reconcileHealth`).
   */
  openToolCalls: Map<string, { name: string; startedAtMs: number }>;
  /**
   * #proj-runtime:#87: root tool calls that outlive a turn — those still open
   * without `tool_call_ended` when a `completed` (or non-process-killing
   * `aborted`) turn ends (e.g. Antigravity backgrounded `run_command` or Codex
   * background terminals), plus root tool calls started outside any OAR turn
   * (OAR #953). Held until `tool_call_ended` / `exited`, capped by
   * BACKGROUND_TASK_SILENT_MS so a runtime that drops a late completion (agy
   * 1.5.9) never blocks idle forever.
   */
  postTurnOpenTools: Map<string, { name: string; startedAtMs: number; handedOffAtMs: number }>;
  /** #proj-runtime:#42: the sub-agents and background tasks this launch has running. */
  taskRows: OarTaskRows;
  /**
   * #proj-runtime:#41, a runtime that only queues sub-agent results for its
   * next turn (`needsWakeAfterSubagents`, Codex): a sub-agent ended on its own
   * after the main turn ended and no turn has ended since (`resultUnread`),
   * and whether the last main turn was aborted (`lastTurnAborted`).
   */
  subagentWake: { resultUnread: boolean; lastTurnAborted: boolean };
  /**
   * Reconciler step 9: decides the agent again at the moment its held
   * deliveries would cross the stall threshold (`armStallDeadline`). One per
   * launch; it decides nothing itself.
   */
  stallDeadline: ReturnType<typeof setTimeout> | null;
  /**
   * #proj-raft-computer:#183 step 3: `turnStarts` count of the turn the open
   * tool cap already stopped, so the cap stops any turn at most once.
   */
  openToolCapStoppedTurn: number | null;
  /**
   * #proj-raft-computer:#183 step 3: bounded grace timer after `session.abort()`
   * was accepted for an open-tool-cap interrupt; if the turn does not reach
   * `turn_ended` before it expires, the host replaces the session resuming its
   * session id.
   */
  openToolCapAbortGrace: {
    timer: ReturnType<typeof setTimeout>;
    toolName: string;
    silentMs: number;
    queuedCount: number;
    notice: AxSurfaceText;
  } | null;
  /**
   * Reconciler step 10b, the exit's facts (`exitFacts`): when the session
   * was opened (OAR's clock; null before), for the uptime.
   */
  openedAtMs: number | null;
  /**
   * #proj-raft-computer:#151: where this start's launch time went, for
   * `daemon.agent.oar.started` / `.fallback` (`launchTimingAttrs`). Kept apart
   * from `openedAtMs`, which an open retry resets. Each start gets a new
   * HostedAgent, so one start's values never reach the next.
   */
  launchTiming: OarLaunchTiming;
  /**
   * #proj-raft-computer:#151: the steps OAR reported (`telemetry.onOpenStep`)
   * for this start's first and latest `runtime.session()` call, for
   * `daemon.agent.oar.started` / `.fallback` (`oarOpenSteps.ts`). A start
   * retried as a fresh session begins with the failed call of the start it
   * replaces as `first`.
   */
  openSteps: OpenStepCalls;
  /**
   * #proj-raft-computer:#151: this start's arm of the Antigravity list timeout
   * trial (`oar_antigravity_list_timeout_trial_v0`), set when an Antigravity
   * resume opens with the flag on (kept by a start that retries it as a fresh
   * session); null otherwise. Traced as `list_timeout_cohort`.
   */
  listTimeoutCohort: ListTimeoutCohort | null;
  /**
   * #proj-runtime:#63: when this host last saw an event from the session (its
   * own clock; null before any). The idle process stop counts idle time from
   * the later of this and the session summary's last activity, so a summary
   * whose clock is behind (or a record with no time) never makes a live
   * session look an hour idle.
   */
  lastEventAtMs: number | null;
  /** The session produced model output (text, reasoning, a tool start). */
  modelOutput: boolean;
  /** A turn runs (`turn_started` .. `turn_ended`). */
  turnOpen: boolean;
  /** A turn the runtime opened itself runs (root `turn_active` .. `turn_ended` or exit): its output is the turn's, not outside one. */
  nativeRunOpen: boolean;
  /** The last turn was cut by the process's end (failed `runtime_exited`, or aborted with no abort asked). */
  turnCutByExit: boolean;
  /** This host asked OAR to abort the running turn (a person's turn interrupt). */
  abortRequested: boolean;
  /** That abort ended a turn silent past `silentTurnEndMs` (task #triage:#496): its end shows why, not Idle. */
  silentTurnEnding: boolean;
  /** Host-initiated abort facts folded from OAR's record stream by `turn_ended` seq (#oar-raft:#45). */
  turnAborts: OarTurnAbortTracker | null;
  /** Closing `usage.tokens` emitted after `turn_ended` in the same root frame record, keyed by `seq` (#proj-runtime:#86). */
  trailingTurnUsage: Map<number, OarTokenTotals>;
  /**
   * The last turn failed and no turn started since (the legacy host's live
   * runtime error, cleared by the next delivery): OAR's class and the
   * runtime's words. A `runtime_exited` failure is the exit itself, never this.
   */
  lastFailure: { failure: FailureClass; reason: string } | null;
  /** #proj-runtime:#139: conversation targets (UUIDs only) woken by the active turn. */
  activeTurnFailedTurnTargets: FailedTurnTarget[];
  /** #proj-runtime:#139: targets carried from a superseded pending auto-rewake into the next turn. */
  carriedSupersededFailedTurnTargets: FailedTurnTarget[];
  /** #proj-runtime:#139: manual Retry queued while waiting for session commit on a freshly started OAR agent. */
  pendingFailedTurnRetry: AgentRetryTurnFrame | null;
  /** #proj-runtime:#139: true when the active turn started or steered a manual retry (not in pending inbox, so not redelivered on auto-restart). */
  currentTurnHasManualRetry: boolean;
  /** #proj-runtime:#139: true when `carriedSupersededFailedTurnTargets` includes targets from a queued manual retry. */
  carriedManualRetryTargets: boolean;
  /** #triage:#744 (item 3): true when the active turn was triggered by the single zero-progress transient auto-rewake. */
  currentTurnIsAutoRewake: boolean;
  /** Raw input text that started the current idle turn (used for single auto-rewake if bounded). */
  currentTurnInputText: string | null;
  /** Pending single auto-rewake timer after a zero-progress transient turn failure. */
  zeroProgressTransientRewake: {
    timer: ReturnType<typeof setTimeout>;
    reason: ZeroProgressTransientRewakeReason;
    dueAtMs: number;
    pendingFailedTurnNotice?: {
      targets: FailedTurnTarget[];
      partialOutput: boolean;
      error: {
        errorClass: string | null;
        rawMessage: string;
        providerLimitKind: FailedTurnProviderLimitKind | null;
        providerLimitUntilMs: number | null;
        credentialInvalid: boolean;
      };
    } | null;
  } | null;
  /** Deferred auto-rewake captured if onTurnEnded fired before handOff's session.prompt settled. */
  deferredZeroProgressTransientRewake: {
    reason: ZeroProgressTransientRewakeReason;
    inputText: string | null;
    pendingFailedTurnNotice?: {
      targets: FailedTurnTarget[];
      partialOutput: boolean;
      error: {
        errorClass: string | null;
        rawMessage: string;
        providerLimitKind: FailedTurnProviderLimitKind | null;
        providerLimitUntilMs: number | null;
        credentialInvalid: boolean;
      };
    } | null;
  } | null;
  /** A restart after an exit (step 10b): the launch waits until then (the crash streak's backoff, a provider limit's wait); null: no wait. */
  startNotBeforeMs: number | null;
  /** That wait: a provider limit's (a release of the limit ends it early), and how to end it while it runs. */
  startWait: { untilLimitReleased: boolean; end: (() => void) | null } | null;
  /** Reconciler step 13: the launch went past the point a drain holds starts at; it is spawning (a drain waits for it). */
  pastDrainHold: boolean;
  /** The running turn's `daemon.runtime.turn` span (oarTurnTrace.ts). */
  turnTrace: OarTurnTrace;
  /** What the input handed over last starts: the span of the turn it begins (`turn_started`) takes it. */
  nextTurn: OarTurnStart | null;
  /**
   * #oar-raft:#10: the Cursor CLI session this launch left behind for a new
   * SDK session, reported once the session is open (`commit`): a start
   * handed back before then still resumes it on the driver.
   */
  migratedFromSessionId?: string;
  /** #oar-raft:#10: an Activity Log row this start shows once its session is open (a Cursor SDK session that could not be resumed). */
  sessionNotice?: TrajectoryEntry;
  /**
   * #proj-raft-computer:#151: notice prepended to the first turn's prompt of a
   * replacement session (for example, when the previous Codex thread remained
   * locked by another process) so the agent knows prior session context was not
   * carried over.
   */
  sessionSwitchPromptNotice?: AxSurfaceText;
  /** #proj-raft-computer:#151: set when Codex `in_use` retries exhausted the backoff schedule on this launch. */
  codexInUseExhausted?: { sessionId: string; attempts: number; totalBackoffMs: number };
  /**
   * Task #triage:#657: the Activity Log row of a start that recycled (cold or
   * warm) with the Server's `wake_recycle_activity_entry` on, shown once, at
   * the start of the first turn the fresh session opens (before its "Message
   * received").
   */
  wakeRecycleNotice?: TrajectoryEntry;
}

class LaunchStopped extends Error {}

/** At most this many of the runtime's models are named in a model-gone start failure. */
const MODEL_GONE_LISTED_MAX = 12;

/**
 * What an OAR `ModelConfirmationError` says about the runtime's model catalog
 * (#proj-raft-computer:#151): `absent` (no `catalogSelectorIds`), `empty` (`[]`),
 * `names_model` (it lists the requested model, exactly or as the base of an id
 * that names its level: "gemini-4-hydrogen-xhigh" is "gemini-4-hydrogen"'s),
 * or `excludes_model`.
 */
export type ModelCatalogState = "absent" | "empty" | "names_model" | "excludes_model";

/**
 * The one reader of a `ModelConfirmationError`'s catalog, for the model-gone
 * failure and the fallback trace alike. Null for any other error, or when
 * neither the error nor the launch names the requested model and the catalog
 * is not empty.
 */
function readModelCatalog(
  model: string | undefined,
  error: unknown,
): { state: "names_model" | "excludes_model"; requested: string; offered: string[] } | { state: "absent" | "empty" } | null {
  if (errorName(error) !== "ModelConfirmationError") return null;
  const details = error as { requested?: unknown; catalogSelectorIds?: unknown };
  if (!Array.isArray(details.catalogSelectorIds)) return { state: "absent" };
  const offered = details.catalogSelectorIds.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 128);
  if (offered.length === 0) return { state: "empty" };
  const requested = typeof details.requested === "string" && details.requested ? details.requested : model;
  if (!requested) return null;
  const named = offered.some((id) => requested === id || requested.startsWith(`${id}-`));
  return { state: named ? "names_model" : "excludes_model", requested, offered };
}

/** #proj-raft-computer:#151: what one start's launch measured (`HostedAgent.launchTiming`). */
interface OarLaunchTiming {
  /** ms awaited in the crash-restart backoff and the drain hold, summed; null when neither ran. */
  waitMs: number | null;
  /** ms awaited in `prepareLaunch` (the runtime's installation probe, e.g. Antigravity's `agy --help` / `--version`); null when it did not run. */
  prepareMs: number | null;
  /** When the first OAR open attempt began; a retry does not move it. Null before. */
  openFirstAttemptAtMs: number | null;
  /** When the open loop ended, opened or thrown. Null before. */
  openEndedAtMs: number | null;
  /** OAR open attempts (retries included). */
  openAttempts: number;
}

/**
 * #proj-raft-computer:#151: what a start retried as a fresh session
 * (`startAfterResumeSessionNotFound`, `startAfterResumeElsewhere`, the Codex
 * provider-mismatch and in-use restarts) carries from the start it replaces:
 * that start's first failed open call, so a fallback of the retry still
 * shows it (`first_open_*`), and its list timeout trial arm.
 */
interface PriorOpen {
  steps: OpenStepCall | null;
  listTimeoutCohort: ListTimeoutCohort | null;
}

function priorOpenOf(agent: HostedAgent): PriorOpen {
  return { steps: agent.openSteps.first, listTimeoutCohort: agent.listTimeoutCohort };
}

/**
 * #proj-raft-computer:#151: the launch time split on `daemon.agent.oar.started`
 * and `daemon.agent.oar.fallback`, from what was measured only:
 * - `pre_open_ms`: the start to the first OAR open attempt. A start that ended
 *   before any open attempt (a hand-back or failure before it) spent all its
 *   time before open: the start to `nowMs`.
 * - `open_ms` / `open_attempts`: the first open attempt to the end of the open
 *   loop, every retry and its backoff included; only once open began. A
 *   launch with an `openGate` (OpenCode's one-open-at-a-time queue) has its
 *   wait in that queue here too.
 * - `wait_ms` / `prepare_ms`: parts of `pre_open_ms` (backoff + drain hold,
 *   `prepareLaunch`); only when the step ran.
 * `launch_ms` - `pre_open_ms` - `open_ms` is what ran after open.
 */
function launchTimingAttrs(timing: OarLaunchTiming, startedAtMs: number, nowMs: number): {
  pre_open_ms: number;
  open_ms?: number;
  open_attempts?: number;
  wait_ms?: number;
  prepare_ms?: number;
} {
  const opened = timing.openFirstAttemptAtMs;
  return {
    pre_open_ms: (opened ?? nowMs) - startedAtMs,
    ...(opened !== null && timing.openEndedAtMs !== null
      ? { open_ms: timing.openEndedAtMs - opened, open_attempts: timing.openAttempts }
      : {}),
    ...(timing.waitMs !== null ? { wait_ms: timing.waitMs } : {}),
    ...(timing.prepareMs !== null ? { prepare_ms: timing.prepareMs } : {}),
  };
}

/**
 * The closed `model_catalog_state` field for `daemon.agent.oar.fallback`
 * (#proj-raft-computer:#151): which catalog case a ModelConfirmationError was,
 * never the model ids themselves. Empty for any other error.
 */
export function modelCatalogTraceAttrs(model: string | undefined, error: unknown): { model_catalog_state?: ModelCatalogState } {
  const catalog = readModelCatalog(model, error);
  return catalog ? { model_catalog_state: catalog.state } : {};
}

/**
 * #oar-raft:#25, #oar-raft:#50 (D8), #proj-runtime:#109: the start failure's
 * sentence when an OAR session opened but the runtime did not confirm the
 * agent's model because the model is absent from a non-empty catalog it read
 * (OAR `ModelConfirmationError` with non-empty `catalogSelectorIds` not naming
 * the requested model — e.g. Antigravity or Qoder when a model left the
 * account or was renamed), else null. It names the models the runtime offers,
 * so the person can pick one in the agent's settings. Without a catalog (e.g.
 * Codex keeping its own model, which omits `catalogSelectorIds`), with an
 * empty catalog (`[]`: the CLI listed no models at all — signed out, network
 * issue, or an older CLI build without ACP model config — which is no evidence
 * the model itself was removed), or with one that still names the model (a
 * setting the runtime did not take in time: OAR says the error alone is no
 * evidence the model is unavailable), it is null and the start falls back as
 * before.
 */
export function modelConfirmationFailure(runtimeId: string, model: string | undefined, error: unknown): string | null {
  const catalog = readModelCatalog(model, error);
  if (catalog?.state !== "excludes_model") return null;
  const { requested, offered } = catalog;
  const label = runtimeDisplayName(runtimeId);
  const listed = offered.slice(0, MODEL_GONE_LISTED_MAX).join(", ");
  return `${label} on this Computer no longer offers the model "${requested.slice(0, 128)}". Choose another model in the agent's settings. Available: ${listed}${offered.length > MODEL_GONE_LISTED_MAX ? ", …" : ""}.`;
}

/**
 * #wg-runtime-form:#27: Codex did not run the thread at the named fast tier
 * the agent asks for (`ultrafast`; OAR refuses an open whose reported tier
 * differs). The legacy driver would send the same tier without checking it,
 * so the start fails here, saying which speed to change. Null for the primary
 * tier and every other failure (they hand back as before).
 */
export function serviceTierConfirmationFailure(runtimeId: string, serviceTier: string | undefined, error: unknown): string | null {
  if (runtimeId !== "codex" || !serviceTier || serviceTier === CODEX_OAR_SERVICE_TIER.fast || serviceTier === CODEX_OAR_SERVICE_TIER.standard) return null;
  if (oarOpenFailureClass(error) !== "settings_not_confirmed" || !/serviceTier/i.test(errorMessage(error))) return null;
  return `Codex on this Computer did not start at the chosen speed (${serviceTier.slice(0, 32)}); this account may not offer it for this model. Choose another speed, or turn off fast mode, in the agent's settings.`;
}

export interface CodexResumeProviderMismatch {
  reason: "provider_mismatch" | "provider_not_configured" | "provider_policy_conflict";
  sessionProvider?: string;
  currentProvider?: string;
}

const CODEX_PROVIDER_ID_PATTERN = "[A-Za-z0-9._-]{1,64}";
const CODEX_PROVIDER_MISMATCH_RE = new RegExp(
  `This chat uses (${CODEX_PROVIDER_ID_PATTERN}), but (?:your current provider is|Codex now uses) (${CODEX_PROVIDER_ID_PATTERN})(?=[.,](?:\\s|$)|$)`,
);
const CODEX_PROVIDER_NOT_CONFIGURED_RE = new RegExp(
  `This chat uses model provider (${CODEX_PROVIDER_ID_PATTERN}), which is no longer configured(?=[.,](?:\\s|$)|$)`,
);
const CODEX_PROVIDER_POLICY_CONFLICT_RE = new RegExp(
  `This chat uses model provider (${CODEX_PROVIDER_ID_PATTERN}), but your organization requires (${CODEX_PROVIDER_ID_PATTERN})(?=[.,](?:\\s|$)|$)`,
);

/**
 * #wg-ax:#3: detect Codex `thread/resume` refusals caused by the host's Codex
 * model provider changing since the session was created (Codex
 * `ModelProviderError`: `ModelProviderMismatch`, `ModelProviderNotConfigured`,
 * `ModelProviderPolicyConflict`, via message text or JSON-RPC `native.data.type`).
 */
export function parseCodexResumeProviderMismatch(error: unknown): CodexResumeProviderMismatch | null {
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  let fallbackType: CodexResumeProviderMismatch["reason"] | null = null;

  for (let steps = 0; queue.length > 0 && steps < 16; steps += 1) {
    const current = queue.shift();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);

    const record = current as Record<string, unknown>;
    if (typeof record.method === "string" && record.method !== "thread/resume") continue;
    const message = typeof record.message === "string" ? record.message : null;
    if (message) {
      const mismatch = CODEX_PROVIDER_MISMATCH_RE.exec(message);
      if (mismatch) {
        return { reason: "provider_mismatch", sessionProvider: mismatch[1], currentProvider: mismatch[2] };
      }
      const notConfigured = CODEX_PROVIDER_NOT_CONFIGURED_RE.exec(message);
      if (notConfigured) {
        return { reason: "provider_not_configured", sessionProvider: notConfigured[1] };
      }
      const policyConflict = CODEX_PROVIDER_POLICY_CONFLICT_RE.exec(message);
      if (policyConflict) {
        return { reason: "provider_policy_conflict", sessionProvider: policyConflict[1], currentProvider: policyConflict[2] };
      }
    }

    const data = record.data;
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const dataType = (data as Record<string, unknown>).type;
      if (dataType === "modelProviderMismatch") fallbackType = "provider_mismatch";
      else if (dataType === "modelProviderNotConfigured") fallbackType = "provider_not_configured";
      else if (dataType === "modelProviderPolicyConflict") fallbackType = "provider_policy_conflict";
    }

    if ("cause" in record && record.cause) queue.push(record.cause);
    if ("native" in record && record.native) queue.push(record.native);
  }

  return fallbackType ? { reason: fallbackType } : null;
}

/** Human-visible Activity Log notice explaining why Codex started a fresh session. */
export function codexResumeProviderMismatchNotice(mismatch: CodexResumeProviderMismatch): string {
  if (mismatch.reason === "provider_not_configured" && mismatch.sessionProvider) {
    return `Codex's model provider for the previous session (${mismatch.sessionProvider}) is no longer configured on this machine, so the previous Codex session could not be resumed. Started a new Codex session; earlier runtime context may not be restored, while memory and Raft history are unchanged.`;
  }
  if (mismatch.reason === "provider_policy_conflict" && mismatch.sessionProvider && mismatch.currentProvider) {
    return `The previous Codex session used model provider ${mismatch.sessionProvider}, which is not allowed under this machine's configured provider (${mismatch.currentProvider}), so it could not be resumed. Started a new Codex session; earlier runtime context may not be restored, while memory and Raft history are unchanged.`;
  }
  if (mismatch.sessionProvider && mismatch.currentProvider) {
    return `Codex's model provider on this machine changed (${mismatch.sessionProvider} → ${mismatch.currentProvider}), so the previous Codex session could not be resumed. Started a new Codex session; earlier runtime context may not be restored, while memory and Raft history are unchanged.`;
  }
  return "Codex's model provider on this machine changed, so the previous Codex session could not be resumed. Started a new Codex session; earlier runtime context may not be restored, while memory and Raft history are unchanged.";
}

/** A start the OAR host hands back to the legacy host; `reason` is traced. */
class HandBack extends Error {
  /**
   * #oar-raft:#10: the start must not reach the legacy host, which would drop
   * the agent's session (a Cursor SDK session the Cursor CLI cannot resume):
   * the router fails it with this sentence instead, and the next start tries
   * OAR again.
   */
  readonly failHere?: string;
  readonly failHereReason?: SpawnFailureReason;
  constructor(readonly reason: string, readonly refusal?: StartRefusalDecision, options?: { cause?: unknown; failHere?: string; failHereReason?: SpawnFailureReason }) {
    super(reason, options);
    if (options?.failHere) this.failHere = options.failHere;
    if (options?.failHereReason) this.failHereReason = options.failHereReason;
  }
}

/** The legacy host's `sameWakeMessage`: one message by id, or the same object. */
function sameWakeMessage(left: AgentMessage | undefined, right: AgentMessage): boolean {
  if (!left) return false;
  if (left.message_id && right.message_id) return left.message_id === right.message_id;
  return left === right;
}

function isRunnerCredentialAgentMissing(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== "RunnerCredentialMintError") return false;
  const record = error as unknown as { status?: unknown; code?: unknown };
  return record.status === 404 && record.code === "agent_missing";
}

function errorName(error: unknown): string {
  if (error instanceof Error) return error.name && error.name !== "Error" ? error.name : "Error";
  return typeof error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * task #1328: why an OAR session failed to open, as a closed class. The
 * reason names only the error class (nearly always `Error`), and the raw
 * error text is never emitted unredacted (only scrubbed/bounded excerpts via
 * `buildRuntimeErrorDiagnosticEnvelope`). A closed class lets problem reports
 * aggregate model mismatches vs missing CLIs without parsing text.
 */
export const OAR_OPEN_FAILURE_CLASSES = [
  "model_not_confirmed",
  "settings_not_confirmed",
  "runtime_not_found",
  "permission_denied",
  "auth_failed",
  "timeout",
  "network",
  "unknown",
] as const;
export type OarOpenFailureClass = typeof OAR_OPEN_FAILURE_CLASSES[number];

export function oarOpenFailureClass(cause: unknown): OarOpenFailureClass {
  if (!(cause instanceof Error)) return "unknown";
  const code = (cause as { code?: unknown }).code;
  const text = `${typeof code === "string" ? code : ""} ${cause.message}`;
  // qoder 1.1.82+ (OAR 0.87.1): a selector that is not one catalog `value`, or
  // whose display name is not unique, is refused at open.
  if (/did not confirm model|kept model .* although|model catalog did not (?:contain requested selector|provide a resolved name)/i.test(text)) return "model_not_confirmed";
  // codex / claude: the session came back with another service tier, fast mode, effort or workspace roots than asked.
  if (/reports (?:serviceTier|fast_mode_state) .* although|(?:effort|reasoningEffort) .*although|effort .* cannot be confirmed|did not confirm the requested additionalDirectories/i.test(text)) return "settings_not_confirmed";
  // ACP effort (grok `reasoning_effort`, kimi `thinking`): a level the model
  // does not offer is refused `-32602 Invalid params` (OAR shared/acp/effort.ts
  // wraps every failure of that call as "... was refused: <error>", so only
  // the invalid-params answer is a setting; a timeout or exit falls through).
  if (/set_config_option \S+=\S+ was refused: Invalid params/i.test(text)) return "settings_not_confirmed";
  // #raft-feature-flag:#41: ENOENT from filesystem setup (e.g. `mkdtemp` under a
  // missing custom TMPDIR) is not a missing runtime executable.
  const fsSyscallPattern = /^(?:mkdtemp|mkdir|open|scandir|readdir|copyfile|unlink|rmdir|rename)$/i;
  const syscall = (cause as { syscall?: unknown }).syscall;
  const nestedCause = (cause as { cause?: unknown }).cause;
  const nestedSyscall = nestedCause && typeof nestedCause === "object" ? (nestedCause as { syscall?: unknown }).syscall : undefined;
  const fsSetupEnoent = (typeof syscall === "string" && fsSyscallPattern.test(syscall))
    || (typeof nestedSyscall === "string" && fsSyscallPattern.test(nestedSyscall))
    || /no such file or directory,\s*(?:mkdtemp|mkdir|open|scandir|readdir|copyfile|unlink|rmdir|rename)\b/i.test(text);
  if ((/\bENOENT\b/i.test(text) && !fsSetupEnoent) || /command not found|not installed/i.test(text)) return "runtime_not_found";
  if (/\bEACCES\b|\bEPERM\b|permission denied/i.test(text)) return "permission_denied";
  if (/\b(401|403)\b|unauthori[sz]ed|not logged in|log ?in required|authenticat/i.test(text)) return "auth_failed";
  if (/\bETIMEDOUT\b|timed? ?out/i.test(text)) return "timeout";
  if (/\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN)\b/i.test(text)) return "network";
  return "unknown";
}

/**
 * Which option an OAR `UnsupportedOptionError` refused (`option`), and for a
 * `ResumeCwdError` why the saved directory couldn't be confirmed (`reason`:
 * `other_cwd`, `not_listed`, `cwd_unreported`, `listing_unavailable`), so a
 * fallback says which setting sent the agent to the legacy host.
 */
export function refusedOptionFields(cause: unknown): { refused_option?: string; resume_cwd_reason?: string } {
  // ResumeCwdError keeps its base class's name on purpose (OAR contracts).
  if (!(cause instanceof Error) || cause.name !== "UnsupportedOptionError") return {};
  const { option, reason } = cause as { option?: unknown; reason?: unknown };
  return {
    ...(typeof option === "string" ? { refused_option: option.slice(0, 64) } : {}),
    ...(typeof reason === "string" ? { resume_cwd_reason: reason.slice(0, 64) } : {}),
  };
}

/**
 * The OAR failure class the legacy text classifier reads in a failure's
 * reason (runtimeErrorDiagnostics), for a failure OAR left `unknown`; null
 * when the text says nothing terminal either (it stays a failed turn).
 */
export function failureFromDiagnostic(diagnostic: RuntimeErrorActivityDiagnostic): FailureClass | null {
  // A plan without the model is action required, not a failure class (onFailedTurn).
  if (diagnostic.requiredAction === "user_reauth") return "auth";
  if (diagnostic.errorClass === "BillingError") return "billing";
  if (diagnostic.errorClass === "InputTooLargeError") return "input_too_large";
  return null;
}

/**
 * The closed Raft activity/trace error class for an OAR typed failure class
 * (#proj-runtime:#158). Keeps OAR's structured classification (e.g. `quota` ->
 * `RateLimitError` / `rate_limited`) from collapsing to `RuntimeError` /
 * `unclassified_runtime_error` when the provider wording omits legacy regex
 * tokens such as `"rate limit"` or HTTP status codes.
 */
export function errorClassFromOarFailure(failure: FailureClass): RuntimeErrorClass | undefined {
  switch (failure) {
    case "auth": return "AuthError";
    case "quota":
    case "rate_limited": return "RateLimitError";
    case "billing": return "BillingError";
    case "model_unavailable": return "ModelConfigError";
    case "input_too_large": return "InputTooLargeError";
    case "overloaded":
    case "provider": return "ProviderServerError";
    case "invalid_request": return "ProviderApiError";
    default: return undefined;
  }
}

/**
 * A failed turn's class: OAR's, or (#wg-ax:#3 A8) for a failure OAR could not
 * classify (codex reports an expired login or a used-up plan as `unknown`)
 * read from its text, as the legacy host reads every runtime error.
 */
export function classifiedFailure(outcome: Extract<TurnOutcome, { kind: "failed" }>): { diagnostic: RuntimeErrorActivityDiagnostic; fromText: FailureClass | null; failure: FailureClass } {
  const textDiagnostic = buildRuntimeErrorActivityDiagnostic(outcome.reason);
  const fromText = outcome.failure === "unknown" ? failureFromDiagnostic(textDiagnostic) : null;
  const failure = fromText ?? outcome.failure;
  const typedClass = errorClassFromOarFailure(outcome.failure)
    ?? (outcome.failure === "unknown" && textDiagnostic.errorClass === "RuntimeError" && isRuntimeUsageLimitText(outcome.reason)
      ? "RateLimitError"
      : undefined);
  // Preserve model-specific plan-access refusals (`user_model_access`) over
  // OAR `quota`/`billing`/`rate_limited` (#proj-runtime:#152, #352), preserve
  // `BillingError` over `quota`, and keep a more specific text class (e.g.
  // `TimeoutError` / `ProviderConnectionError` / `ProviderStreamError`) when
  // OAR only reported a broad class (`provider` / `overloaded` / `invalid_request`).
  const planAccessOverride = outcome.failure !== "auth" && textDiagnostic.requiredAction === "user_model_access";
  const broadOarClass = outcome.failure === "provider" || outcome.failure === "overloaded" || outcome.failure === "invalid_request";
  const keepTextDiagnostic = !typedClass
    || planAccessOverride
    || (broadOarClass && textDiagnostic.errorClass !== "RuntimeError")
    || (outcome.failure === "quota" && textDiagnostic.errorClass === "BillingError")
    || textDiagnostic.errorClass === typedClass;
  const diagnostic = keepTextDiagnostic
    ? textDiagnostic
    : buildRuntimeErrorActivityDiagnostic(outcome.reason, { errorClass: typedClass });
  return { diagnostic, fromText, failure };
}

/**
 * The provider limit a failed turn's class says the agent's credential hit
 * (#proj-raft-computer:#46, design row C6), as the legacy host reads a
 * runtime error's (`runtimeErrorProviderLimit`): `quota` is a used-up quota
 * (until the reset OAR reports, if any), `rate_limited` and `overloaded` a
 * transient throttle; a failure OAR left `unknown` whose text says the usage
 * limit is reached is a used-up quota with no known reset (C5; the account's
 * live windows then supply one, waitForAccountUsageReset). Null for every
 * other failure.
 */
export function oarFailureProviderLimit(failure: FailureClass, outcome: FailedTurn, runtimeId?: string): RuntimeErrorProviderLimit | null {
  // #proj-runtime:#102, #proj-runtime:#161: structured per-model window from `rateLimitType`
  // (`seven_day_opus`, `seven_day_fable`) for display / `/usage` scope hints; cross-model
  // isolation is enforced unconditionally by `(credential, model)` ledger pools.
  const modelWindow = runtimeId === "claude" && outcome.failure === "quota"
    ? claudeQuotaHitModelWindow({ rateLimitType: outcome.rateLimitType })
    : undefined;
  const scoped = modelWindow ? { modelWindow } : {};
  switch (failure) {
    case "quota": {
      // #proj-runtime:#106: the limiting window OAR reported (a known one), for the stated hold.
      const rateLimitType = outcome.failure === "quota" && isProviderLimitWindow(outcome.rateLimitType) ? outcome.rateLimitType : undefined;
      return {
        kind: "quota_exhausted",
        ...(outcome.failure === "quota" && outcome.resetsAt ? { resetsAt: outcome.resetsAt } : {}),
        ...(rateLimitType ? { rateLimitType } : {}),
        ...scoped,
        source: "structured",
      };
    }
    case "rate_limited":
      return isRuntimeUsageLimitText(outcome.reason)
        ? { kind: "quota_exhausted", source: "text" }
        : { kind: "transient_rate_limit", source: "structured" };
    case "overloaded":
      return { kind: "transient_rate_limit", source: "structured" };
    case "unknown":
      return isRuntimeUsageLimitText(outcome.reason) ? { kind: "quota_exhausted", source: "text" } : null;
    default:
      return null;
  }
}

/** How long the account-usage read after a used-up quota may take (it starts the runtime's own reader). */
const ACCOUNT_USAGE_RESET_READ_TIMEOUT_MS = 30_000;
export { QUOTA_HOLD_RECHECK_INTERVAL_MS, QUOTA_HOLD_RECHECK_ON_DELIVERY_COOLDOWN_MS };

/**
 * The reset that ends a used-up quota, from the account's live windows
 * (#proj-runtime:#75): the latest reset of the account-level windows (no
 * scope, or `account`) at 100%, when each
 * full window reports one in the future within PROVIDER_LIMIT_RESET_MAX_AHEAD_MS
 * (providerLimitReportedResetInMs). Undefined otherwise: no full window, a
 * full window without a usable reset, or no reading.
 */
export { fullWindowsResetAt };

/**
 * Reconciler step 10b: the recoverable class (planExit's D3) of a failed
 * turn before an exit, from OAR's failure class: a used-up quota, a rate
 * limit and an overloaded provider are the legacy host's rate limit, a
 * provider error its provider server error (the classes the legacy host reads
 * from a 429 / 5xx); a failure OAR left `unknown` is read from its text as
 * the legacy host reads every runtime error (connection and stream failures
 * included). Null for every other class (none is a provider's).
 */
export function oarRecoverableExitError(failure: FailureClass, reason: string): RecoverableExitError | null {
  switch (failure) {
    case "quota":
    case "rate_limited":
      return "rate_limited";
    case "overloaded":
    case "provider":
      return "provider_server_error";
    case "unknown":
      return recoverableRuntimeProcessCloseReason(reason, null, null) as RecoverableExitError | null;
    default:
      return null;
  }
}

/**
 * The backoff reason an OAR provider limit is recorded with: the legacy
 * host's for a rate limit, so a legacy process holding on it is released
 * only by real model output, never by turn-start bookkeeping.
 */
const OAR_PROVIDER_LIMIT_REASON = "rate_limited";

/**
 * Root output the runtime produced with no turn open. Since OAR 0.121 only a
 * prompt, a manual compaction or a native turn start opens one; output
 * outside folds into the idle status's `activity`: Antigravity working on
 * past `end_turn`, OpenCode 2.x's own reply after a background sub-agent
 * reports. No turn end follows, so it is not shown as work: the agent stays
 * idle and a delivery opens a turn the runtime folds into that run.
 * `inRun` is the host's own event-ordered state (a prompted turn, a turn the
 * runtime opened with `turn_active`, a compaction this host asked for), never
 * OAR's status at callback time, which may already be past this event (a
 * coalesced text flushed with its turn's `turn_ended`).
 */
export function outsideTurnContent(event: Pick<Event, "kind">, inRun: boolean): boolean {
  if (inRun) return false;
  switch (event.kind) {
    case "text_delta":
    case "reasoning":
    case "tool_call_started":
    case "tool_call_ended":
    case "tool_call_progress":
    case "tool_call_input_delta":
    case "tool_call_input":
    case "retry":
    case "compaction_started":
    case "compaction_ended":
      return true;
    default:
      return false;
  }
}

/** Grok's echo of an accepted `_x.ai/interject` for this input, in the session's records. */
export function interjectionEchoed(session: Pick<Session, "records">, inputId: string): boolean {
  return session.records().some((record) =>
    record.kind === "frame"
    && record.body.type === "_x.ai/session/interjection"
    && JSON.stringify(record.body.native ?? null).includes(inputId));
}

/**
 * Why the OAR host starts an agent again itself: a stall replacement, an exit
 * (step 10b), a session that no longer fits (step 12), the runtime's account
 * changing, or an idle session that refused a prompt (`prompt_refused`, once
 * per refusal streak; `recoverIdleRefusal`).
 */
type OarRestartCause = "stalled_recovery" | "exit" | "session_replaced" | "credential_account" | "prompt_refused" | "server_features";

/** A refusal's class in plain words, for the owner; none for a class that says nothing (a generic runtime error). */
const REFUSAL_CLASS_WORDS: Partial<Record<RuntimeErrorClass, string>> = {
  InputTooLargeError: "the input was too large for the model",
  RateLimitError: "the provider is rate limiting it",
  AuthError: "its account needs to sign in again",
  BillingError: "the provider account's balance is used up",
  NotFoundError: "its session or model was not found",
  ModelConfigError: "its model setting was not accepted",
  TimeoutError: "the request timed out",
  ProviderConnectionError: "it could not reach the provider",
  ProviderServerError: "the provider had a server error",
};

/**
 * The error a person sees when the runtime refused messages again after its
 * session was started again: what is true of the agent now (paused, retried
 * by the server's breaker), what happens to messages, one next step. The why
 * only in plain words, never the runtime's text or a code.
 */
function formatPromptRefusedAgainMessage(label: string, reason: string): string {
  const errorClass = reason ? buildRuntimeErrorDiagnosticEnvelope(reason).spanAttrs.runtime_error_class : undefined;
  const words = typeof errorClass === "string" ? REFUSAL_CLASS_WORDS[errorClass as RuntimeErrorClass] : undefined;
  const why = words ? ` (${words})` : "";
  return `${label} refused new messages again right after Raft restarted its session${why}. Raft has paused this agent and will try again by itself later; messages sent to it stay unread until it starts. To try now, restart it (Restart / Reset in the agent menu). If it keeps happening, switch its model or runtime.`;
}

/** Task #triage:#496: silence after which a turn with nothing waiting is ended (Server flag `silent_turn_end`). */
export const SILENT_TURN_END_MS = 60 * 60_000;
/** #proj-raft-computer:#183 step 3: bounded grace after `session.abort()` for the open tool cap before replacing the session. */
export const OPEN_TOOL_CAP_ABORT_GRACE_MS = 2 * 60_000;

/**
 * Worker v1: how long a config-change spec restart (`reconcileSpec`) waits
 * for the parent's live Workers, from when it first became pending. A Worker
 * holds one thread/task conversation and its turns usually end in minutes, so
 * waiting lets it finish instead of being cut off; but a Worker that keeps
 * running must not leave the parent on its old config for hours. Past it the
 * restart goes ahead and takes the Workers back (`parent_restarted`, their
 * unanswered messages handed to the parent). The reconcile sweep checks it,
 * so the restart lands within one sweep interval after the cap.
 */
export const SPEC_RESTART_WORKERS_CAP_MS = 30 * 60_000;
export const SILENT_TURN_ENDED_EVENT = "daemon.runtime.stall.silent_turn_ended";

function silentTurnEndedDetail(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return `The turn produced no output for ${minutes} minute${minutes === 1 ? "" : "s"} and was ended`;
}

/**
 * Extracts the last `usage.tokens` that follows a `turn_ended` (before any next
 * `turn_active`) in the same root OAR frame record (#proj-runtime:#86). Before
 * OAR 0.128, runtimes (ACP `finishRequest`, Claude `result`, Pi
 * `agent_settled`) could emit the closing `usage` after `turn_ended` in the
 * same frame; `OarTurnTrace` keeps the turn span open across that `seq`, while
 * `turnSummaries` closes on `turn_ended`, so the host folds this trailing total
 * into `turnTrace` before writing `ActivityTurnSummary`. From OAR 0.128 (#1101)
 * `turn_ended` is the last event of its turn in the frame (usage comes first),
 * so this finds nothing and is only a fallback.
 */
export function trailingTurnUsageFromRecord(record: RawEvent, sessionId: string): OarTokenTotals | null {
  if (record.kind !== "frame" || record.sessionId !== sessionId || record.agentPath.length > 0) return null;
  let sawTurnEnd = false;
  let trailing: OarTokenTotals | null = null;
  for (const event of record.body.events) {
    if (event.kind === "turn_ended") {
      sawTurnEnd = true;
    } else if (sawTurnEnd && event.kind === "turn_active") {
      break;
    } else if (sawTurnEnd && event.kind === "usage" && event.usage.tokens) {
      trailing = event.usage.tokens;
    }
  }
  return trailing;
}

/**
 * Tracks host-initiated turn aborts from OAR's record stream alone
 * (`request(abort)` answered `accepted` before — or racing with — the root
 * `turn_ended` frame).
 *
 * OAR deliberately keeps the runtime's own turn outcome on `turn_ended`
 * (OpenCode 1.x answers cancel with `end_turn`, which OAR records as
 * `outcome: "completed"`). Keying accepted aborts by each root `turn_ended`
 * record's `seq` preserves the host-aborted fact both live and across
 * `afterSeq: -1` replay, without relying only on an in-memory flag (#oar-raft:#45).
 *
 * An accepted root `prompt` clears any earlier abort whose request preceded
 * that prompt, so an aborted operation that ends without `turn_ended` (such as
 * manual compaction or an unstarted input dropped by abort) never leaks into
 * the next turn.
 */
export class OarTurnAbortTracker {
  /** Root `toRuntime` abort requests waiting for their response (`id -> request seq`). */
  private readonly pendingAbortSeqs = new Map<string, number>();
  /** Root `toRuntime` prompt requests waiting for their response (`id -> request seq`). */
  private readonly pendingPromptSeqs = new Map<string, number>();
  /**
   * Aborts still in flight when a root `turn_ended` frame arrived (`id -> turn_ended seq`).
   * Lets `afterSeq: -1` replay match `request(abort)` -> `turn_ended` -> `response(accepted)`
   * without leaking that late response into the next turn.
   */
  private readonly pendingAfterTurnEnd = new Map<string, number>();
  /** Request `seq` of an accepted abort in the current turn, or null. */
  private acceptedAbortSeq: number | null = null;
  private readonly abortedTurnEndSeqs = new Set<number>();

  constructor(private readonly sessionId: string) {}

  observe(record: RawEvent): void {
    if (record.sessionId !== this.sessionId || record.agentPath.length > 0) return;
    if (record.kind === "request") {
      if (record.direction === "toRuntime") {
        if (record.body.kind === "abort") this.pendingAbortSeqs.set(record.id, record.seq);
        else if (record.body.kind === "prompt") this.pendingPromptSeqs.set(record.id, record.seq);
      }
      return;
    }
    if (record.kind === "response") {
      if (record.body.kind === "exited" || record.body.kind === "released") {
        this.pendingAbortSeqs.clear();
        this.pendingPromptSeqs.clear();
        this.pendingAfterTurnEnd.clear();
        this.acceptedAbortSeq = null;
        return;
      }
      const promptSeq = this.pendingPromptSeqs.get(record.requestId);
      if (promptSeq !== undefined) {
        this.pendingPromptSeqs.delete(record.requestId);
        if (record.body.kind === "accepted") {
          if (this.acceptedAbortSeq !== null && this.acceptedAbortSeq < promptSeq) {
            this.acceptedAbortSeq = null;
          }
          for (const [id, abortSeq] of this.pendingAbortSeqs) {
            if (abortSeq < promptSeq) this.pendingAbortSeqs.delete(id);
          }
        }
        return;
      }
      const abortSeq = this.pendingAbortSeqs.get(record.requestId);
      if (abortSeq !== undefined) {
        this.pendingAbortSeqs.delete(record.requestId);
        if (record.body.kind === "accepted") {
          this.acceptedAbortSeq = this.acceptedAbortSeq === null ? abortSeq : Math.max(this.acceptedAbortSeq, abortSeq);
        }
        return;
      }
      const racedTurnEndSeq = this.pendingAfterTurnEnd.get(record.requestId);
      if (racedTurnEndSeq !== undefined) {
        this.pendingAfterTurnEnd.delete(record.requestId);
        if (record.body.kind === "accepted") {
          this.abortedTurnEndSeqs.add(racedTurnEndSeq);
        }
      }
      return;
    }
    if (record.body.events.some((event) => event.kind === "turn_ended")) {
      if (this.acceptedAbortSeq !== null) {
        this.abortedTurnEndSeqs.add(record.seq);
        this.pendingAbortSeqs.clear();
        this.acceptedAbortSeq = null;
      } else if (this.pendingAbortSeqs.size > 0) {
        for (const id of this.pendingAbortSeqs.keys()) {
          this.pendingAfterTurnEnd.set(id, record.seq);
        }
        this.pendingAbortSeqs.clear();
      }
    }
  }

  consumeAbortedTurnEnd(seq: number): boolean {
    const hit = this.abortedTurnEndSeqs.delete(seq);
    for (const candidate of this.abortedTurnEndSeqs) {
      if (candidate <= seq) this.abortedTurnEndSeqs.delete(candidate);
    }
    return hit;
  }
}

/**
 * Whether an OAR session reports automatic compaction events (`compaction_started`
 * / `compaction_ended`): OAR's own `installedSessionCapabilities().compactionEvents`
 * when declared (e.g. DeepSeek Harness), falling back to the driver's
 * declaration for runtimes whose OAR adapter does not yet populate
 * `compactionEvents`.
 */
export function oarSessionCompactionReporting(
  capabilities: SessionCapabilityDeclaration | null | undefined,
  fallback: RuntimeCompactionReporting,
): RuntimeCompactionReporting {
  if (capabilities?.compactionEvents) {
    return capabilities.compactionEvents.started && capabilities.compactionEvents.ended ? "reported" : "unreported";
  }
  return fallback;
}

/**
 * Whether an OAR session event represents real turn progress (model output,
 * tool activity, compaction, approval, usage, or task updates) rather than a
 * reconnect retry or admission bookkeeping (#proj-runtime:#162).
 */
function isTurnProgressEvent(event: Event, deferredAntigravityWarning: boolean): boolean {
  switch (event.kind) {
    case "text_delta":
      return !deferredAntigravityWarning && Boolean(event.text);
    case "reasoning":
    case "tool_call_started":
    case "tool_call_input":
    case "tool_call_input_delta":
    case "tool_call_progress":
    case "tool_call_ended":
    case "compaction_started":
    case "compaction_ended":
    case "app_request":
    case "app_answered":
    case "usage":
    case "task_started":
    case "task_updated":
    case "task_ended":
      return true;
    default:
      return false;
  }
}

export class OarAgentHost {
  /** Agents this host starts or runs; a stopped start leaves at once (`detachStopped`). */
  private readonly agents = new Map<string, HostedAgent>();
  /** When set during an interrupting config push, `applyCredentialInvalidChange` marks `credentialAccountChanged` without starting a local spec-restart before `endSession` runs. */
  private suppressCredentialRestartReconcileForAgent: string | null = null;
  /** #oar-raft:#10: Cursor CLI sessions whose move to the SDK was already reported (`noteCursorSessionMigrated`). */
  private readonly cursorMigrationsNoted = new Set<string>();
  /**
   * #116: agents whose start failed (session kept) while the Cursor SDK was
   * being set up on this SEA, with work waiting; each is woken through the
   * Server once it is ready (`cursorSdkReady`).
   */
  private readonly cursorSdkWaiters = new Set<string>();
  /**
   * Agents whose idle session refused a prompt (`runtime_refused`) and were
   * started again on it once; the next refusal hands the agent to the server
   * (`recoverIdleRefusal`). Cleared by a later idle prompt the runtime takes
   * as a new turn (not by a steer into a running turn, nor by the restarted
   * session's first input, so a session that takes only that one cannot
   * restart once per message), by the hand-over, and by a person's stop (a
   * Restart gets its one reopen again, as the stalled-replacement streak does).
   */
  private readonly idleRefusalReopens = new Set<string>();
  /**
   * Launches the agent no longer holds that are still being undone, per
   * agent: stopped starts undoing their launch (their grok may still be
   * opening the agent's session) and ended sessions still disposing. The next
   * start of the agent, on either host, waits for them (`unwound`).
   */
  private readonly unwinding = new Map<string, Promise<void>>();
  /** Thread targets whose join context a first input or delivery rendered, per agent, across launches. */
  private readonly renderedThreadTargets = new Map<string, Set<string>>();
  /**
   * task #26: server context about the agent's own setup, written ahead of the
   * next input of each session that has not had it yet.
   */
  private readonly heldServerContext = new Map<string, { id: string; body: string; writtenTo: Set<string> }>();
  /**
   * Worker v1 step 2: the line an agent gets with its next input (never a
   * wake) after the runtimes its Workers here may use changed
   * (formatWorkerRuntimesNotice), against what it last knew (`base`: the
   * value before the first change it has not been told of).
   */
  private readonly workerRuntimesNotices = new Map<string, { base: WorkerRuntimesFeature | undefined; text: string }>();
  /**
   * #proj-raft-computer:#183 step 3: host-written notice prepended once to the
   * agent's next new-turn input (idle prompt or session-replacement first
   * input) after the open tool cap stops a turn. Memory only.
   */
  private readonly openToolCapNotices = new Map<string, AxSurfaceText>();
  /** The latest machine-level `server:features` answer (null: none since this host started). */
  private lastServerFeatures: AgentServerFeatures | null = null;
  /** Reconciler step 13: the drain (agentDrain.ts); held deliveries wait in `pending`, held starts before their spawn. */
  /** Idle agents whose idle task reminder a drain answered `busy`: the end of the drain gives them one more idle edge (as the legacy host). */
  private readonly drainRefusedIdleNotices = new Set<string>();
  /** #proj-runtime:#144 PR 2: fail-closed disconnect hold + per-agent reconnect revalidation hold. */
  private serverDisconnected = false;
  private readonly reconnectRevalidatingAgents = new Set<string>();
  /**
   * Per agent, the app Inbox items it was told of, by item id, each with its
   * createdAtMs then (appInboxItemNoticed). Kept across launches that resume
   * the same session, as the legacy host's `appInboxNoticedItemIds` is across
   * its processes; cleared when a launch starts a new context (fresh session
   * or wake recycle) and on an explicit stop; pruned to what the Inbox lists,
   * and dropped once empty.
   */
  private readonly appNoticedByAgent = new Map<string, Map<string, number | undefined>>();
  private readonly drain = new AgentDrains({
    host: "oar",
    progress: (agentId) => this.computeDrainProgress(agentId),
    release: (agentId) => this.releaseDrainHeld(agentId),
    recordEvent: (name, attrs) => this.deps.recordEvent(name, attrs),
    now: () => this.now(),
  });
  private readonly turnSummaries = new TurnSummaryTracker();
  private readonly sink: ActivitySink;
  private readonly openSession: OpenOarSession;
  private readonly readAccountUsage: (launch: OarLaunch) => Promise<AccountUsageSnapshot>;
  private readonly sessionCapabilities: (launch: OarLaunch) => Promise<SessionCapabilityDeclaration>;
  /** Credentials whose account usage is being read after a used-up quota (one read each at a time). */
  private readonly accountUsageReads = new Set<string>();
  /** #proj-runtime:#98: last completed account-usage check timestamp per `(credentialKey, pool)` for re-check throttling. */
  private readonly lastAccountUsageCheckMs = new Map<string, number>();
  private readonly quotaHoldRecheck: { intervalMs: number; deliveryCooldownMs: number };
  private readonly credentialTrials: CredentialTrials;
  /** The prober and quota re-check listener this host registered there (removed at `stopAll`). */
  private readonly credentialTrialHooks: Array<() => void> = [];
  private readonly loadObserve: () => Promise<OarObserve>;
  private readonly prepareLaunch: PrepareOarLaunch;
  private readonly standingPromptLedger: StandingPromptLedger;
  /** task #10 / #oar-raft:#48: consecutive terminal compaction failures for runtimes where compaction failure sticks to the session (Pi). */
  private readonly compactionFailureLedger: SessionCompactionFailureLedger;
  private readonly lastSessions: LastSessionStore;
  /** Task #113: the Codex access mode of each agent's Codex thread (codexThreadAccess.ts). */
  private readonly codexThreadAccess: CodexThreadAccessStoreLike;
  /**
   * #proj-raft-computer:#151: Codex thread IDs this daemon detached after
   * `SessionUnavailableError(in_use)` retries were exhausted. Never resumed
   * again by this daemon so the thread stays untouched for the user's Codex.
   */
  private readonly detachedInUseSessions = new Map<string, Set<string>>();
  private readonly interruptedTurns: InterruptedTurnStore;
  private readonly sessionSummaries: SessionSummaryStore;
  /** RFC 070 §6.5: sessions marked for a warm recycle, and the stops the next start decides on (wakeRecycleWarm.ts). */
  private readonly warmRecycle: WarmRecycleMarks;
  /** Idle stops a server features answer spreads over a random window (applyServerFeatures), by session. */
  private readonly serverFeaturesStopWindow: ServerFeaturesStopWindow<Session>;
  /** #wg-ax:#3: prior sessions whose recycled replacement failed before readiness (shared with AgentProcessManager). */
  private readonly wakeRecycleFailures: WakeRecycleFailureMemory;
  private readonly now: () => number;
  private readonly providerLimits: ProviderLimitLedger;
  private readonly providerLimitBackoff: { baseMs: number; maxMs: number; hasExplicitMaxMs: boolean; jitterRatio: number; jitterRandom: () => number };
  private readonly zeroProgressTransientRewake: { baseMs: number; maxMs: number; jitterRatio: number; jitterRandom: () => number };
  private tracer: Tracer | undefined;
  private cliTransportTraceDir: string | null = null;
  private serverReadsTurnEnded = false;
  /** #136: the server reads delivery holds (SERVER_CAPABILITY_DELIVERY_HOLD_V1): holds are stated and held deliveries handed back. */
  private serverReadsDeliveryHolds = false;
  /** #136: one delivery trial breaker per held sign-in (oarDeliveryCustody.ts). */
  private readonly trialBreakers = new Map<ProviderLimitCredentialKey, DeliveryTrialBreaker>();
  /**
   * #proj-runtime:#107: sign-ins whose invalid record expired (no evidence it
   * works): the next delivery to an agent on one is taken as its trial
   * (`beginExpiryProbation`), so a request that fails again is held for the
   * next trial, not lost. Ends when used, on any other change of the sign-in
   * in the ledger, or on model output on it.
   */
  private readonly expiryProbation = new Map<ProviderLimitCredentialKey, CredentialInvalidRecord>();
  /**
   * #136: the holds stated to the server, by agent: until a `released`. They
   * outlive the ledger's own wait (only a passed trial, model output, a
   * release in the ledger or the agent's departure ends one) and an in-place
   * restart (a crash), which keeps the hold and its breaker.
   */
  private readonly custodyHolds = new Map<string, CustodyHold>();
  /**
   * #136: releases the server may not have: made while disconnected
   * (`sentOn` null) or sent on an earlier connection (maybe into a socket
   * already dead). Each is sent at the next restatement on a new connection,
   * then forgotten; one sent on the connection that restates is not sent
   * again (the server's release re-runs its catch-up).
   */
  private readonly unsentReleases = new Map<string, { reason: DeliveryHoldReason; releaseCause: AgentDeliveryHoldReleaseCause; launchId: string | null; sentOn: number | null }>();
  /** #136: counts connections to a server that reads delivery holds (`setServerDeliveryHoldCapable(true)`). */
  private deliveryHoldConnection = 0;
  /**
   * #136: agents the host itself is restarting in place now (a crash restart,
   * a spec or stall restart, a resume on a new session): only their stated
   * hold outlives the launch, and only their next launch starts with it.
   */
  private readonly inPlaceRestarts = new Set<string>();
  private readonly custodyTimings: DeliveryCustodyTimings;
  /** `stopAll` runs: a shutdown releases no hold (the next daemon instance's ready clears them on the server). */
  private shuttingDown = false;
  /** Reconciler step 12: SERVER_CAPABILITY_STICKY_FAILURE_REASONS_V1 on the current connection. */
  private serverCountsStickyReasons = false;
  /** The Screen view: SERVER_CAPABILITY_AGENT_SCREEN_V2 on the current connection's `machine:context`. */
  private serverReadsAgentScreen = false;
  /** How long the runtime spec gate has been held by the same reason (agentIdleHold.ts). */
  private readonly idleHolds = new AgentIdleHoldTracker();
  /** Decides every agent again while one is held from its spec or has deliveries waiting; cleared when none is (`reconcile`). */
  private reconcileSweep: ReturnType<typeof setInterval> | null = null;
  private readonly sessionSpecs: SessionSpecMemory;
  private readonly configRevisions: AgentConfigRevisions;
  private readonly specHandbacks: SpecHandbacks;
  private readonly stallThresholds: StalledWithWorkThresholds;
  private readonly openToolCapMs: number;
  private readonly openToolCapAbortGraceMs: number;
  private readonly silentTurnEndMs: number;
  private readonly stalledReplacements: StalledReplacementStreaks;
  private readonly exitStreaks: ExitStreaks;
  private readonly sideQuestions = new SideQuestionRunner();
  private readonly codexRealtime: OarCodexRealtimeManager;

  /** Reconciler step 15: the account an agent's runtime signs in as. */
  private readonly readCredentialAccount: CredentialAccountReader;

  constructor(private readonly deps: OarAgentHostDeps) {
    this.readCredentialAccount = deps.credentialAccountReader ?? createCredentialAccountReader(ambientProcessEnv);
    this.now = deps.now ?? Date.now;
    this.warmRecycle = new WarmRecycleMarks(deps.warmRecycleTimers);
    this.serverFeaturesStopWindow = new ServerFeaturesStopWindow(deps.serverFeaturesStopWindow);
    this.wakeRecycleFailures = deps.wakeRecycleFailures ?? new WakeRecycleFailureMemory(() => this.now());
    this.providerLimits = deps.providerLimits ?? new ProviderLimitLedger();
    this.sessionSpecs = deps.sessionSpecs ?? new SessionSpecMemory();
    this.configRevisions = deps.configRevisions ?? new AgentConfigRevisions();
    this.specHandbacks = deps.specHandbacks ?? new SpecHandbacks(() => this.now());
    this.stallThresholds = deps.stalledWithWorkThresholds ?? STALLED_WITH_WORK_THRESHOLDS;
    this.openToolCapMs = deps.openToolCapMs ?? OPEN_TOOL_CAP_MS;
    this.openToolCapAbortGraceMs = deps.openToolCapAbortGraceMs ?? OPEN_TOOL_CAP_ABORT_GRACE_MS;
    this.silentTurnEndMs = deps.silentTurnEndMs ?? SILENT_TURN_END_MS;
    this.stalledReplacements = deps.stalledReplacements ?? new StalledReplacementStreaks();
    this.exitStreaks = deps.exitStreaks ?? new ExitStreaks();
    this.codexRealtime = new OarCodexRealtimeManager({
      ...(deps.getCodexRealtimeSession ? { getRealtimeSession: deps.getCodexRealtimeSession } : {}),
      ...(deps.codexRealtimeHeartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: deps.codexRealtimeHeartbeatIntervalMs } : {}),
      ...(deps.codexRealtimeMaxDurationMs !== undefined ? { maxDurationMs: deps.codexRealtimeMaxDurationMs } : {}),
      onEvent: (agentId, callId, event) => {
        this.deps.sendToServer({ type: "agent:codex-realtime:event", agentId, callId, event });
      },
    });
    this.custodyTimings = { ...DEFAULT_DELIVERY_CUSTODY_TIMINGS, pendingRenewMs: AGENT_DELIVERY_PENDING_RENEW_MS, ...deps.deliveryCustody };
    this.providerLimits.subscribe((change) => this.onProviderLimitChange(change));
    this.credentialTrials = credentialTrialsFor(this.providerLimits, deps.credentialTrial);
    this.credentialTrialHooks.push(
      this.providerLimits.subscribeCredentialsChanged((event) => this.onSharedCredentialsChanged(event)),
      this.credentialTrials.addProber((key) => this.credentialTrialProbe(key)),
      // A credential changed on disk to the same account: its quota hold is read again now, unless the per-credential delivery cooldown is still running.
      this.credentialTrials.onQuotaRecheck((key) => {
        for (const agent of this.agents.values()) {
          if (this.credentialKey(agent) === key && agent.pending.length > 0) this.scheduleQuotaHoldRecheck(agent, { immediateOnDelivery: true });
        }
        // #136: the sign-in changed on disk: its held agents are tried at once.
        this.custodyTrialNow(key, "credentials_changed");
      }),
    );
    const backoff = deps.providerLimitBackoff ?? {};
    const baseMs = Math.max(0, Math.floor(backoff.baseMs ?? RUNTIME_ERROR_DELIVERY_BACKOFF_BASE_MS));
    this.providerLimitBackoff = {
      baseMs,
      maxMs: Math.max(baseMs, Math.floor(backoff.maxMs ?? RUNTIME_ERROR_DELIVERY_BACKOFF_MAX_MS)),
      hasExplicitMaxMs: backoff.maxMs !== undefined,
      jitterRatio: Math.max(0, Math.min(1, backoff.jitterRatio ?? 0.1)),
      jitterRandom: backoff.jitterRandom ?? Math.random,
    };
    const rewakeBackoff = deps.zeroProgressTransientRewake ?? {};
    const rewakeBaseMs = Math.max(0, Math.floor(rewakeBackoff.baseMs ?? RUNTIME_ERROR_DELIVERY_BACKOFF_BASE_MS));
    this.zeroProgressTransientRewake = {
      baseMs: rewakeBaseMs,
      maxMs: Math.max(rewakeBaseMs, Math.floor(rewakeBackoff.maxMs ?? RUNTIME_ERROR_DELIVERY_BACKOFF_MAX_MS)),
      jitterRatio: Math.max(0, Math.min(1, rewakeBackoff.jitterRatio ?? ZERO_PROGRESS_TRANSIENT_REWAKE_JITTER_RATIO)),
      jitterRandom: rewakeBackoff.jitterRandom ?? Math.random,
    };
    const recheck = deps.quotaHoldRecheck ?? {};
    this.quotaHoldRecheck = {
      intervalMs: Math.max(1, Math.floor(recheck.intervalMs ?? QUOTA_HOLD_RECHECK_INTERVAL_MS)),
      deliveryCooldownMs: Math.max(0, Math.floor(recheck.deliveryCooldownMs ?? QUOTA_HOLD_RECHECK_ON_DELIVERY_COOLDOWN_MS)),
    };
    this.openSession = deps.openSession ?? openOarSession;
    this.readAccountUsage = deps.readAccountUsage ?? (async (launch) => {
      const read = (await loadOarRuntime(launch.runtimeId)).accountUsage;
      if (!read) return { kind: "unsupported" };
      return read(launch.installation, {
        ...(launch.options.env ? { env: launch.options.env } : {}),
        timeoutMs: ACCOUNT_USAGE_RESET_READ_TIMEOUT_MS,
        limitResetDetails: false,
      });
    });
    this.sessionCapabilities = deps.sessionCapabilities ?? (async (launch) => oarInstalledSessionCapabilities(await loadOarRuntime(launch.runtimeId), launch.installation));
    this.loadObserve = deps.loadObserve ?? loadOarObserve;
    this.prepareLaunch = deps.prepareLaunch ?? prepareOarLaunch;
    this.standingPromptLedger = new StandingPromptLedger(deps.dataDir, () => this.now());
    this.compactionFailureLedger = new SessionCompactionFailureLedger(deps.dataDir, () => this.now());
    this.lastSessions = deps.lastSessions ?? new LastSessionStore(deps.dataDir, () => this.now());
    this.codexThreadAccess = deps.codexThreadAccess ?? new CodexThreadAccessStore(deps.dataDir);
    this.interruptedTurns = deps.interruptedTurns ?? new InterruptedTurnStore(deps.dataDir, () => this.now());
    this.sessionSummaries = new SessionSummaryStore(deps.sessionSummaryDir ?? sessionSummaryDir(deps.slockHome ?? resolveRaftHome()), (agentId, error) => {
      logger.warn(`[Agent ${agentId}] session summary not written: ${errorMessage(error)}`);
    });
    this.sink = new LegacyActivitySink({
      sendToServer: (msg) => deps.sendToServer(msg),
      nextClientSeq: (agentId) => deps.nextClientSeq(agentId),
      daemonInstanceId: () => deps.daemonInstanceId(),
      recordEvent: (name, attrs, status) => deps.recordEvent(name, attrs, status),
      now: () => this.now(),
      deliveryHold: (agentId) => {
        const agent = this.agents.get(agentId);
        return agent ? this.deliveryHoldDiagnostic(agent) : undefined;
      },
      // #proj-runtime:#108: a spec restart waiting past its cap for a running turn.
      waitNotice: (agentId) => {
        const held = this.idleHolds.capped(agentId, "spec_restart");
        return held?.reason === "agent_busy"
          ? { kind: "config_waiting", gate: "spec_restart", reason: held.reason, heldMs: this.now() - held.sinceMs, since: held.sinceMs }
          : undefined;
      },
      serviceTier: (agentId) => {
        const agent = this.agents.get(agentId);
        return agent && agent.committed && !agent.stopping ? (agent.serviceTier ?? undefined) : undefined;
      },
      appliedReasoningEffort: (agentId) => {
        const agent = this.agents.get(agentId);
        return agent && agent.committed && !agent.stopping ? (agent.appliedReasoningEffort ?? undefined) : undefined;
      },
    });
  }

  setTracer(tracer: Tracer): void {
    this.tracer = tracer;
  }

  setCliTransportTraceDir(traceDir: string | null): void {
    this.cliTransportTraceDir = traceDir;
  }

  setServerTurnEndedCapable(capable: boolean): void {
    this.serverReadsTurnEnded = capable;
  }

  /** #136: SERVER_CAPABILITY_DELIVERY_HOLD_V1 on the current connection; becoming capable states the current holds. */
  setServerDeliveryHoldCapable(capable: boolean): void {
    if (capable && !this.serverReadsDeliveryHolds) this.deliveryHoldConnection += 1;
    this.serverReadsDeliveryHolds = capable;
    if (capable) this.restateDeliveryHolds();
  }

  /**
   * #136: every agent's delivery hold stated again, as after every `ready`
   * (a new daemon instance's ready clears this machine's holds on the
   * server). Agents the ledger holds that have stated nothing yet begin theirs.
   */
  restateDeliveryHolds(): void {
    if (!this.serverReadsDeliveryHolds) return;
    // Released since the last ready: a release sent while disconnected (or into a dead socket) reaches the server now.
    for (const [agentId, released] of this.unsentReleases) {
      if (released.sentOn !== this.deliveryHoldConnection) this.sendDeliveryHoldReleased(agentId, released);
    }
    this.unsentReleases.clear();
    for (const agentId of [...this.custodyHolds.keys()]) this.stateCustodyHold(agentId, { force: true });
    for (const agent of [...this.agents.values()]) {
      if (!this.custodyHolds.has(agent.agentId)) this.syncCustodyHold(agent);
      // A new connection hears every pending delivery again (renewals sent while disconnected were lost).
      if (!agent.stopping && this.isCurrent(agent)) this.renewPending(agent);
    }
  }

  /** Reconciler step 12: the server counts `model_unsupported` and `runtime_repeated_failure` (SERVER_CAPABILITY_STICKY_FAILURE_REASONS_V1). */
  setServerStickyFailureReasonsCapable(capable: boolean): void {
    this.serverCountsStickyReasons = capable;
  }

  /** The Screen view (docs/contracts/agent-screen.md): the current server reads `agent:screen`; false while disconnected. */
  setServerAgentScreenCapable(capable: boolean): void {
    this.serverReadsAgentScreen = capable;
  }

  /**
   * Whether this host can run this start; otherwise the legacy host runs it.
   * Each reason is traced by the router (`daemon.agent.host.selected`).
   */
  supports(request: AgentStartRequest): OarHostSupport {
    const { config } = request;
    const runtime = config.runtime || "claude";
    if (!OAR_HOSTED_RUNTIMES.has(runtime)) return { ok: false, reason: `runtime_not_hosted:${runtime}` };
    const platform = this.deps.platform ?? process.platform;
    if (!isOarRuntimeSupportedOnPlatform(runtime, platform)) return { ok: false, reason: "platform_unsupported" };
    if (runtime === "cursor") {
      const cursor = this.cursorSupport(request);
      if (!cursor.ok) return cursor;
    }
    if (runtime === "pi" && !(this.deps.piRpcAvailable ?? (() => piRpcAvailable({ platform })))()) {
      return { ok: false, reason: "pi_rpc_unavailable" };
    }
    if (runtime === "kimi-sdk" && !(this.deps.kimiNativeSupportedTarget ?? isKimiNativeSupportedTarget)()) {
      return { ok: false, reason: "kimi_native_target_unsupported" };
    }
    // An OAR-only runtime skips the CLI version checks for legacy-fallback
    // runtimes (Grok, OpenCode) below.
    if (getDriver(runtime).oarOnly) return { ok: true };
    // #oar-raft:#4: the Grok slot also runs other ACP programs (a Devin
    // adapter, an ACP bridge, AiderDesk). Only Grok Build itself, at a version
    // the OAR Grok adapter was checked against, runs here; anything else keeps
    // the driver until it is verified.
    if (runtime === "grok" && !isVerifiedGrokCli(this.deps.detectedRuntimeCliVersion?.("grok"))) return { ok: false, reason: "grok_cli_not_verified" };
    // OpenCode 1.x from 1.18.30, 2.x from 2.0.27, below 3 (what OAR's adapter
    // was checked against), as the last ready reported it; the launch reads
    // the version again (`opencode_version_unsupported` hands it back then).
    if (runtime === "opencode" && !isOarOpencodeVersion(this.deps.detectedRuntimeCliVersion?.("opencode"))) return { ok: false, reason: "opencode_version_unsupported" };
    // #raft-feature-flag:#85: OAR's Claude adapter confirms resumed/forked session
    // IDs via `get_status` (added in Claude Code 2.1.280). Route known-old host
    // CLIs directly to legacy ClaudeDriver here (no `oar.fallback`); defer when
    // startup detection is still pending (`undefined`) or an explicit custom
    // `command` is configured so `prepareClaudeOarLaunch` checks the actual binary.
    if (runtime === "claude") {
      const claude = this.claudeSupport(request);
      if (!claude.ok) return claude;
    }
    return { ok: true };
  }

  private claudeSupport(request: AgentStartRequest): OarHostSupport {
    const configuredCommand = runtimeConfigToLaunchFields(hydrateRuntimeConfig(request.config)).command?.trim();
    if (configuredCommand) return { ok: true };
    const detected = this.deps.detectedRuntimeCliVersion?.("claude")?.trim();
    if (detected && !isOarClaudeVersion(detected)) {
      return { ok: false, reason: "claude_version_unsupported" };
    }
    return { ok: true };
  }

  /**
   * #oar-raft:#10: the Cursor-only reasons a start stays on the legacy
   * driver, each traced by the router (`daemon.agent.host.selected`
   * `fallback_reason`) so the OAR share can be counted. The SDK's sign-in is
   * read at the launch (`cursor_sdk_signed_out`): it is async.
   */
  private cursorSupport(request: AgentStartRequest): OarHostSupport {
    // Only Linux is checked so far (the SDK's child, its native companion
    // and packaging).
    if ((this.deps.platform ?? process.platform) !== "linux") return { ok: false, reason: "platform_unsupported" };
    const install = this.cursorSdkInstall();
    if (install) {
      // #116, a SEA: the SDK is installed on the first start routed here.
      // Not ready: this start runs on the Cursor CLI driver (the install is
      // fired, not waited for), except one whose session is already the
      // SDK's, which the CLI would drop, or one the driver could not run
      // (no Cursor CLI, `cursorCliPresent`, looked up in the agent's working
      // directory as the launch does): the launch fails it, session kept,
      // and wakes it once the SDK is ready (`cursorSdkGate`).
      const status = install.status();
      if (status.kind === "available") return { ok: true };
      if (CURSOR_SDK_HOST_REFUSALS.has(status.cause)) return { ok: false, reason: `cursor_sdk_${status.cause}` };
      if (isCursorSdkSessionId(request.config.sessionId)) return { ok: true };
      if (!this.cursorCliPresent(request, this.agentWorkingDirectory(request.agentId))) return { ok: true };
      void install.ensureInstalled();
      return { ok: false, reason: `cursor_sdk_${status.cause}` };
    }
    if (!(this.deps.cursorSdkAvailable ?? (() => cursorSdkAvailable()))()) return { ok: false, reason: "cursor_sdk_unavailable" };
    return { ok: true };
  }

  /** #116: the SEA's pinned SDK install, or null outside a SEA. */
  private cursorSdkInstall(): CursorSdkInstallDeps | null {
    if (this.deps.cursorSdkInstall !== undefined) return this.deps.cursorSdkInstall;
    return singleExecutableHost() === true ? SEA_CURSOR_SDK : null;
  }

  /**
   * #116: a Cursor start on a SEA before the SDK is verified ready. Waits out
   * a verify already running (local hashing, about a second); otherwise fires
   * the install and hands the start back: to the Cursor CLI driver, or, for a
   * session that is already the SDK's or a start the driver could not run
   * (no Cursor CLI on its spawn path: it would crash, counted), as a failure
   * that keeps the session (`failHere`) and, with work waiting, a wake once
   * the SDK is ready.
   */
  private async cursorSdkGate(agent: HostedAgent, workingDirectory: string): Promise<void> {
    const install = this.cursorSdkInstall();
    if (!install) return;
    let status = install.status();
    if (status.kind === "unavailable" && status.cause === "verifying") {
      await install.settled();
      this.checkpoint(agent);
      status = install.status();
    }
    if (status.kind === "available") return;
    if (CURSOR_SDK_HOST_REFUSALS.has(status.cause)) throw new HandBack(`cursor_sdk_${status.cause}`);
    void install.ensureInstalled();
    if (!isCursorSdkSessionId(agent.request.config.sessionId) && this.cursorCliPresent(agent.request, workingDirectory)) throw new HandBack(`cursor_sdk_${status.cause}`);
    const now = install.status();
    if (now.kind === "available") return;
    // Installing, or failed and retried later: `runtime_install_pending`, which the
    // server's wake breaker does not count (UNCOUNTED_SPAWN_FAILURE_REASONS), so
    // messages during the install never pause the agent. A tree the child could
    // not load stays an ordinary (counted) start failure.
    if ((now.cause === "install_failed" || now.cause === "start_failed") && now.failure) {
      throw new HandBack(`cursor_sdk_${now.cause}`, undefined, {
        failHere: cursorSdkFailedAgentText(now.failure, this.now()),
        ...(now.cause === "install_failed" ? { failHereReason: "runtime_install_pending" as const } : {}),
      });
    }
    if (this.cursorStartCarriesWork(agent)) this.cursorSdkWaiters.add(agent.agentId);
    throw new HandBack("cursor_sdk_installing", undefined, { failHere: CURSOR_SDK_INSTALLING_AGENT_TEXT, failHereReason: "runtime_install_pending" });
  }

  /** Whether a start had anything to deliver: a wake, catch-up, unread counts or deliveries held for it. */
  private cursorStartCarriesWork(agent: HostedAgent): boolean {
    const { request } = agent;
    if (request.wakeMessage || request.resumePrompt || (request.resumeMessages?.length ?? 0) > 0 || agent.pending.length > 0) return true;
    return Object.values(request.unreadSummary ?? {}).some((count) => count > 0);
  }

  /**
   * #116: the Cursor SDK became ready on this SEA (core.ts, from cursorSdk.ts
   * `onReadyChange`): every agent that failed a start for it with work
   * waiting, and is not running here now, is started again through the Server.
   */
  cursorSdkReady(version: string): void {
    this.wakeCursorSdkWaiters("installed", version);
  }

  /**
   * #116: the install those agents were told to wait for failed (core.ts, from
   * cursorSdk.ts `onInstallFailed`). They are woken the same way: their next
   * start reaches the gate, which fails it with what failed and the one action
   * (`runtime_install_pending`, uncounted) and does not wait again, so this
   * happens once per failed install. Only a later start that starts a new
   * install waits (and is woken) again.
   */
  cursorSdkInstallFailed(version: string): void {
    this.wakeCursorSdkWaiters("failed", version);
  }

  private wakeCursorSdkWaiters(outcome: "installed" | "failed", version: string): void {
    const waiting = [...this.cursorSdkWaiters];
    this.cursorSdkWaiters.clear();
    for (const agentId of waiting) {
      if (this.agents.has(agentId)) continue;
      this.deps.recordEvent("daemon.agent.oar.cursor_sdk_wake", { agentId, runtime: "cursor", outcome });
      this.deps.requestRuntimeInstalledWake?.(agentId, "cursor", version);
    }
  }

  /**
   * #oar-raft:#10: the Cursor SDK's sign-in (`cursorSdkSignIn`) for this
   * agent, in the environment its session would get (`cursorAuthEnv`: its
   * env vars over the daemon's, so its own `CURSOR_API_KEY` and HOME count).
   * With neither `CURSOR_API_KEY` nor the SDK's auth file, it is signed out
   * and no child is started for the check. Otherwise OAR's `authStatus`: a
   * one-shot child that loads the SDK (a large bundle with a native
   * companion; the first load can be slow) and asks `Cursor.auth.status()`,
   * which reads the stored login from disk with no network. A failed or late
   * read is `unknown`, never "signed out".
   */
  private async cursorSignIn(request: AgentStartRequest): Promise<"signed_in" | "signed_out" | "unknown"> {
    try {
      const read = this.deps.cursorAuthStatus
        ?? (async (env: Record<string, string>) => {
          if (!cursorSdkCredentialPresent({ env, ...(env.HOME ? { homeDir: env.HOME } : {}) })) return { kind: "logged_out", source: "no CURSOR_API_KEY and no Cursor SDK auth file" } satisfies AuthStatus;
          // On a SEA only reached once the SDK is verified ready (cursorSdkGate): loadOarRuntime caches per id.
          const runtime = await loadOarRuntime("cursor");
          if (!runtime.authStatus) return { kind: "unknown", detail: "no authStatus" } satisfies AuthStatus;
          return runtime.authStatus({ kind: "available", via: "bundled" }, { timeoutMs: CURSOR_SIGN_IN_READ_MS, env });
        });
      return cursorSdkSignIn(await read(cursorAuthEnv(request.config.envVars)));
    } catch (error) {
      logger.warn(`[Cursor] SDK sign-in status unreadable: ${errorMessage(error)}`);
      this.noteCursorSdkLoadFailure(error);
      return "unknown";
    }
  }

  /**
   * #proj-runtime:#118: whether the Cursor CLI driver could run this start
   * (`cursorCliOnPath`). A check that throws counts as present: the start
   * goes back to the driver, as before this check. On Windows it always
   * counts as present: the lookup is POSIX-only, so a Windows start is never
   * failed for a missing CLI and falls back as before.
   */
  private cursorCliPresent(request: AgentStartRequest, workingDirectory: string): boolean {
    if ((this.deps.platform ?? process.platform) === "win32") return true;
    try {
      return (this.deps.cursorCliOnPath ?? ((req, cwd) => cursorCliOnSpawnPath(req.config, cwd)))(request, workingDirectory);
    } catch (error) {
      logger.warn(`[Cursor] Cursor CLI lookup failed: ${errorMessage(error)}`);
      return true;
    }
  }

  /** Where an agent's session runs (and the Cursor CLI driver would spawn it): its directory under the daemon's data dir. */
  private agentWorkingDirectory(agentId: string): string {
    return path.join(this.deps.dataDir, agentId);
  }

  /** #116: the SEA's installed Cursor SDK failed to load in its child: no re-download until the tree changes or the daemon restarts. */
  private noteCursorSdkLoadFailure(error: unknown): void {
    const install = this.cursorSdkInstall();
    if (!install) return;
    const cause = cursorSdkLoadFailureCause(error);
    if (cause) install.reportStartFailure(cause);
  }

  owns(agentId: string): boolean {
    return this.agents.has(agentId);
  }

  /** A stopped start of the agent is still undoing its launch. */
  isUnwinding(agentId: string): boolean {
    return this.unwinding.has(agentId);
  }

  /**
   * Resolves once no stopped start of the agent is undoing its launch any
   * more (at once if none is), or once `signal` aborts: a start waiting here
   * that is stopped itself does not wait for the unwind.
   */
  unwound(agentId: string, signal?: AbortSignal): Promise<void> {
    const unwinding = this.unwinding.get(agentId);
    if (!unwinding || !signal) return unwinding ?? Promise.resolve();
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => { signal.removeEventListener("abort", done); resolve(); };
      signal.addEventListener("abort", done, { once: true });
      void unwinding.then(done);
    });
  }

  getRunningAgentIds(): string[] {
    return [...this.agents.values()].filter((agent) => agent.committed && !agent.stopping).map((agent) => agent.agentId);
  }

  /** #proj-o11y:#47 (AgentLifecycleHost.showAgentCredentialRefusedNotice). */
  showAgentCredentialRefusedNotice(agentId: string, launchId: string | null, text: string): boolean {
    const agent = this.agents.get(agentId);
    if (!agent || !this.isCurrent(agent) || !agent.committed || agent.last.activityKind !== "online") return false;
    if (launchId && agent.launchId && agent.launchId !== launchId) return false;
    this.publish(agent, "online", text, "idle");
    return true;
  }

  /** #proj-o11y:#47 (AgentLifecycleHost.clearAgentCredentialRefusedNotice). */
  clearAgentCredentialRefusedNotice(agentId: string, launchId: string | null): void {
    const agent = this.agents.get(agentId);
    if (!agent || !this.isCurrent(agent) || !agent.committed || agent.stopping) return;
    if (agent.last.activityKind !== "online" || agent.last.detailKind !== "idle" || !agent.last.raftCredentialHold) return;
    if (launchId && agent.launchId && agent.launchId !== launchId) return;
    this.publish(agent, "online", "Idle", "idle");
  }

  /**
   * #wg-rbac:#27: the runner credentials this host's launches hold right now,
   * committed or still starting: each launch's own (minted at spawn) and its
   * start's, when another. A stopping launch's are being revoked. Read synchronously.
   */
  getHeldRunnerCredentialIds(): string[] {
    const ids = new Set<string>();
    for (const agent of this.agents.values()) {
      if (agent.stopping) continue;
      for (const config of [agent.launchConfig, agent.request.config]) {
        if (config?.agentCredentialId) ids.add(config.agentCredentialId);
      }
    }
    return [...ids];
  }

  getAgentSessionId(agentId: string): string | null {
    const agent = this.agents.get(agentId);
    return agent?.committed ? this.reportableSessionId(agent, agent.session?.id) : null;
  }

  /**
   * The one place this host reports a session to the server (`agent:session`;
   * also `getAgentSessionId`), as the legacy host's: never one whose config
   * no longer takes it (#13295 residual). After a Codex model or runtime
   * change the server forgets the session; the session still running the old
   * one must not report it back, or the next start resumes it.
   */
  private isSessionPendingProgress(agent: HostedAgent): boolean {
    return Boolean(agent.recycledFromSessionId || agent.freshSessionAwaitingProgress);
  }

  private reportableSessionId(agent: HostedAgent, sessionId: string | null | undefined): string | null {
    if (!sessionId) return null;
    if (agent.startedSpec && sessionDropReason(agent.startedSpec, runtimeSpecOf(agent.request.config)) !== null) return null;
    // #wg-ax:#3 / #proj-runtime:#93: hold reporting a freshly opened (or
    // wake-recycled) session until it produces real model/turn progress, so an
    // empty never-run session is never persisted and later resumed into
    // `SessionNotFoundError` (`session_needs_reset`).
    if (this.isSessionPendingProgress(agent)) return null;
    return sessionId;
  }

  /** RFC 072 §7.2 (glimpse G0): a session this agent will not resume keeps no context id (the table is the agent's, any launch's directory finds it). */
  private forgetSessionContext(agent: HostedAgent, sessionId: string): void {
    const transportDir = agent.contextGeneration?.transportDir ?? spawnCliTransportDir({ slockHome: this.deps.slockHome, agentId: agent.agentId, launchId: agent.launchId });
    rememberSessionContext(transportDir, sessionId, null);
  }

  private reportSession(agent: HostedAgent, sessionId: string): void {
    const reportable = this.reportableSessionId(agent, sessionId);
    if (!reportable) return;
    this.deps.sendToServer({ type: "agent:session", agentId: agent.agentId, sessionId: reportable, ...(agent.launchId ? { launchId: agent.launchId } : {}) });
  }

  /** The request takes a pushed config; one naming another runtime waits until the launch is planned (`pushAfterPlan`). */
  private takePushedConfig(agent: HostedAgent, config: AgentConfig, options?: { skipReconcile?: boolean }): void {
    if (!agent.startedSpec && (config.runtime || "claude") !== agent.runtimeId) {
      agent.pushAfterPlan = config;
      return;
    }
    const configBefore = this.agentConfig(agent);
    const heldBefore = Boolean(this.activeCredentialInvalid(agent));
    agent.pushAfterPlan = null;
    agent.request = { ...agent.request, config: withPushedConfig(agent.request.config, config) };
    const prevSuppress = this.suppressCredentialRestartReconcileForAgent;
    if (options?.skipReconcile) this.suppressCredentialRestartReconcileForAgent = agent.agentId;
    try {
      this.releaseCredentialInvalidForModelChange(agent.agentId, agent.request.config);
    } finally {
      this.suppressCredentialRestartReconcileForAgent = prevSuppress;
    }
    const configAfter = agent.request.config;
    const heldAfter = Boolean(this.providerLimits.invalidFor(providerLimitCredentialKey(agent.agentId, configAfter), configAfter.model));
    const credentialChanged = providerLimitCredentialKey(agent.agentId, configBefore) !== providerLimitCredentialKey(agent.agentId, configAfter)
      || agentCredentialFingerprint(configBefore) !== agentCredentialFingerprint(configAfter);
    if (heldBefore && !heldAfter && credentialChanged) {
      this.endCredentialInvalidHeldNotice(agent, "credentials_changed");
      if (!agent.credentialAccountChanged) {
        if (options?.skipReconcile) {
          this.clearProviderLimitWait(agent);
          agent.credentialAccountChanged = true;
        } else {
          this.restartForCredentialAccount(agent, "account_changed");
        }
      }
    }
    this.maybeEndRestartWaitAfterConfigChange(agent);
    this.deps.onAgentConfigTaken?.(agent.agentId, agent.request.config);
  }

  /**
   * #proj-runtime:#88: an uncommitted agent waiting in `restartBackoff` for a
   * pool-scoped provider limit (e.g. Antigravity Claude) may switch to an
   * unheld model/pool via config push or rebind; wake its restart immediately
   * instead of leaving it stranded until the old pool's deadline expires.
   */
  private maybeEndRestartWaitAfterConfigChange(agent: HostedAgent): void {
    if (!agent.startWait?.untilLimitReleased || !agent.startWait.end) return;
    if (this.activeProviderLimit(agent)) return;
    this.deps.recordEvent("daemon.agent.oar.restart_wait_ended", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      release_cause: "model_changed",
      host: "oar",
    });
    agent.startWait.end();
  }

  /**
   * Reconciler step 11 (`agent:config`, ordered by the core): the agent's
   * current config. Its request takes it (keeping the launch's session and
   * runner credential): a launch not yet planned is planned on it (the
   * request is read again before the first input, `launch`); a committed
   * session whose spec drifted is ended once idle (`reconcileSpec`), and,
   * as every spec stop here, never started again by this host: the next
   * delivery finds no agent and the server's start runs on the new config,
   * on the host the router picks.
   *
   * Unlike a rebound start (`rebind`), it carries no launch and no wake, so
   * it never wakes the agent, settles a launch or reports a status: a
   * rebind with a wake keeps the session busy until that wake's turn ends,
   * a push only waits for the current turn (and any held delivery) to end.
   */
  applyConfig(agentId: string, config: AgentConfig, revision: number, options?: { interrupt?: boolean }): void {
    const agent = this.agents.get(agentId);
    if (!agent || agent.stopping) {
      // Not this host's any more: the next start (either host) takes it.
      this.configRevisions.holdPush(agentId, { config, revision });
      this.releaseCredentialInvalidForModelChange(agentId, config);
      return;
    }
    const interrupt = options?.interrupt === true;
    // Kept for the next registration: a start older than it may still start a new session.
    this.configRevisions.holdPush(agentId, { config, revision });
    this.takePushedConfig(agent, config, { skipReconcile: interrupt });
    const drift = agent.startedSpec ? runtimeSpecDrift(agent.startedSpec, runtimeSpecOf(agent.request.config)) : [];
    this.deps.recordEvent("daemon.agent.config_push", {
      agentId,
      revision,
      outcome: "applied",
      stage: agent.committed ? "running" : "starting",
      launchId: agent.launchId ?? undefined,
      // Kinds only, never a value.
      drift: drift.join(",") || undefined,
      ...(interrupt ? { interrupt: true } : {}),
      host: "oar",
    });
    if (interrupt) {
      // #proj-runtime:#80: server is immediately following with `resetAgent`.
      // Record the interrupted-turn handoff note whenever a foreground turn is
      // active — even if `drift` is empty — because server is restarting anyway.
      const session = agent.session;
      const foregroundBusy = !agent.committed
        || (session !== null && session !== undefined
          && this.agentNotIdle(agent, session, { ignoreBackgroundTasks: true, ignoreWorkers: true, ignoreUntoldInbox: true }) !== null);
      if (foregroundBusy) {
        this.interruptedTurns.write(agentId, drift);
      }
      if (this.isCurrent(agent) && agent.committed && session) {
        this.idleHolds.forget(agentId, "spec_restart");
        this.deps.recordEvent("daemon.agent.spec_restart_stop", {
          agentId,
          launchId: agent.launchId ?? undefined,
          session_id: session.id,
          drift: drift.join(","),
          ...(foregroundBusy ? { interrupted_turn: true } : {}),
          trigger: "signal",
          host: "oar",
        });
        logger.info(`[Agent ${agentId}] Config revision ${revision} interrupting ${foregroundBusy ? "active" : "idle"} OAR session (spec drift: ${drift.join(", ") || "none"}; session ${session.id})`);
        this.specHandbacks.mark(agentId);
        void this.endSession(agent, "spec_restart");
        return;
      }
    }
    logger.info(`[Agent ${agentId}] Config revision ${revision} applied (OAR${drift.length > 0 ? `; spec drift: ${drift.join(", ")}; ends once idle` : ""})`);
    this.reconcile(agent, "signal");
  }

  getAgentLaunchId(agentId: string): string | null {
    return this.agents.get(agentId)?.launchId ?? null;
  }

  /** For the legacy host's transcript and runtime-profile reads (`HostedAgentSessions`). */
  hostedSession(agentId: string): HostedAgentSession | null {
    const agent = this.agents.get(agentId);
    if (!agent?.committed) return null;
    return {
      config: agent.runtimeConfig ?? agent.request.config,
      sessionId: this.isSessionPendingProgress(agent) ? null : (agent.session?.id ?? null),
      launchId: agent.launchId,
      processInstanceId: agent.processInstanceId,
    };
  }

  hostedAgentIds(): string[] {
    return this.getRunningAgentIds();
  }

  /** Worker v1: the agent's committed, running launch on this host, which a Worker of it runs beside; null otherwise. */
  workerParent(agentId: string): WorkerParentLaunch | null {
    const agent = this.agents.get(agentId);
    if (!agent || agent.stopping || !agent.committed || !agent.session || !agent.launchConfig) return null;
    const features = agent.serverFeatures ?? pickAgentServerFeatures(agent.request.config);
    return {
      agentId,
      runtimeId: agent.runtimeId,
      launchConfig: agent.launchConfig,
      taken: codexAccessSideOf(agent.request.config),
      serverFeatures: this.withWorkerRuntimesFallback(features),
    };
  }

  /**
   * S-8: the Codex access of the config the agent's launch here has taken
   * (`agent.request.config`), which its running session may not run with yet;
   * null when no launch of it is here. A `raft proc` start stays within it
   * as well as within the launch's own (`startCodexAccess`).
   */
  takenCodexAccess(agentId: string): CodexAccessSide | null {
    const agent = this.agents.get(agentId);
    return agent ? codexAccessSideOf(agent.request.config) : null;
  }

  /**
   * Worker v1 step 2: an agent's own copy of the features lacks
   * `workerRuntimes` when the Server could not read it for that one start
   * (it never sends "none allowed" for a failed read); the latest
   * machine-level answer then decides, never the gap.
   */
  private withWorkerRuntimesFallback(features: AgentServerFeatures): AgentServerFeatures {
    const machine = this.lastServerFeatures?.workerRuntimes;
    return features.workerRuntimes === undefined && features.workerV1 === true && machine ? { ...features, workerRuntimes: machine } : features;
  }

  /**
   * Worker v1: a Worker of the agent, on its runtime and credential, failed a
   * turn with a used-up quota or a rejected sign-in. Recorded in the provider
   * limit ledger under the agent's own id, as its own failed turn would be, so
   * the agent (and every agent on the sign-in) learns the credential hit it.
   * The key and pool come from the Worker's own launch config
   * (`workerConfig`: another model may be another provider's or another
   * pool's): a limit in another pool is recorded in the Worker's pool, so it
   * holds only agents on that pool, and a rejected sign-in on another
   * provider (a Pi or OpenCode model of another `<provider>/`) is not the
   * agent's and is not recorded. Returns what was recorded.
   */
  recordWorkerTurnFailure(agentId: string, outcome: FailedTurn, workerConfig: AgentConfig, worker: { crossRuntime: boolean }): "provider_limit" | "credential_invalid" | null {
    const agent = this.agents.get(agentId);
    if (!agent || agent.stopping || !agent.committed) return null;
    const { diagnostic, failure } = classifiedFailure(outcome);
    const ownPool = this.providerLimitPool(agent);
    const workerPool = providerLimitPoolForAgent(agent.agentId, workerConfig);
    // Worker v1 step 2: the Worker host says whether it built this Worker from another runtime's defaults (never
    // inferred from the config's runtime): such a Worker's key and pool are its runtime's sign-in, never the agent's.
    const otherRuntime = worker.crossRuntime;
    if (failure === "auth") {
      // OAR classes `auth` from the runtime's own category, which can carry a status other than 401 (claude's
      // `authentication_failed` keeps the request's status, oar runtimes/claude/failure.js:85). A refusal with a
      // status that is not 401 (a 403 for a model the Worker chose) says nothing about the sign-in: not recorded.
      if (outcome.failure === "auth" && outcome.status !== undefined && outcome.status !== 401) return null;
      // A `provider:<id>` pool is a separate upstream sign-in; any other pool (a Claude window, an Antigravity family) is the one sign-in's.
      const otherProvider = !otherRuntime && workerPool !== ownPool && (workerPool?.startsWith("provider:") === true || ownPool?.startsWith("provider:") === true);
      if (otherProvider) return null;
      const failureEnvelope = outcome.reason ? buildRuntimeErrorDiagnosticEnvelope(outcome.reason) : null;
      const failureExcerpt = failureEnvelope?.eventAttrs.runtime_error_message_excerpt;
      const httpStatus = outcome.status ?? (typeof failureEnvelope?.spanAttrs.runtime_error_http_status === "number"
        ? failureEnvelope.spanAttrs.runtime_error_http_status
        : undefined);
      this.recordCredentialInvalid(agent, "user_reauth", failure, { config: workerConfig, crossRuntime: otherRuntime }, {
        runtime_error_class: diagnostic.errorClass,
        runtime_error_fingerprint: diagnostic.fingerprint,
        ...(httpStatus !== undefined ? { runtime_error_http_status: httpStatus } : {}),
        ...(typeof failureExcerpt === "string" && failureExcerpt.length > 0 ? { runtime_error_message_excerpt: failureExcerpt } : {}),
        ...(failureEnvelope?.spanAttrs.runtime_error_message_truncated ? { runtime_error_message_truncated: true } : {}),
      });
      return "credential_invalid";
    }
    if (failure !== "quota") return null;
    // Read as the Worker's runtime reports it (its own failure shapes), not the agent's.
    const limit = oarFailureProviderLimit(failure, outcome, workerConfig.runtime);
    if (!limit) return null;
    // A model window named for a Worker model of unknown window would land in the agent's own unknown-model pool: not the agent's.
    const otherModel = otherRuntime || (workerConfig.model?.trim() || null) !== (this.agentConfig(agent).model?.trim() || null);
    if (otherModel && providerLimitRecordPool(agent.agentId, workerConfig, limit) === claudeUnknownModelPool(agent.agentId)) return null;
    this.recordProviderLimit(agent, limit, failure, { config: workerConfig, crossRuntime: otherRuntime });
    if (!otherRuntime && workerPool === ownPool && limit.kind === "quota_exhausted" && providerLimitReportedResetInMs(limit, this.now()) === undefined) {
      this.waitForAccountUsageReset(agent, failure).catch((error) => logger.warn(`[Agent ${agent.agentId}] account usage read after a Worker's used-up quota failed: ${String(error)}`));
    }
    return "provider_limit";
  }

  /**
   * Worker v1 step 2: a used-up quota that holds now on the sign-in and pool
   * `config` (a Worker on another runtime) draws on, as its hits are
   * recorded (recordWorkerTurnFailure), with the reset time the runtime said
   * (null: none). A start on another runtime is refused on it before
   * anything starts.
   */
  workerQuotaUsedUp(agentId: string, config: AgentConfig): { resetsAt: string | null } | null {
    if (!this.agents.has(agentId)) return null;
    const now = this.now();
    const record = this.providerLimits.get(workerProviderLimitCredentialKey(agentId, config, true), now, providerLimitPoolForAgent(agentId, config));
    if (!record || record.untilMs <= now || record.providerLimitKind !== "quota_exhausted") return null;
    return { resetsAt: record.resetsAt ?? null };
  }

  /**
   * Worker v1 step 2: the sign-in a Worker on another runtime would use
   * (`config`) is recorded as rejected (the preflight's second check,
   * runtimePreflight.ts): a whole-credential finding, never one for a model.
   */
  workerCredentialInvalid(agentId: string, config: AgentConfig): boolean {
    const record = this.providerLimits.invalidFor(workerProviderLimitCredentialKey(agentId, config, true), config.model);
    return record !== undefined && record.invalidReason !== "user_model_access";
  }



  /** Worker v1: one of the agent's Workers started running or ended: an idle status line is said again, naming the running ones. */
  workersChanged(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent || !agent.committed || agent.stopping || !this.isCurrent(agent)) return;
    if (agent.last.activityKind !== "online" || agent.last.detailKind !== "idle") return;
    if (agent.last.detail !== "Idle" && !agent.last.detail.startsWith(IDLE_WITH_WORKERS_PREFIX)) return;
    const running = this.deps.runningWorkers?.(agentId) ?? [];
    // Said again only when the line changes (a Worker that never ran changes nothing).
    if ((running.length > 0 ? formatIdleWithWorkers(running) : "Idle") !== agent.last.detail) this.publish(agent, "online", "Idle", "idle");
  }

  /**
   * Worker v1: the agent's last live Worker ended. A recycle or idle stop its
   * Workers held off (`liveWorkers`) is decided again: the warm mark a turn
   * end would have made, and the cold-idle and idle-stop checks.
   */
  workersEnded(agentId: string): void {
    const agent = this.agents.get(agentId);
    const session = agent?.session;
    if (!agent || !session || !agent.committed || agent.stopping || (this.deps.liveWorkerCount?.(agentId) ?? 0) > 0) return;
    if (!this.warmRecycle.pending(agentId)) this.maybeMarkWarmRecycle(agent, session, agent.lastFailure === null);
    this.reconcile(agent, "signal");
  }

  getAgentStartAcceptance(agentId: string): AgentStartAcceptance {
    const agent = this.agents.get(agentId);
    if (agent?.committed) return { queueState: "running", queueDepth: 0, queueAgeMs: 0, processInstanceId: agent.processInstanceId };
    return { queueState: "starting", queueDepth: 0, queueAgeMs: 0 };
  }

  /** The agent is still this host's, and nobody asked it to stop. */
  private isCurrent(agent: HostedAgent): boolean {
    return !agent.stopping && this.agents.get(agent.agentId) === agent;
  }

  private checkpoint(agent: HostedAgent): void {
    if (!this.isCurrent(agent)) throw new LaunchStopped();
  }

  /**
   * Start (or rebind) an agent. Registers it synchronously, so
   * `getAgentStartAcceptance` reads `starting` right after the call.
   */
  start(request: AgentStartRequest): Promise<OarStartOutcome> {
    return this.startHosted(request, null);
  }

  /**
   * `start`, or (reconciler steps 9 and 10b) the host's own restart after an
   * ended session: it starts with the deliveries that session held (`carried`,
   * its first input takes them) and, after a crash, once its backoff is over
   * (`notBeforeMs`).
   */
  private startHosted(request: AgentStartRequest, restart: { carried: Delivery[]; notBeforeMs: number | null; untilLimitReleased?: boolean; localRestart?: boolean; sessionNotice?: TrajectoryEntry; sessionSwitchPromptNotice?: AxSurfaceText; extraLaunchIds?: readonly string[]; priorOpen?: PriorOpen } | null): Promise<OarStartOutcome> {
    const existing = this.agents.get(request.agentId);
    if (existing) return Promise.resolve(this.rebind(existing, request));
    const runtimeId = request.config.runtime || "claude";
    const initialLaunchIds: string[] = [];
    for (const id of [...(restart?.extraLaunchIds ?? []), ...(request.launchId ? [request.launchId] : [])]) {
      if (id && !initialLaunchIds.includes(id)) initialLaunchIds.push(id);
    }
    const agent: HostedAgent = {
      agentId: request.agentId,
      request,
      runtimeId,
      driver: getDriver(runtimeId),
      localRestart: Boolean(restart?.localRestart),
      committed: false,
      stopping: false,
      abort: new AbortController(),
      launchId: request.launchId || null,
      launchIds: initialLaunchIds,
      proxyLaunch: null,
      finished: Promise.resolve(),
      birthLaunchId: null,
      processInstanceId: randomUUID(),
      processOpened: false,
      launch: null,
      sessionCapabilities: null,
      session: null,
      serviceTier: null,
      serviceTierFallbackRecorded: false,
      pendingServiceTierFallbackDiagnostic: null,
      appliedReasoningEffort: null,
      effortObservedThroughSeq: -1,
      effortFallbackRecorded: false,
      pendingEffortFallbackDiagnostic: null,
      runtimeConfig: null,
      launchConfig: null,
      contextGeneration: null,
      agentLedgerPath: senderLedgerPath(this.deps.slockHome ?? resolveRaftHome(), request.agentId),
      passiveRenderTakeFailed: false,
      credentialReleased: false,
      capabilityWait: null,
      carried: [],
      heldFirstInputMessages: [],
      pending: [],
      // Only the host's own in-place restart carries the hold over; a server start never does.
      custodyAtStart: this.inPlaceRestarts.delete(request.agentId) && this.custodyHolds.has(request.agentId),
      trialAwaiting: null,
      pendingRenewTimer: null,
      delivered: new RecentDeliveryIds(this.deps.takenIdLimit ?? TAKEN_ID_LIMIT, TAKEN_ID_MAX_AGE_MS),
      unsubscribe: [],
      summary: null,
      activity: null,
      classifyTool: null,
      codexActivity: null,
      codexTraces: null,
      heartbeat: null,
      last: { activityKind: "working", detail: "Starting…", detailKind: "starting" },
      flushing: false,
      flushAgain: false,
      deliverSingly: 0,
      turn: {
        textEvents: 0,
        toolCalls: 0,
        runtimeErrors: 0,
        thinkingEvents: 0,
        deferredAntigravityWarningModelOutput: false,
        antigravityDeferredText: "",
        antigravityModelConfirmed: false,
      },
      steerHold: { compacting: false, refusals: 0, reconnecting: false },
      noticeHold: new OutstandingNoticeHold(),
      pendingModelSeen: [],
      seenSeqsByTarget: new Map(),
      visibleDelivery: new AgentVisibleDeliveryLedger({ now: () => this.now() }),
      steeredFocusBodies: [],
      turnStarts: 0,
      turnEnds: 0,
      turnEndCompaction: { arming: new TurnEndCompactionArming(), inFlight: null, lastSkipKey: null },
      catchupBatch: null,
      shownUnreadTargets: [],
      recycledFromSessionId: null,
      freshSessionAwaitingProgress: false,
      turnEndedReported: false,
      runtimeReadySent: false,
      processExitedSent: false,
      turnStartedAtMs: null,
      lastTurnProgressAtMs: null,
      nonProgressEventSinceProgress: false,
      providerLimitWait: null,
      providerLimitRecheckTimer: null,
      credentialInvalidVisibility: null,
      serverFeatures: null,
      startedSpec: null,
      credentialAccount: null,
      credentialAccountChanged: false,
      specRestartPendingSinceMs: null,
      pushAfterPlan: null,
      openToolCalls: new Map(),
      postTurnOpenTools: new Map(),
      taskRows: new OarTaskRows(() => this.now()),
      subagentWake: { resultUnread: false, lastTurnAborted: false },
      stallDeadline: null,
      openToolCapStoppedTurn: null,
      openToolCapAbortGrace: null,
      openedAtMs: null,
      launchTiming: { waitMs: null, prepareMs: null, openFirstAttemptAtMs: null, openEndedAtMs: null, openAttempts: 0 },
      openSteps: { first: restart?.priorOpen?.steps ?? null, last: null },
      listTimeoutCohort: restart?.priorOpen?.listTimeoutCohort ?? null,
      lastEventAtMs: null,
      modelOutput: false,
      turnOpen: false,
      nativeRunOpen: false,
      turnCutByExit: false,
      abortRequested: false,
      silentTurnEnding: false,
      turnAborts: null,
      trailingTurnUsage: new Map(),
      lastFailure: null,
      activeTurnFailedTurnTargets: extractFailedTurnTargets([
        ...(request.wakeMessage ? [request.wakeMessage] : []),
        ...(request.resumeMessages ?? []),
      ]),
      carriedSupersededFailedTurnTargets: [],
      pendingFailedTurnRetry: null,
      currentTurnHasManualRetry: false,
      carriedManualRetryTargets: false,
      currentTurnIsAutoRewake: false,
      currentTurnInputText: null,
      zeroProgressTransientRewake: null,
      deferredZeroProgressTransientRewake: null,
      startNotBeforeMs: restart?.notBeforeMs ?? null,
      startWait: restart?.untilLimitReleased ? { untilLimitReleased: true, end: null } : null,
      pastDrainHold: false,
      turnTrace: new OarTurnTrace({
        tokensFromTelemetry: runtimeId === "codex",
        limits: this.deps.turnSpanEventLimits,
        exitWaitMs: this.deps.turnExitWaitMs,
        extraEndAttrs: () => this.takePassiveRenderTraceAttrs(agent),
      }),
      nextTurn: null,
      ...(restart?.sessionNotice ? { sessionNotice: restart.sessionNotice } : {}),
      ...(restart?.sessionSwitchPromptNotice ? { sessionSwitchPromptNotice: restart.sessionSwitchPromptNotice } : {}),
    };
    if (restart) agent.pending.push(...restart.carried);
    this.agents.set(agent.agentId, agent);
    // #136: what the last launch reported pending keeps being renewed while this one starts.
    if (restart) this.reportPending(restart.carried);
    // Reconciler step 11: a config pushed before this start reached the host.
    const held = this.configRevisions.takeHeldPush(agent.agentId);
    if (held?.applies) {
      this.takePushedConfig(agent, held.push.config);
      this.deps.recordEvent("daemon.agent.config_push", { agentId: agent.agentId, revision: held.push.revision, outcome: "applied", stage: "registered", host: "oar" });
    } else if (held) {
      this.deps.recordEvent("daemon.agent.config_push", { agentId: agent.agentId, revision: held.push.revision, outcome: "held_dropped_stale", host: "oar" });
    }
    this.releaseCredentialInvalidForModelChange(agent.agentId, request.config);
    // Reconciler step 12: another runtime or model may work.
    this.exitStreaks.sticky.forgetUnusableModelUnless(agent.agentId, request.config.runtime || runtimeId, request.config.model);
    this.deps.recordEvent("daemon.agent.oar.start_requested", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: runtimeId,
      session_id_present: Boolean(request.config.sessionId),
    });
    const run = this.runStart(agent);
    agent.finished = run;
    return run;
  }

  private async runStart(agent: HostedAgent): Promise<OarStartOutcome> {
    const startedAt = this.now();
    try {
      await this.launch(agent);
      const endedAt = this.now();
      this.deps.recordEvent("daemon.agent.oar.started", {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: agent.runtimeId,
        launch_ms: endedAt - startedAt,
        ...launchTimingAttrs(agent.launchTiming, startedAt, endedAt),
        ...openStepTraceAttrs(agent.openSteps),
        ...(agent.listTimeoutCohort ? { list_timeout_cohort: agent.listTimeoutCohort } : {}),
        resumed: Boolean(agent.launch?.options.resume),
      });
      return { kind: "started" };
    } catch (error) {
      // Read before the undo below, which is no part of the launch.
      const failedAt = this.now();
      if (error instanceof LaunchStopped || !this.isCurrent(agent)) {
        this.detachStopped(agent);
        await this.abandonLaunch(agent);
        return this.cancelStart(agent);
      }
      const reason = error instanceof HandBack ? error.reason : `error:${errorName(error)}`;
      const agentMissing = isRunnerCredentialAgentMissing(error);
      if (!(error instanceof HandBack)) {
        if (agentMissing) {
          logger.warn(`[Agent ${agent.agentId}] OAR launch stopped: agent is no longer on this Computer (404 agent_missing)`);
        } else if (agent.localRestart) {
          logger.error(`[Agent ${agent.agentId}] OAR local restart failed: ${errorMessage(error)}`);
        } else {
          logger.error(`[Agent ${agent.agentId}] OAR launch failed; handing it to the legacy host: ${errorMessage(error)}`);
        }
      }
      await this.abandonLaunch(agent);
      // A stop that landed while the session was disposed wins: the start is
      // cancelled, never handed to the legacy host (its credential is revoked).
      if (!this.isCurrent(agent)) return this.cancelStart(agent);
      if (
        agent.recycledFromSessionId
        && reason !== "stale_dispatch"
        && reason !== "outcome_storage_blocked"
        && !(error instanceof HandBack && error.cause instanceof OarLaunchDeclined)
      ) {
        this.recordFailedWakeRecycleStart(agent, reason);
      }
      this.revokeLaunchOnlyCredential(agent);
      // An initial start whose runner credential mint returns 404 agent_missing
      // belongs to an agent that was deleted or moved off this Computer: stop
      // cleanly instead of checking resume retries or falling back to the legacy host.
      if (agentMissing && !agent.localRestart) {
        this.leaveCustody(agent, "stopped_start");
        for (const held of agent.pending.splice(0).map((delivery) => this.heldDelivery(delivery))) {
          if (held.context.mentionDelivery) held.context.onRejectedNoProcess?.();
          held.settle(false);
        }
        this.detachStopped(agent);
        return this.cancelStart(agent);
      }
      const missingResume = this.resumeSessionNotFound(agent, error);
      if (missingResume) return this.startAfterResumeSessionNotFound(agent, missingResume.sessionId, missingResume.cause, missingResume.archived);
      const elsewhere = this.resumeRefusedElsewhere(agent, error);
      if (elsewhere) return this.startAfterResumeElsewhere(agent, elsewhere);
      const codexProviderMismatch = this.codexResumeProviderMismatch(agent, error);
      if (codexProviderMismatch) return this.startCodexAfterProviderMismatch(agent, codexProviderMismatch);
      const codexInUse = this.codexResumeInUse(agent, error);
      if (codexInUse) return this.startCodexAfterInUse(agent, codexInUse);
      // #raft-feature-flag:#82: an in-place local restart (`restartAfterEnd`)
      // never hands off to the legacy host (`restartFailed` handles it and
      // records `exit_restart_failed` / `stall_restart_failed`), so do not
      // emit `daemon.agent.oar.fallback` for it.
      // #raft-feature-flag:#85: an expected pre-launch compatibility route
      // (`OarLaunchDeclined` with `prelaunchRoute: true`, e.g. Claude CLI < 2.1.280)
      // routes to the legacy host before spawning any session and is not an OAR fallback.
      const prelaunchRoute = error instanceof HandBack
        && error.cause instanceof OarLaunchDeclined
        && error.cause.prelaunchRoute;
      if (!agent.localRestart && !prelaunchRoute) {
        const fallbackCause = error instanceof HandBack ? error.cause : error;
        const fallbackRawMessage = fallbackCause !== undefined ? errorMessage(fallbackCause) : "";
        const fallbackDiagnostics = fallbackRawMessage ? buildRuntimeErrorDiagnosticEnvelope(fallbackRawMessage) : null;
        const fallbackExcerpt = fallbackDiagnostics?.eventAttrs.runtime_error_message_excerpt;
        this.deps.recordEvent("daemon.agent.oar.fallback", {
          agentId: agent.agentId,
          launchId: agent.launchId ?? undefined,
          runtime: agent.runtimeId,
          reason,
          held_count: agent.pending.length,
          ...launchTimingAttrs(agent.launchTiming, startedAt, failedAt),
          ...openStepTraceAttrs(agent.openSteps),
          ...(agent.listTimeoutCohort ? { list_timeout_cohort: agent.listTimeoutCohort } : {}),
          ...(error instanceof HandBack ? {} : { error_message: errorMessage(error).slice(0, 300) }),
          ...(error instanceof HandBack && /^(open|resume)_failed:/.test(reason) ? { open_failure_class: oarOpenFailureClass(error.cause) } : {}),
          ...(error instanceof HandBack ? refusedOptionFields(error.cause) : {}),
          ...(error instanceof HandBack ? oarRuntimeFailureTraceAttrs(error.cause) : {}),
          ...(error instanceof HandBack ? modelCatalogTraceAttrs(agent.launch?.options.model, error.cause) : {}),
          ...(fallbackDiagnostics
            ? {
              runtime_error_class: fallbackDiagnostics.spanAttrs.runtime_error_class,
              runtime_error_fingerprint: fallbackDiagnostics.spanAttrs.runtime_error_fingerprint,
              ...(fallbackDiagnostics.spanAttrs.runtime_error_http_status !== undefined
                ? { runtime_error_http_status: fallbackDiagnostics.spanAttrs.runtime_error_http_status }
                : {}),
              ...(typeof fallbackExcerpt === "string" && fallbackExcerpt.length > 0 ? { runtime_error_message_excerpt: fallbackExcerpt } : {}),
              ...(fallbackDiagnostics.spanAttrs.runtime_error_message_truncated ? { runtime_error_message_truncated: true } : {}),
            }
            : {}),
        }, error instanceof HandBack ? "ok" : "error");
      }
      // #136: departure from OAR custody (legacy fallback or failed local restart).
      // Use `stopped_start` on 404 agent_missing so custody releases as "stopped"
      // (and bypasses `inPlaceRestarts` if present).
      this.leaveCustody(agent, agentMissing ? "stopped_start" : (prelaunchRoute ? "prelaunch_route" : "fallback"));
      const held = agent.pending.splice(0).map((delivery) => this.heldDelivery(delivery));
      this.agents.delete(agent.agentId);
      const matchingSpentGrant = agent.spentRecoveryGrant
        && !agent.refusedAtGate
        && agent.request.recoveryGrant === agent.spentRecoveryGrant
        && agent.spentRecoveryGrant.launchId === agent.launchId
        ? agent.spentRecoveryGrant
        : undefined;
      return {
        kind: "fallback",
        reason,
        request: {
          ...agent.request,
          launchId: agent.launchId ?? undefined,
          ...(agent.refusedAtGate ? { recoveryGrant: null } : {}),
        },
        held,
        ...(matchingSpentGrant ? { spentRecoveryGrant: matchingSpentGrant } : {}),
        ...(prelaunchRoute ? { prelaunchRoute: true } : {}),
        ...(error instanceof HandBack
          ? {
            ...(error.cause !== undefined ? { cause: error.cause } : {}),
            ...(error.refusal ? { refusal: error.refusal } : {}),
            ...(error.failHere ? { failHere: error.failHere } : {}),
            ...(error.failHereReason ? { failHereReason: error.failHereReason } : {}),
          }
          : { cause: error }),
      };
    }
  }

  /**
   * Unresumable stored session on resume:
   * - Cursor SDK (`agent-<uuid>`, #oar-raft:#10): `resume_failed:SessionNotFoundError`
   *   starts a new SDK session here (row D4). Any other Cursor SDK resume failure
   *   fails the start and keeps the session (`failHere`).
   * - Claude Code (#oar-raft:#48): `resume_failed:SessionNotFoundError` (Claude
   *   rejected `--resume=<id>` with `No conversation found with session ID` or a
   *   non-UUID id) starts a fresh OAR Claude session here instead of handing back.
   * - Codex (#proj-raft-computer:#133, OAR-only since 1.25.8): OAR throws
   *   `SessionNotFoundError` only when `thread/resume` returns `-32600`
   *   `"no rollout found for thread id"`, and `SessionUnavailableError` with
   *   `reason: "archived"` only when `thread/resume` returns `-32600`
   *   `"session <id> is archived."`. Neither can ever be resumed again, so start
   *   a fresh Codex session with a visible notice. `SessionUnavailableError` with
   *   `reason: "in_use"` (active writer, #proj-raft-computer:#151) retries in
   *   place with backoff (`CODEX_RESUME_IN_USE_BACKOFF_MS`) and, if
   *   still locked after the cap, detaches onto a fresh session via
   *   `codexResumeInUse` / `startCodexAfterInUse` without touching the external
   *   thread. All other resume failures stay on the fallback path without
   *   invalidating the session.
   */
  private resumeSessionNotFound(agent: HostedAgent, error: unknown): { sessionId: string; cause: string; archived: boolean } | null {
    if (!(error instanceof HandBack)) return null;
    const sessionId = agent.launch?.options.resume;
    if (!sessionId) return null;
    if (error.reason === "resume_failed:SessionNotFoundError") {
      if (agent.runtimeId === "cursor" && isCursorSdkSessionId(sessionId)) {
        return { sessionId, cause: errorName(error.cause), archived: false };
      }
      if (agent.runtimeId === "claude" || agent.runtimeId === "codex" || agent.launch?.newSessionOnResumeNotFound === true) {
        return { sessionId, cause: errorName(error.cause), archived: false };
      }
      return null;
    }
    if (
      agent.runtimeId === "codex"
      && error.reason === "resume_failed:SessionUnavailableError"
      && (error.cause as { reason?: unknown } | null)?.reason === "archived"
    ) {
      return { sessionId, cause: "SessionUnavailableError:archived", archived: true };
    }
    return null;
  }

  /**
   * The new session after `resumeSessionNotFound`: the same start (its
   * launch, wake and held deliveries) with no session, so its first input is
   * a fresh session's (with standing prompt / startup context). The server
   * forgets the old session; the new session's Activity Log says why.
   */
  private startAfterResumeSessionNotFound(agent: HostedAgent, sessionId: string, cause: string, archived = false): Promise<OarStartOutcome> {
    const { agentId } = agent;
    const launchId = agent.launchId ?? undefined;
    const label = agent.runtimeId === "cursor" ? "Cursor" : runtimeDisplayName(agent.runtimeId);
    const logLabel = agent.runtimeId === "cursor" ? "Cursor SDK" : label;
    logger.warn(`[Agent ${agentId}] ${logLabel} session ${sessionId} could not be resumed (${cause}); starting a new session`);
    this.deps.recordEvent("daemon.agent.oar.resume_failed_new_session", { agentId, launchId, runtime: agent.runtimeId, failure: cause }, "error");
    if (agent.contextGeneration) rememberSessionContext(agent.contextGeneration.transportDir, sessionId, null);
    this.deps.sendToServer({ type: "agent:session:invalidate", agentId, sessionId, ...(launchId ? { launchId } : {}), reason: "missing" });
    // #136: restarted in place on a new session: a stated hold is kept (no release, no trial at once).
    this.inPlaceRestarts.add(agentId);
    this.leaveCustody(agent, "resume_restart");
    const carried = agent.pending.splice(0);
    this.agents.delete(agentId);
    if (agent.spentRecoveryGrant && agent.request.recoveryGrant === agent.spentRecoveryGrant && agent.spentRecoveryGrant.launchId === agent.launchId) {
      this.deps.gate?.restoreRecoveryGrant?.(agent.spentRecoveryGrant);
    }
    return this.startHosted(
      { ...agent.request, launchId, config: { ...agent.request.config, sessionId: null } },
      {
        carried,
        notBeforeMs: null,
        localRestart: agent.localRestart,
        priorOpen: priorOpenOf(agent),
        sessionNotice: {
          kind: "system",
          title: `New ${label} session`,
          text: archived
            ? `Stored ${label} session ${sessionId} was archived and could not be resumed, so this agent started a new ${label} session. Earlier runtime context may not be restored; its memory and Raft history are unchanged.`
            : `Stored ${label} session ${sessionId} could not be resumed, so this agent started a new ${label} session. Earlier runtime context may not be restored; its memory and Raft history are unchanged.`,
        },
      },
    );
  }

  /**
   * OpenCode 2.x (`OarLaunch.newSessionOnResumeElsewhere`): OAR refused the
   * resume because the session lives in another directory than the agent's
   * workspace (`UnsupportedOptionError` on `cwd`). Sessions made before
   * #14872 ran with the daemon's `$PWD`. The driver could reopen such a
   * session only in that other directory, so it is not handed back: a new
   * session starts here. So does one 2.x doesn't list at all (`not_listed`:
   * mostly a 1.x session after an upgrade, which oarOpencodeLaunch.ts offers
   * OAR rather than refusing it). Antigravity: when `agy` doesn't list the
   * session (`not_listed`, a legacy driver id) or lists it under another folder
   * (`other_cwd`, #proj-raft-computer:#151).
   * Any other open failure is handed back as before.
   */
  private resumeRefusedElsewhere(agent: HostedAgent, error: unknown): { sessionId: string; reason: string | undefined } | null {
    const launch = agent.launch;
    if (!launch || !(error instanceof HandBack) || error.reason !== "resume_failed:UnsupportedOptionError") return null;
    const cause = error.cause as { option?: unknown; reason?: unknown } | undefined;
    if (cause?.option !== "cwd") return null;
    // OAR 0.108+ `ResumeCwdError`: why the directory couldn't be confirmed.
    const reason = typeof cause.reason === "string" ? cause.reason : undefined;
    const allowed =
      launch.newSessionOnResumeElsewhere === true
      || (launch.newSessionOnResumeConfirmedElsewhere === true && (reason === "other_cwd" || reason === "not_listed"))
      || (launch.newSessionOnResumeNotListed === true && reason === "not_listed");
    const sessionId = launch.options.resume;
    return allowed && sessionId ? { sessionId, reason } : null;
  }

  /**
   * The new session after `resumeRefusedElsewhere`: the same start with no
   * session (its first input a fresh session's). The server forgets the old
   * session (`runtime_host_migration`); the new session's Activity Log says
   * why, as for a Cursor CLI session left behind (not an error).
   */
  private startAfterResumeElsewhere(agent: HostedAgent, refused: { sessionId: string; reason: string | undefined }): Promise<OarStartOutcome> {
    const { agentId } = agent;
    const { sessionId } = refused;
    const launchId = agent.launchId ?? undefined;
    logger.warn(`[Agent ${agentId}] ${agent.runtimeId} session ${sessionId} can't be resumed in the agent's workspace (${refused.reason ?? "cwd"}); starting a new session`);
    this.deps.recordEvent("daemon.agent.oar.resume_elsewhere_new_session", { agentId, launchId, runtime: agent.runtimeId, resume_cwd_reason: refused.reason });
    this.deps.sendToServer({ type: "agent:session:invalidate", agentId, sessionId, ...(launchId ? { launchId } : {}), reason: "runtime_host_migration" });
    // #136: restarted in place on a new session: a stated hold is kept (no release, no trial at once).
    this.inPlaceRestarts.add(agentId);
    this.leaveCustody(agent, "resume_restart");
    const carried = agent.pending.splice(0);
    this.agents.delete(agentId);
    if (agent.spentRecoveryGrant && agent.request.recoveryGrant === agent.spentRecoveryGrant && agent.spentRecoveryGrant.launchId === agent.launchId) {
      this.deps.gate?.restoreRecoveryGrant?.(agent.spentRecoveryGrant);
    }
    return this.startHosted(
      { ...agent.request, launchId, config: { ...agent.request.config, sessionId: null } },
      {
        carried,
        notBeforeMs: null,
        localRestart: agent.localRestart,
        priorOpen: priorOpenOf(agent),
        sessionNotice: agent.runtimeId === "antigravity"
          ? { kind: "system", title: "New Antigravity session", text: refused.reason === "other_cwd" ? ANTIGRAVITY_SESSION_ELSEWHERE_TEXT : ANTIGRAVITY_SESSION_NOT_LISTED_TEXT }
          : agent.runtimeId === "grok"
            ? { kind: "system", title: "New Grok Build session", text: GROK_SESSION_UNRESUMABLE_TEXT }
            : { kind: "system", title: "New OpenCode session", text: refused.reason === "not_listed" ? OPENCODE_SESSION_NOT_LISTED_TEXT : OPENCODE_SESSION_ELSEWHERE_TEXT },
      },
    );
  }

  /**
   * #wg-ax:#3: Codex refuses `thread/resume` when the machine's configured
   * model provider changed since the session was created (for example `openai`
   * -> `custom`). Retrying the same session ID will fail on every wake, so
   * invalidate it and start a fresh session with a visible Activity Log notice.
   */
  private codexResumeProviderMismatch(
    agent: HostedAgent,
    error: unknown,
  ): { sessionId: string; mismatch: CodexResumeProviderMismatch } | null {
    if (agent.runtimeId !== "codex" || !(error instanceof HandBack) || !error.reason.startsWith("resume_failed:")) return null;
    const sessionId = agent.launch?.options.resume;
    if (!sessionId) return null;
    const mismatch = parseCodexResumeProviderMismatch(error.cause);
    return mismatch ? { sessionId, mismatch } : null;
  }

  private startCodexAfterProviderMismatch(
    agent: HostedAgent,
    refused: { sessionId: string; mismatch: CodexResumeProviderMismatch },
  ): Promise<OarStartOutcome> {
    const { agentId } = agent;
    const { sessionId, mismatch } = refused;
    const launchId = agent.launchId ?? undefined;
    logger.warn(
      `[Agent ${agentId}] Codex session ${sessionId} rejected on resume due to model provider change (${mismatch.reason}${mismatch.sessionProvider ? `:${mismatch.sessionProvider}` : ""}${mismatch.currentProvider ? `->${mismatch.currentProvider}` : ""}); starting a new session`,
    );
    this.deps.recordEvent("daemon.agent.oar.resume_provider_mismatch_new_session", {
      agentId,
      launchId,
      runtime: agent.runtimeId,
      mismatch_reason: mismatch.reason,
      ...(mismatch.sessionProvider ? { session_provider: mismatch.sessionProvider } : {}),
      ...(mismatch.currentProvider ? { current_provider: mismatch.currentProvider } : {}),
    });
    this.lastSessions.write(agentId, agent.runtimeId, sessionId);
    this.deps.sendToServer({ type: "agent:session:invalidate", agentId, sessionId, ...(launchId ? { launchId } : {}), reason: "provider_replay_rejected" });
    // #136: restarted in place on a new session: a stated hold is kept (no release, no trial at once).
    this.inPlaceRestarts.add(agentId);
    this.leaveCustody(agent, "resume_restart");
    const carried = agent.pending.splice(0);
    this.agents.delete(agentId);
    if (agent.spentRecoveryGrant && agent.request.recoveryGrant === agent.spentRecoveryGrant && agent.spentRecoveryGrant.launchId === agent.launchId) {
      this.deps.gate?.restoreRecoveryGrant?.(agent.spentRecoveryGrant);
    }
    return this.startHosted(
      { ...agent.request, launchId, config: { ...agent.request.config, sessionId: null } },
      {
        carried,
        notBeforeMs: null,
        localRestart: agent.localRestart,
        priorOpen: priorOpenOf(agent),
        sessionNotice: {
          kind: "system",
          title: "New Codex session",
          text: codexResumeProviderMismatchNotice(mismatch),
        },
      },
    );
  }

  /**
   * #proj-raft-computer:#151: Codex `thread/resume` returned `-32600`
   * `"thread <id> already has an active writer"` (`SessionUnavailableError`,
   * `reason: "in_use"`) across the full exponential backoff schedule (`5s ->
   * 15s -> 45s`). Leave the user's Codex thread untouched and open a fresh
   * session for the agent instead of looping every ~80s.
   */
  private codexResumeInUse(
    agent: HostedAgent,
    error: unknown,
  ): { sessionId: string; attempts: number; totalBackoffMs: number } | null {
    if (agent.runtimeId !== "codex" || !(error instanceof HandBack) || error.reason !== "resume_failed:SessionUnavailableError") return null;
    const sessionId = agent.launch?.options.resume;
    if (!sessionId || !isCodexResumeInUseError(agent.runtimeId, sessionId, error.cause)) return null;
    const exhausted = agent.codexInUseExhausted;
    if (!exhausted || exhausted.sessionId !== sessionId) return null;
    return exhausted;
  }

  private rememberDetachedInUseSession(agentId: string, sessionId: string): void {
    let detached = this.detachedInUseSessions.get(agentId);
    if (!detached) {
      detached = new Set<string>();
      this.detachedInUseSessions.set(agentId, detached);
    }
    detached.add(sessionId);
    while (detached.size > 16) {
      const oldest = detached.values().next().value;
      if (oldest === undefined) break;
      detached.delete(oldest);
    }
  }

  /**
   * #proj-raft-computer:#151: pure check inside the `do...while` request
   * settlement loop — returns the detached Codex sessionId if this start's
   * config still names one, without performing side effects until the loop
   * settles.
   */
  private findDetachedInUseSessionId(agent: HostedAgent, config: AgentConfig): string | null {
    if (agent.runtimeId !== "codex" || !config.sessionId) return null;
    const detached = this.detachedInUseSessions.get(agent.agentId);
    return detached?.has(config.sessionId) ? config.sessionId : null;
  }

  private startCodexAfterInUse(
    agent: HostedAgent,
    refused: { sessionId: string; attempts: number; totalBackoffMs: number },
  ): Promise<OarStartOutcome> {
    const { agentId } = agent;
    const { sessionId, attempts, totalBackoffMs } = refused;
    const launchId = agent.launchId ?? undefined;
    logger.warn(
      `[Agent ${agentId}] Codex session ${sessionId} remained in use after ${attempts} attempts (${totalBackoffMs}ms backoff); detaching to a fresh session without touching the external thread`,
    );
    this.rememberDetachedInUseSession(agentId, sessionId);
    this.deps.recordEvent("daemon.agent.oar.resume_in_use_new_session", {
      agentId,
      launchId,
      runtime: agent.runtimeId,
      attempts,
      total_backoff_ms: totalBackoffMs,
    });
    if (agent.contextGeneration) rememberSessionContext(agent.contextGeneration.transportDir, sessionId, null);
    this.lastSessions.write(agentId, agent.runtimeId, sessionId);
    this.deps.sendToServer({ type: "agent:session:invalidate", agentId, sessionId, ...(launchId ? { launchId } : {}), reason: "session_in_use" });
    // #136: restarted in place on a new session: a stated hold is kept (no release, no trial at once).
    this.inPlaceRestarts.add(agentId);
    this.leaveCustody(agent, "resume_restart");
    const carried = agent.pending.splice(0);
    this.agents.delete(agentId);
    if (agent.spentRecoveryGrant && agent.request.recoveryGrant === agent.spentRecoveryGrant && agent.spentRecoveryGrant.launchId === agent.launchId) {
      this.deps.gate?.restoreRecoveryGrant?.(agent.spentRecoveryGrant);
    }
    const sameOrEmptySession = !agent.request.config.sessionId || agent.request.config.sessionId === sessionId;
    const keepCodexNotices = (agent.request.config.runtime || "claude") === "codex" && sameOrEmptySession;
    return this.startHosted(
      {
        ...agent.request,
        launchId,
        config: sameOrEmptySession ? { ...agent.request.config, sessionId: null } : agent.request.config,
      },
      {
        carried,
        notBeforeMs: null,
        localRestart: agent.localRestart,
        priorOpen: priorOpenOf(agent),
        extraLaunchIds: agent.launchIds,
        ...(keepCodexNotices
          ? {
            sessionNotice: codexResumeInUseActivityNotice(sessionId),
            sessionSwitchPromptNotice: codexResumeInUsePromptNotice(sessionId),
          }
          : {}),
      },
    );
  }

  /**
   * Stopped before any runtime ran: the launches this start took on are
   * cancelled. A launch accepted for the agent after the stop is not this
   * start's: its own start runs it.
   */
  private cancelStart(agent: HostedAgent): OarStartOutcome {
    for (const launchId of agent.launchIds) this.deps.launches.settleNotSpawned(agent.agentId, launchId, "cancelled");
    this.deps.recordEvent("daemon.agent.oar.start_cancelled", { agentId: agent.agentId, launchId: agent.launchId ?? undefined });
    return { kind: "stopped" };
  }

  /**
   * A stopped start no longer holds the agent while it undoes its launch: the
   * next start is a new start (the router may send it to either host), never
   * a rebind onto this one. A new OAR start waits for this unwind first.
   */
  private detachStopped(agent: HostedAgent): void {
    agent.stopping = true;
    if (agent.session) this.codexRealtime.stopForAgent(agent.agentId, "session_ended", agent.session);
    if (this.agents.get(agent.agentId) !== agent) return;
    this.agents.delete(agent.agentId);
    this.trackUnwind(agent.agentId, agent.finished);
  }

  /**
   * A launch the agent no longer holds is still being undone (an uncommitted
   * start's unwind, a committed session's dispose): the next start, on either
   * host, and a waiting stop wait for it (`unwound`).
   */
  private trackUnwind(agentId: string, work: Promise<unknown>): void {
    // A start stopped while it waited for an earlier unwind ends before that
    // unwind does: the agent is unwound once both are.
    const earlier = this.unwinding.get(agentId);
    const unwound = Promise.allSettled(earlier ? [earlier, work] : [work]).then(() => {});
    this.unwinding.set(agentId, unwound);
    void unwound.then(() => { if (this.unwinding.get(agentId) === unwound) this.unwinding.delete(agentId); });
  }

  /**
   * Undo an uncommitted launch: no runtime is left, nothing was reported
   * spawned. The runner credential stays (the start's config carries it and
   * the legacy host may run the start with it); a stop revokes it.
   */
  private async abandonLaunch(agent: HostedAgent): Promise<void> {
    agent.capabilityWait?.cancel();
    this.clearProviderLimitWait(agent);
    agent.abort.abort();
    for (const unsubscribe of agent.unsubscribe.splice(0)) unsubscribe();
    const session = agent.session;
    agent.session = null;
    agent.serviceTier = null;
    agent.pendingServiceTierFallbackDiagnostic = null;
    agent.appliedReasoningEffort = null;
    agent.effortObservedThroughSeq = -1;
    agent.effortFallbackRecorded = false;
    agent.pendingEffortFallbackDiagnostic = null;
    agent.noticeHold.reset();
    this.dropPendingModelSeen(agent, "session_changed");
    agent.seenSeqsByTarget.clear();
    agent.visibleDelivery.clearAgent(agent.agentId);
    if (session) await this.disposeSession(agent, session, "abandoned_launch");
    // Only this launch's proxies: a start that came after a stop may hold its own.
    if (agent.proxyLaunch) cleanupLaunchProxiesForLaunch(agent.agentId, agent.proxyLaunch.launchId);
    agent.proxyLaunch = null;
    // Clear contextId while keeping `transportDir` so failed-resume recovery
    // callers (`rememberSessionContext(..., null)`) can still forget the session.
    if (agent.contextGeneration) agent.contextGeneration.contextId = null;
    // The carried deliveries were never taken: back to the front.
    agent.pending.unshift(...agent.carried.splice(0));
    if (agent.processOpened && this.deps.gate && this.deps.daemonInstanceId()) {
      this.deps.gate.processNotStarted(agent.agentId, agent.processInstanceId);
    }
    agent.processOpened = false;
    if (agent.stopping) {
      this.revokeCredential(agent);
      this.dropHeld(agent, "stopped_start");
      if (this.agents.get(agent.agentId) === agent) this.agents.delete(agent.agentId);
    }
  }

  private heldDelivery(delivery: Delivery): HeldDelivery {
    const contexts = delivery.contexts;
    const context: AgentDeliveryContext = {
      ...contexts[0],
      onMentionTransition: (stage, outcome) => { for (const each of contexts) each.onMentionTransition?.(stage, outcome); },
      onMentionTerminalError: (code) => { for (const each of contexts) each.onMentionTerminalError?.(code); },
      onMentionAck: () => { for (const each of contexts) each.onMentionAck?.(); },
      onRejectedNoProcess: () => { for (const each of contexts) each.onRejectedNoProcess?.(); },
    };
    const droppedAppEventIds = this.droppedAppEventIds(delivery);
    return { message: delivery.message, context, ...(droppedAppEventIds.length > 0 ? { droppedAppEventIds } : {}), settle: (accepted) => delivery.settle(accepted) };
  }

  private async launch(agent: HostedAgent): Promise<void> {
    const { agentId } = agent;
    const workingDirectory = this.agentWorkingDirectory(agentId);
    // A stopped start of this agent may still be undoing its launch (session,
    // open record, proxies): this one starts after it, unless it is stopped
    // first.
    if (this.isUnwinding(agentId)) {
      await this.unwound(agentId, agent.abort.signal);
      this.checkpoint(agent);
    }
    // Reconciler step 5: nor while a stopped legacy process of the agent is
    // still exiting (bounded by the legacy host's stop grace).
    if (this.deps.legacyRuntimeExited) {
      await this.deps.legacyRuntimeExited(agentId, agent.abort.signal);
      this.checkpoint(agent);
    }
    // #oar-raft:#10: a Computer signed in to the Cursor CLI only keeps the
    // driver, silently (the router traces the reason), before anything ran.
    // An unreadable status never hands back an agent whose session is the
    // SDK's: the driver would drop that session. That start fails here, and
    // the next one reads the status again.
    if (agent.runtimeId === "cursor") {
      // #116: on a SEA, nothing loads the SDK before its install is verified.
      await this.cursorSdkGate(agent, workingDirectory);
      const signIn = await this.cursorSignIn(agent.request);
      this.checkpoint(agent);
      if (signIn === "signed_out") {
        // #proj-runtime:#118: the driver would spawn a `cursor-agent` that is
        // not there and crash (ENOENT), counted toward the server's wake
        // breaker. Failed here instead, saying how to sign in, uncounted:
        // once signed in, the next start runs with nothing to lift.
        if (!this.cursorCliPresent(agent.request, workingDirectory)) {
          throw new HandBack("cursor_sdk_signed_out_no_cli", undefined, { failHere: CURSOR_SIGNED_OUT_NO_CLI_TEXT, failHereReason: "runtime_signed_out" });
        }
        throw new HandBack("cursor_sdk_signed_out");
      }
      if (signIn === "unknown") {
        throw new HandBack("cursor_sdk_status_unknown", undefined, isCursorSdkSessionId(agent.request.config.sessionId)
          ? { failHere: CURSOR_SIGN_IN_UNREADABLE_TEXT }
          : undefined);
      }
    }
    // Reconciler step 10b: a restart after a crash waits out the crash
    // streak's backoff here, registered: a server start meanwhile rebinds
    // onto it, a delivery is held for it, a stop cancels it.
    // A provider limit's wait ends with the limit, also when it was released
    // while the ended session was still being undone.
    const limitReleased = agent.startWait?.untilLimitReleased === true && this.activeProviderLimit(agent) === null;
    if (agent.startNotBeforeMs !== null && agent.startNotBeforeMs > this.now() && !limitReleased) {
      const waitFrom = this.now();
      await this.restartBackoff(agent, agent.startNotBeforeMs - this.now());
      this.noteLaunchWait(agent, waitFrom);
      this.checkpoint(agent);
    }
    agent.startWait = null;
    // Reconciler step 13: a drain holds the spawn (the start stays
    // registered: a delivery is held for it, a rebind lands on it, a stop
    // cancels it); its end lets it go on. A drain of one agent (step 14)
    // holds no start.
    if (this.drain.holdingStarts) {
      this.deps.recordEvent("daemon.agent.oar.start_held_for_drain", { agentId, launchId: agent.launchId ?? undefined });
      const waitFrom = this.now();
      await this.drain.startsReleased(agent.abort.signal);
      this.noteLaunchWait(agent, waitFrom);
      this.checkpoint(agent);
    }
    agent.pastDrainHold = true;
    await initializeLaunchWorkspace(workingDirectory, agentId, agent.request.config, this.deps.workspaceOwnerServerId?.() ?? null);
    this.checkpoint(agent);
    // #201: the leftovers are handled before the runtime starts (and the parent can start a Worker).
    try {
      await this.deps.onAgentWorkspaceOwned?.(agentId);
    } catch (error) {
      // Not in the launch's way: what is left is taken at the agent's next launch here.
      this.deps.recordEvent("daemon.worker.leftovers_launch_wait_failed", { agentId, launchId: agent.launchId ?? undefined }, "error");
      logger.warn(`[Agent ${agentId}] Worker leftovers not handled before launch: ${errorMessage(error)}`);
    }
    this.checkpoint(agent);

    // RFC 071: the same gate the legacy spawn passes. Held until this
    // connection's capability is confirmed; a stop cancels the wait.
    const gate = this.deps.daemonInstanceId() ? this.deps.gate : null;
    if (gate) {
      const wait = gate.waitForCapability();
      agent.capabilityWait = wait;
      const confirmed = await wait.confirmed;
      agent.capabilityWait = null;
      this.checkpoint(agent);
      if (!confirmed) throw new LaunchStopped();
      // Spend any admitted human start's recovery grant at this gate; if the
      // gate admits the launch and OAR later hands back to the legacy host,
      // the router restores the grant before forwarding to legacy.
      const recoveryGrant = agent.request.recoveryGrant;
      const refusal = gate.startRefusal(agentId, agent.launchId, recoveryGrant);
      if (refusal) {
        agent.refusedAtGate = true;
        throw new HandBack("start_refused", refusal);
      }
      agent.pastStartGate = true;
      if (recoveryGrant) agent.spentRecoveryGrant = recoveryGrant;
    }

    // A rebind before the first input is built replaces this start's request
    // (`rebind`): the launch is planned on the latest one, read again after
    // the last wait before the first input. A rebind after that adds its
    // launch and its wake (a delivery); its config, unread summary and resume
    // input do not change the launch, as on a legacy start already spawning.
    let request: AgentStartRequest;
    let runtimeConfig: AgentConfig;
    let deprecatedMigrations: Array<{ key: string; traceparent?: string; source: "agent_config" | "wake_message" | "runtime_profile_message" }> = [];
    let wakeRecycle: Awaited<ReturnType<typeof planWakeSessionRecycle>>;
    const readActiveState = (req: AgentStartRequest, pendingCount: number): PanelActiveState | null => {
      const workers = this.deps.holdingWorkers?.(agentId) ?? [];
      const procJobs = this.deps.runningProcJobs?.(agentId) ?? [];
      const omitTasks = Boolean(
        (req.openTasks?.tasks.length ?? 0) > 0
        && !req.wakeMessage
        && !req.resumePrompt
        && !(req.resumeMessages && req.resumeMessages.length > 0)
        && pendingCount === 0,
      );
      return buildPanelActiveState({
        workers,
        procJobs,
        workbench: req.activeWorkbench,
        omitTasks,
      });
    };
    // §6.5: a warm-recycle stop remembered for this agent is taken by this
    // start, whatever it decides (a resume for any other reason forgets it).
    const warmStop = this.warmRecycle.takeStopped(agentId);
    let detachedInUseSessionId: string | null = null;
    do {
      request = agent.request;
      deprecatedMigrations = [];
      runtimeConfig = this.withoutCodexThreadOfOtherAccess(agent, this.withoutSessionStartedOnOtherSpec(agent, withLocalRuntimeContext(request.config, agentId, workingDirectory)), workingDirectory);
      detachedInUseSessionId = this.findDetachedInUseSessionId(agent, runtimeConfig);
      if (detachedInUseSessionId) {
        runtimeConfig = { ...runtimeConfig, sessionId: null };
      }
      if (runtimeConfig.runtimeProfileControl?.kind === "migration") {
        deprecatedMigrations.push({ key: runtimeConfig.runtimeProfileControl.key, source: "agent_config" });
        runtimeConfig = { ...runtimeConfig, runtimeProfileControl: null };
      }
      // #wg-ax:#3: an explicit session reset (or spec drop) clears any
      // failed-recycle hold recorded for an earlier session.
      if (!runtimeConfig.sessionId) this.wakeRecycleFailures.clear(agentId);
      const pendingVisible = agent.pending
        .filter((delivery) => !delivery.rawInput && !delivery.contexts.some((context) => context.transient))
        .map((delivery) => delivery.message);
      const wakePriorityTargets = priorityTargetsFromStartupMessages({
        wakeMessage: request.wakeMessage && !isServerContextMessage(request.wakeMessage) ? request.wakeMessage : undefined,
        resumeMessages: request.resumeMessages?.filter((message) => !isServerContextMessage(message)),
        startingInboxMessages: pendingVisible,
      });
      // RFC 070: at a cold wake with a large prior context, retire the session.
      wakeRecycle = await planWakeSessionRecycle({
        config: runtimeConfig,
        hasResumePrompt: Boolean(request.resumePrompt),
        nowMs: this.now(),
        ...(this.deps.runtimeSessionHomeDir ? { homeDir: this.deps.runtimeSessionHomeDir } : {}),
        // #wg-ax task #3, #proj-runtime:#54: facts and panel from this host's
        // session summary when OAR declared the context size for the
        // installation that wrote it (summarySuppliesResumeFacts).
        readSessionSummary: () => this.sessionSummaries.read(agentId),
        warmStop,
        priorRecycleFailed: this.wakeRecycleFailures.hasFailed(agentId, runtimeConfig.sessionId),
        priorityTargets: wakePriorityTargets,
        activeState: readActiveState(request, pendingVisible.length),
      });
      this.checkpoint(agent);
    } while (agent.request !== request);

    if (detachedInUseSessionId) {
      const launchId = agent.launchId ?? undefined;
      logger.info(`[Agent ${agentId}] Skipping detached in-use Codex session ${detachedInUseSessionId}; leaving thread for external writer and opening a fresh session`);
      this.deps.sendToServer({ type: "agent:session:invalidate", agentId, sessionId: detachedInUseSessionId, ...(launchId ? { launchId } : {}), reason: "session_in_use" });
      if (!agent.sessionNotice) agent.sessionNotice = codexResumeInUseActivityNotice(detachedInUseSessionId);
      if (!agent.sessionSwitchPromptNotice) agent.sessionSwitchPromptNotice = codexResumeInUsePromptNotice(detachedInUseSessionId);
    }

    let wakeMessage = request.wakeMessage;
    let resumeMessages = request.resumeMessages;
    const wakeRuntimeProfile = wakeMessage ? runtimeProfileNotificationFromMessage(wakeMessage) : null;
    if (wakeRuntimeProfile?.kind === "migration") {
      deprecatedMigrations.push({
        key: wakeRuntimeProfile.key,
        traceparent: wakeMessage?.traceparent,
        source: "wake_message",
      });
      wakeMessage = undefined;
    }
    if (resumeMessages?.some((message) => runtimeProfileNotificationFromMessage(message)?.kind === "migration")) {
      const kept: AgentMessage[] = [];
      for (const message of resumeMessages) {
        const notification = runtimeProfileNotificationFromMessage(message);
        if (notification?.kind === "migration") {
          deprecatedMigrations.push({ key: notification.key, traceparent: message.traceparent, source: "runtime_profile_message" });
        } else {
          kept.push(message);
        }
      }
      resumeMessages = kept;
    }
    const injectedRuntimeProfileControl = runtimeConfig.runtimeProfileControl ?? null;
    // task #26: server context rides ahead of the first input, never as a wake.
    if (wakeMessage && isServerContextMessage(wakeMessage)) {
      this.holdServerContext(agentId, wakeMessage);
      wakeMessage = undefined;
    }
    if (resumeMessages?.some(isServerContextMessage)) {
      for (const message of resumeMessages.filter(isServerContextMessage)) this.holdServerContext(agentId, message);
      resumeMessages = resumeMessages.filter((message) => !isServerContextMessage(message));
    }

    const driver = agent.driver;
    // A warm stop this start resumed anyway (a resume prompt, a runtime-profile
    // control, unknown facts): marking that session again would stop it after
    // every turn end only for the next start to resume it again.
    if (warmStop && wakeRecycle.action === "resume") this.warmRecycle.decline(agentId, warmStop.sessionId);
    if (wakeRecycle.action === "resume") {
      this.deps.recordEvent("daemon.agent.wake_recycle_skipped", {
        agentId,
        runtime: runtimeConfig.runtime ?? "claude",
        reason: wakeRecycle.reason,
        has_session: Boolean(runtimeConfig.sessionId),
        ...(wakeRecycle.thresholds ? recycleThresholdTraceAttrs(wakeRecycle.thresholds) : {}),
        ...(warmStop ? { warm_stop_dropped: true, band: warmStop.band } : {}),
        host: "oar",
      });
    }
    // Reconciler step 8a: the last session rule, from the plan's facts.
    const wakeChoice = chooseSession({ sessionId: runtimeConfig.sessionId, wakeRecycle });
    if (wakeChoice.kind === "new" && wakeChoice.reason === "wake_recycle") {
      // #wg-ax:#3 / #proj-runtime:#93: keep the prior session id until the
      // recycled replacement produces real model/turn progress (`commitFreshSession`);
      // if open/first-input or early exit fails before progress, fall back to resuming this session.
      agent.recycledFromSessionId = runtimeConfig.sessionId || null;
      runtimeConfig = { ...runtimeConfig, sessionId: null };
      const applied = describeAppliedWakeRecycle(agentId, wakeChoice.recycle);
      const startTriggerKind = messageTurnTriggerAttrs(wakeMessage ? [wakeMessage] : undefined, this.now(), () => undefined).trigger_kind;
      this.deps.recordEvent("daemon.agent.wake_recycle", { ...applied.traceAttrs, ...wakeRecycleKindTraceAttrs(wakeChoice.recycle, typeof startTriggerKind === "string" ? startTriggerKind : undefined), host: "oar" });
      logger.info(`[Agent ${agentId}] ${applied.logLine}`);
      logger.info(describeRecycledWakeLogLine(agentId, wakeChoice.recycle, "oar"));
      agent.wakeRecycleNotice = wakeRecycleActivityEntry(runtimeConfig, wakeChoice.recycle) ?? undefined;
    }
    agent.runtimeConfig = runtimeConfig;
    agent.startedSpec = runtimeSpecOf(runtimeConfig);
    agent.credentialAccount = this.credentialAccountOf(runtimeConfig);
    // A new context (no session to resume, or a wake recycle) was told of no
    // app Inbox item: what an earlier session was told is told again.
    if (!runtimeConfig.sessionId || wakeRecycle.action === "recycle") this.appNoticedByAgent.delete(agentId);
    if (agent.pushAfterPlan) {
      // Reconciler step 11: planned on its own runtime; the pushed one is now drift.
      agent.request = { ...agent.request, config: withPushedConfig(agent.request.config, agent.pushAfterPlan) };
      agent.pushAfterPlan = null;
    }
    const isResume = Boolean(runtimeConfig.sessionId) || wakeRecycle.action === "recycle";
    // Worker v1: the "## Workers" section, only on this host (the legacy one has no Workers) and only with the flag on.
    const standingPrompt = withParentWorkersSection(driver.buildSystemPrompt(runtimeConfig, agentId), runtimeConfig);
    const stableStandingPrompt = String(withParentWorkersSection(driver.buildSystemPrompt(stableStandingPromptConfig(runtimeConfig), agentId), runtimeConfig));

    // The first input, from the legacy host's own ladder. The deliveries it
    // names are taken in the same step, so nothing arriving later is counted
    // as seen by the model.
    // Read non-destructively here and delete only in `commit()`, so a
    // pre-commit failure or `OarLaunchDeclined` handback to the legacy host
    // preserves the interrupted-turn handoff note.
    const interruptedTurn = this.interruptedTurns.read(agentId);
    const arrived = agent.pending.filter((delivery) => !delivery.rawInput && !delivery.contexts.some((context) => context.transient));
    // On a fresh start the standing prompt always reaches the session (either
    // natively or via `launch.standingPromptInFirstInput`); on a resume it
    // reaches only when the runtime refreshes its native standing prompt.
    const planFirstInput = (withMessages: boolean) => planStartupInput({
      driver,
      runtimeConfig,
      nowMs: this.now(),
      isResume,
      nativeStandingPrompt: !runtimeConfig.sessionId || driver.standingPromptRefreshesOnResume === true,
      standingPromptReachesSession: !runtimeConfig.sessionId || driver.standingPromptRefreshesOnResume === true,
      standingPromptInFirstInput: false,
      // Without its messages (one input too long with them): they follow as deliveries.
      ...(withMessages ? { wakeMessage, resumeMessages } : {}),
      wakeMessageTransient: request.wakeMessageTransient,
      resumePrompt: request.resumePrompt,
      unreadSummary: request.unreadSummary,
      openTasks: request.openTasks,
      startingInboxMessages: withMessages ? arrived.map((delivery) => delivery.message) : [],
      ...(interruptedTurn ? { continueAfterCatchup: true } : {}),
      projectThreadJoinContexts: this.projector(agentId),
    });
    let startup = planFirstInput(true);
    const carriedMessages = new Set<AgentMessage>(startup.firstInputMessages);
    agent.carried = agent.pending.filter((delivery) => carriedMessages.has(delivery.message));
    agent.pending = agent.pending.filter((delivery) => !carriedMessages.has(delivery.message));
    const constructedInit = !runtimeConfig.sessionId && wakeRecycle.action !== "recycle"
      ? await buildFreshConstructedInit({
          config: runtimeConfig,
          workspacePath: workingDirectory,
          ...(this.deps.runtimeSessionHomeDir ? { homeDir: this.deps.runtimeSessionHomeDir } : {}),
          priorSession: this.lastSessions.read(agentId),
          readSessionSummary: () => this.sessionSummaries.read(agentId),
          priorityTargets: priorityTargetsFromStartupMessages({
            wakeMessage,
            resumeMessages,
            startingInboxMessages: arrived.map((delivery) => delivery.message),
          }),
          activeState: readActiveState(request, arrived.length),
        })
      : null;
    this.checkpoint(agent);
    // The ladder's input, then the briefing, constructed initial context, and interrupted-turn note.
    // The standing prompt (fresh non-native launches) and standing-prompt refresh are applied once
    // `prepareLaunch` returns `launch.standingPromptInFirstInput`.
    const baseFirstInputOf = (plan: typeof startup) => {
      let { prompt, promptSource } = plan;
      if (wakeRecycle.action === "recycle") {
        const promptWithInterrupt = applyInterruptedTurnNote(interruptedTurn, prompt, {
          continuity: "fresh_with_context",
          promptSource,
        });
        ({ prompt, promptSource } = applyWakeRecycleBriefing(wakeRecycle, promptWithInterrupt, promptSource));
      } else if (constructedInit) {
        ({ prompt, promptSource } = applyFreshConstructedInit(constructedInit, prompt, promptSource, interruptedTurn));
      } else {
        prompt = applyInterruptedTurnNote(interruptedTurn, prompt, {
          continuity: "resumed",
          promptSource,
        });
      }
      return { prompt, promptSource };
    };
    const baseStartup = baseFirstInputOf(startup);
    if (constructedInit?.hasPanel) {
      this.deps.recordEvent("daemon.agent.constructed_init", {
        agentId,
        launchId: agent.launchId ?? undefined,
        runtime: runtimeConfig.runtime ?? "claude",
        panel_source: constructedInit.panelSource,
        has_memory: constructedInit.hasMemory,
        ...(interruptedTurn ? { interrupted_turn: true } : {}),
        prompt_source: baseStartup.promptSource,
        host: "oar",
      });
      logger.info(`[Agent ${agentId}] Constructed initial context injected for fresh session (panel=${constructedInit.panelSource}, memory=${constructedInit.hasMemory}, interrupted=${Boolean(interruptedTurn)}, source=${baseStartup.promptSource})`);
    } else if (interruptedTurn) {
      this.deps.recordEvent("daemon.agent.interrupted_turn_resumed", {
        agentId,
        launchId: agent.launchId ?? undefined,
        runtime: runtimeConfig.runtime ?? "claude",
        drift: interruptedTurn.drift.join(","),
        fresh_session: !runtimeConfig.sessionId || wakeRecycle.action === "recycle",
        host: "oar",
      });
    }
    agent.catchupBatch = agent.launchId && request.catchupBatchId
      ? { launchId: agent.launchId, batchId: request.catchupBatchId, renderedRows: startup.resumeCatchupDeliveredAsInput ? startup.resumeCatchupMessages.length : 0 }
      : null;
    agent.shownUnreadTargets = startup.unreadSummaryShown ? renderedUnreadSummaryTargets(request.unreadSummary) : [];

    const effectiveConfig = await this.deps.buildSpawnConfig(agentId, runtimeConfig);
    agent.launchConfig = effectiveConfig;
    this.checkpoint(agent);
    const ctx: SpawnContext = {
      agentId,
      config: effectiveConfig,
      standingPrompt,
      prompt: baseStartup.prompt,
      workingDirectory,
      slockCliPath: this.deps.slockCliPath,
      daemonVersion: this.deps.daemonVersion,
      computerVersion: this.deps.computerVersion,
      daemonApiKey: this.deps.daemonApiKey,
      slockHome: this.deps.slockHome,
      launchId: agent.launchId,
      processInstanceId: agent.processInstanceId,
      launchSignal: agent.abort.signal,
      agentAppInbox: this.deps.appInboxForAgent?.(agentId),
      agentCredentialProxyMessageCommitted: (input) => this.deps.contextView?.messageCommitted(agentId, input),
      // The turn span's Raft sends (`runtime_raft_messages_sent_count`), as the legacy host's coordinator hears them.
      // Both the turn's span and its activity summary, as the legacy host's
      // recordSendOutcome: without the summary every OAR turn read "No message sent".
      agentCredentialProxySendOutcome: (outcome) => {
        agent.turnTrace.noteSendOutcome(outcome);
        this.turnSummaries.noteSendOutcome(agent.agentId, outcome, this.now());
      },
      // Task #triage:#399: the agent read its inbox: the outstanding notice no longer holds.
      agentCredentialProxyInboxRead: () => this.onAgentInboxRead(agent),
      // Focus: the bodies reported as seen ride on the agent's sends (seenExactSeqs).
      agentCredentialProxyExactSeenSeqs: (target) => [...(agent.seenSeqsByTarget.get(canonicalVisibleTarget(target)) ?? [])].sort((a, b) => a - b),
      // #proj-raft-computer:#204: current model context id for X-Agent-Context-Id
      // (updated on compaction; null once this launch ends or is replaced).
      agentCredentialProxyContextId: () => (this.agents.get(agentId) === agent ? agent.contextGeneration?.contextId ?? null : null),
      // #proj-raft-computer:#206: task-write unread checks and visible-read ledger,
      // gated dynamically by Server feature flag `oar_task_write_freshness_v0`.
      agentCredentialProxyTaskWriteFreshness: this.createTaskWriteFreshness(agent),
      // The live flag, as this host's wake-up notice reads it.
      agentCredentialProxyInboxItems: () => inboxUpdateRenderOptions(agent.serverFeatures ?? agent.request.config).inboxItems === true,
      cliTransportTraceDir: this.cliTransportTraceDir,
      tracer: this.tracer,
    };
    // RFC 072: this spawn's context id, planned with the driver's compaction declaration
    // (refined below once OAR's installedSessionCapabilities().compactionEvents is read).
    const transportDir = spawnCliTransportDir(ctx);
    ctx.contextGeneration = planSpawnContextGeneration(transportDir, {
      compaction: driver.session.compaction,
      resumeSessionId: effectiveConfig.sessionId,
    });
    agent.contextGeneration = {
      transportDir,
      resumeSessionId: effectiveConfig.sessionId ?? null,
      passiveAx: configPassiveAx(effectiveConfig),
      compaction: driver.session.compaction,
      contextId: ctx.contextGeneration.contextId,
    };
    agent.proxyLaunch = { launchId: ctx.launchId ?? null };
    // Task #113: a Codex launch in Auto or Inherit runs only after the agent's
    // `raft proc` jobs (started with full access) are gone: whatever started
    // this launch (a server start, a spec restart, a crash restart).
    if (agent.codexLaunchMode && agent.codexLaunchMode.mode !== "full" && this.deps.stopProcJobsForAgent) {
      await this.deps.stopProcJobsForAgent(agentId, "codex_access");
      this.checkpoint(agent);
    }
    // Bounded whichever way the launch was prepared (a test's deps included).
    const prepareFrom = this.now();
    const prepared = await this.prepareLaunch(ctx).catch((error: unknown) => {
      // The launch decided the driver runs this start (an OpenCode version or session the OAR host does not take).
      if (error instanceof OarLaunchDeclined) throw new HandBack(error.reason, undefined, { cause: error });
      throw error;
    }).finally(() => { agent.launchTiming.prepareMs = this.now() - prepareFrom; });
    const launch = withOarOomPreference(
      withOarRecordRetention(prepared),
      path.join(this.deps.slockHome ?? resolveRaftHome(), "oar-launch"),
      this.deps.platform,
    );
    agent.launch = launch;
    // The launch itself declares whether the standing prompt rides the first
    // input (`standingPromptInFirstInput`, e.g. Cursor); OarAgentHost and
    // WorkerHost share the same prepend rule (`prependOarFirstInputStandingPrompt`).
    const nativeStandingPrompt = launch.standingPromptInFirstInput !== true;
    const promptHash = standingPromptHash(stableStandingPrompt, { nativeStandingPrompt });
    const standingPromptPlan = planStandingPromptRefresh({
      ledger: this.standingPromptLedger,
      agentId,
      resumeSessionId: runtimeConfig.sessionId ?? null,
      refreshesOnResume: nativeStandingPrompt && driver.standingPromptRefreshesOnResume === true,
      promptHash,
      nowMs: this.now(),
    });
    const standingPromptInFirstInput = oarLaunchNeedsStandingPromptInFirstInput(launch, runtimeConfig.sessionId ?? null);
    const firstInputOf = (plan: typeof startup) => {
      const base = baseFirstInputOf(plan);
      const withSessionSwitch = agent.sessionSwitchPromptNotice
        ? composeAxSurfaces(agent.sessionSwitchPromptNotice, SESSION_SWITCH_NOTICE_SEPARATOR, base.prompt)
        : base.prompt;
      const withStanding = prependOarFirstInputStandingPrompt(launch, standingPrompt, withSessionSwitch, runtimeConfig.sessionId ?? null);
      return applyStandingPromptUpdate(standingPromptPlan, stableStandingPrompt, withStanding, base.promptSource);
    };
    let { prompt, promptSource } = firstInputOf(startup);
    // task #13: the ledger records the current prompt only for a session it reached.
    const standingPromptBinding = standingPromptSessionBinding({
      nativeStandingPrompt,
      resumeSessionId: runtimeConfig.sessionId ?? null,
      promptInFirstInput: standingPromptInFirstInput || standingPromptPlan.action === "inject",
    });
    agent.sessionCapabilities = await this.sessionCapabilities(launch).catch((error: unknown) => {
      // Unknown is off: no turn-end compaction, no summary resume facts.
      logger.warn(`[Agent ${agentId}] OAR session capabilities unreadable for ${launch.runtimeId}: ${errorMessage(error)}`);
      return null;
    });
    this.checkpoint(agent);
    const effectiveCompaction = oarSessionCompactionReporting(agent.sessionCapabilities, driver.session.compaction);
    if (agent.contextGeneration.compaction !== effectiveCompaction) {
      agent.contextGeneration.compaction = effectiveCompaction;
      // Only rewrite when this launch's prepareLaunch actually published its
      // planned context-generation file (preserving "signal unknown" on a
      // failed publish, avoiding ENOENT warnings on stubbed launches, and never
      // clobbering another launch's file); re-plan so resume reuse / fresh-id
      // invariants match the effective compaction reporting.
      if (readContextGeneration(agent.contextGeneration.transportDir)?.contextId === ctx.contextGeneration.contextId) {
        const replanned = planSpawnContextGeneration(agent.contextGeneration.transportDir, {
          compaction: effectiveCompaction,
          resumeSessionId: effectiveConfig.sessionId,
        });
        ctx.contextGeneration = replanned;
        agent.contextGeneration.contextId = writeContextGeneration(agent.contextGeneration.transportDir, {
          reason: replanned.reason,
          runtime: agent.runtimeId,
          compaction: effectiveCompaction,
          passiveAx: agent.contextGeneration.passiveAx,
          contextId: replanned.contextId,
        });
      }
    }
    // task #365: a start claimed against an earlier connection gets no process.
    if (agent.launchId && this.deps.isStaleClaim(agent.request.claimedConnectionEpochId)) throw new HandBack("stale_dispatch");
    // RFC 071: the open record is durable before the process exists.
    if (gate) {
      if (!gate.openProcess(agentId, agent.processInstanceId, agent.launchId)) throw new HandBack("outcome_storage_blocked");
      agent.processOpened = true;
    }

    const resume = launch.options.resume;
    // Loaded before the session opens, so the stall observer can subscribe as
    // soon as it is open (see below). Unavailable: no observer, as before.
    const observe = await this.loadObserve().catch((error: unknown) => {
      logger.warn(`[Agent ${agentId}] OAR stall observer unavailable: ${errorMessage(error)}`);
      return null;
    });
    agent.classifyTool = observe ? (tool, input) => observe.classifyTool(launch.runtimeId, tool, input) : null;
    // #proj-raft-computer:#151: the Antigravity list timeout trial's arm, read
    // once per start when it resumes with the flag on (`oarOpenSteps.ts`).
    if (
      launch.runtimeId === "antigravity"
      && launch.options.resume
      && (agent.serverFeatures ?? agent.request.config).oarAntigravityListTimeoutTrial === true
    ) {
      agent.listTimeoutCohort = listTimeoutCohort(agentId);
    }
    // Each call is one `runtime.session()`: its own steps (OAR's `seq` restarts
    // at 1), kept as the start's first and latest call.
    const openCall = (targetLaunch: OarLaunch) => {
      const steps: OpenStep[] = [];
      agent.openSteps.first ??= steps;
      agent.openSteps.last = steps;
      return this.openSession({
        ...targetLaunch,
        options: openSessionOptions(targetLaunch.options, {
          runtimeId: targetLaunch.runtimeId,
          cohort: agent.listTimeoutCohort,
          onOpenStep: (step) => { steps.push(step); },
        }),
      });
    };
    const open = (targetLaunch: OarLaunch) => targetLaunch.openGate
      ? targetLaunch.openGate(() => { this.checkpoint(agent); return openCall(targetLaunch); }, agent.abort.signal)
      : openCall(targetLaunch);
    let activeLaunch = launch;
    let session: Session;
    agent.openedAtMs = this.now();
    try {
      const backoffSchedule = this.deps.codexResumeInUseBackoffMs ?? CODEX_RESUME_IN_USE_BACKOFF_MS;
      let retryIndex = 0;
      let totalBackoffMs = 0;
      for (;;) {
        try {
          // #proj-raft-computer:#151: open time counts from the first attempt.
          agent.launchTiming.openAttempts += 1;
          agent.launchTiming.openFirstAttemptAtMs ??= this.now();
          session = await open(activeLaunch);
          break;
        } catch (error) {
          this.checkpoint(agent);
          if (isGrokUnsupportedEffortError(agent.runtimeId, activeLaunch, error)) {
            const requestedEffort = activeLaunch.options.effort;
            const { effort: _omittedEffort, ...optionsWithoutEffort } = activeLaunch.options;
            const launchWithoutEffort: OarLaunch = { ...activeLaunch, options: optionsWithoutEffort };
            activeLaunch = launchWithoutEffort;
            agent.launch = launchWithoutEffort;
            logger.info(`[Agent ${agentId}] Grok does not advertise a thought_level option; retrying OAR open without effort=${requestedEffort}`);
            this.deps.recordEvent("daemon.agent.oar.effort_omitted", {
              agentId,
              launchId: agent.launchId ?? undefined,
              runtime: agent.runtimeId,
              requested_effort: requestedEffort,
              resumed: Boolean(resume),
              reason: "thought_level_unsupported",
            });
            agent.openedAtMs = this.now();
            continue;
          }
          if (!isCodexResumeInUseError(agent.runtimeId, resume, error)) throw error;
          if (agent.launchId && this.deps.isStaleClaim(agent.request.claimedConnectionEpochId)) throw new HandBack("stale_dispatch");
          if (retryIndex >= backoffSchedule.length) {
            agent.codexInUseExhausted = {
              sessionId: resume!,
              attempts: retryIndex + 1,
              totalBackoffMs,
            };
            throw error;
          }
          const delayMs = Math.max(0, backoffSchedule[retryIndex]!);
          retryIndex += 1;
          totalBackoffMs += delayMs;
          logger.info(`[Agent ${agentId}] Codex session ${resume} is in use by another process; retrying resume in ${delayMs}ms (attempt ${retryIndex}/${backoffSchedule.length})`);
          this.deps.recordEvent("daemon.agent.oar.resume_in_use_backoff", {
            agentId,
            launchId: agent.launchId ?? undefined,
            runtime: agent.runtimeId,
            attempt: retryIndex,
            max_retries: backoffSchedule.length,
            delay_ms: delayMs,
          });
          await this.sleepAbortable(agent.abort.signal, delayMs);
          this.checkpoint(agent);
          if (agent.launchId && this.deps.isStaleClaim(agent.request.claimedConnectionEpochId)) throw new HandBack("stale_dispatch");
          agent.openedAtMs = this.now();
        }
      }
    } catch (error) {
      agent.launchTiming.openEndedAtMs = this.now();
      this.checkpoint(agent);
      if (error instanceof HandBack) throw error;
      // #oar-raft:#65: if OAR could not start a pinned native kimi binary that
      // resolved available (blocked, quarantined, deleted), record the cause so
      // later starts stay on in-process kimi-sdk without a download/retry loop.
      if (agent.runtimeId === "kimi-sdk" && !agent.abort.signal.aborted) {
        const startFailure = kimiNativeStartFailureCause(error);
        if (startFailure) (this.deps.reportKimiNativeStartFailure ?? reportKimiNativeStartFailure)(startFailure);
      }
      // #116: likewise a SEA's installed Cursor SDK its child could not load.
      if (agent.runtimeId === "cursor" && !agent.abort.signal.aborted) this.noteCursorSdkLoadFailure(error);
      // Never a fresh session in place of the one this agent had: the legacy
      // host runs the start, on the same session (or with its own recovery).
      // #oar-raft:#10: a Cursor SDK session the SDK failed to resume for any
      // reason but "not found" (network, service, unknown) stays the agent's:
      // the driver would drop it, so the start fails here and the next one
      // tries again (no invalidate). "Not found" starts a new SDK session
      // (`resumeSessionNotFound`).
      const keepSdkSession = agent.runtimeId === "cursor" && isCursorSdkSessionId(resume) && errorName(error) !== "SessionNotFoundError";
      // #oar-raft:#25: the agent's model is gone from the runtime's account
      // (OAR `ModelConfirmationError`, Antigravity). The legacy driver passes
      // the same model and fails the same way, and nothing picks another
      // model for the person: the start fails here, as an unusable model,
      // naming the models the runtime offers now.
      const modelGone = modelConfirmationFailure(agent.runtimeId, activeLaunch.options.model, error);
      const tierRefused = serviceTierConfirmationFailure(agent.runtimeId, activeLaunch.options.serviceTier, error);
      const grokUnpackTimeout = grokWindowsUnpackTimeoutFailure(agent.runtimeId, activeLaunch, error);
      // oar#1270: OAR's RuntimeFailureError says the model is unavailable or
      // the sign-in was refused. The legacy host would start the same runtime
      // with the same model and sign-in and fail again: the start fails here.
      // Only when no more specific cause above applies, so its sentence never
      // carries this reason.
      const runtimeFailure = keepSdkSession || modelGone || tierRefused || grokUnpackTimeout
        ? null
        : oarRuntimeFailureStartFailure(agent.runtimeId, activeLaunch.options.model ?? this.agentConfig(agent).model ?? undefined, error);
      throw new HandBack(`${resume ? "resume_failed" : "open_failed"}:${errorName(error)}`, undefined, {
        cause: error,
        ...(runtimeFailure ?? {}),
        ...(keepSdkSession ? { failHere: `Cursor could not resume this agent's session (${errorName(error)}). The session is kept; retry the agent.` } : {}),
        ...(modelGone ? { failHere: modelGone, failHereReason: "model_unsupported" } : {}),
        ...(tierRefused ? { failHere: tierRefused } : {}),
        ...(grokUnpackTimeout ? { failHere: grokUnpackTimeout } : {}),
      });
    }
    agent.launchTiming.openEndedAtMs = this.now();
    agent.session = session;
    if (agent.runtimeId === "cursor") this.cursorSdkInstall()?.reportStartSucceeded();
    agent.freshSessionAwaitingProgress = !resume;
    this.observeServiceTier(agent, activeLaunch, session.serviceTier?.()?.value);
    const openEffort = session.effort?.();
    agent.effortObservedThroughSeq = typeof openEffort?.seq === "number" ? openEffort.seq : -1;
    this.observeEffort(agent, activeLaunch, openEffort?.value);
    // RFC 072 §7.2.3, the legacy host's `session_init`: the published context
    // id belongs to the session OAR opened; another session than the one this
    // launch planned to resume gets a new id.
    agent.contextGeneration.contextId = bindContextGenerationToSession(agent.contextGeneration.transportDir, {
      runtime: agent.runtimeId,
      compaction: agent.contextGeneration.compaction,
      sessionId: session.id,
      expectedSessionId: agent.contextGeneration.resumeSessionId,
    });
    // Task #triage:#399: a new session has no outstanding notice.
    agent.noticeHold.reset();
    // Focus: what an earlier session took is not shown to have reached this one.
    this.dropPendingModelSeen(agent, "session_changed");
    agent.seenSeqsByTarget.clear();
    agent.visibleDelivery.clearAgent(agent.agentId);
    // Before the first input: OAR's stall observer reads live records only
    // (no replay, unlike the readers `observe` subscribes at the commit), and
    // the first input's turn starts before the commit. Subscribed later, it
    // never sees that turn running, and a silence in it is never reported
    // (row C15). An uncommitted launch's abandon unsubscribes it.
    if (observe) this.observeStalls(agent, session, observe);
    // Reconciler step 5: its runtime is recorded for the orphan sweep (OAR keeps the pid to itself).
    this.deps.runtimeProcesses?.opened(agent.agentId, agent.launchId);
    this.checkpoint(agent);
    if (activeLaunch.sessionOpened) {
      try {
        await activeLaunch.sessionOpened(session);
      } catch (error) {
        // OpenCode: the session's major line could not be recorded, so it would
        // be resumable without provenance. Disposed with the launch, handed back.
        this.checkpoint(agent);
        throw new HandBack(`open_failed:session_record`, undefined, { cause: error });
      }
      this.checkpoint(agent);
    }
    if (activeLaunch.firstInputReady) {
      const ready = await activeLaunch.firstInputReady(session, agent.abort.signal);
      this.deps.recordEvent("daemon.agent.oar.first_input_ready", {
        agentId,
        launchId: agent.launchId ?? undefined,
        runtime: activeLaunch.runtimeId,
        waited_for: ready.waitedFor,
        outcome: ready.outcome,
        waited_ms: ready.waitedMs,
      }, ready.outcome === "ready" || ready.outcome === "stopped" ? "ok" : "error");
      this.checkpoint(agent);
    }

    const commitPromptHash = standingPromptRecordForReportedSession(standingPromptBinding, session.id, promptHash).promptHash;
    const wakeDeliveredAsFirstInput = Boolean(wakeMessage) && startup.promptSource !== "resume_prompt";
    let acceptedMessages = wakeDeliveredAsFirstInput && wakeMessage
      ? [wakeMessage]
      : startup.resumeCatchupDeliveredAsInput
        ? startup.resumeCatchupInputMessages
        : startup.startingInboxDeliveredAsInput
          ? startup.startingInboxMessages
          : [];
    // The first input's turn span, as the legacy host's `spawn` turn: catch-up
    // messages ride along with a restart; they did not trigger it.
    let firstTurn = this.turnStartFor("spawn", acceptedMessages, new Map(), wakeDeliveredAsFirstInput ? {} : { trigger_kind: "other" });
    const hold = this.deliveryHold(agent);
    const disconnectOrRevalidateHold = (this.serverDisconnected || this.reconnectRevalidatingAgents.has(agentId))
      && (acceptedMessages.length > 0 || agent.carried.length > 0);
    if (hold || disconnectOrRevalidateHold) {
      // #proj-raft-computer:#46 / #proj-runtime:#144 PR 2: the credential is
      // held, or the daemon is disconnected / revalidating on reconnect. The
      // session runs and is reported as any other; its first input is held
      // like any delivery until the hold lifts (and revalidated on reconnect).
      this.deps.recordEvent("daemon.agent.oar.first_input", {
        agentId,
        launchId: agent.launchId ?? undefined,
        source: promptSource,
        carried_deliveries: agent.carried.length,
        ...focusedBodyTraceAttrs(startup.focusedStartupBodies, startup.focusedStartupRows),
        ...(hold
          ? this.holdTraceAttrs(hold)
          : { outcome: this.serverDisconnected ? "held_disconnected" : "held_reconnect_revalidating" }),
      });
      const heldOpenToolCapNotice = this.openToolCapNotices.get(agentId) ?? null;
      const heldFirstInput = heldOpenToolCapNotice ? `${heldOpenToolCapNotice}${String(prompt)}` : String(prompt);
      if (heldOpenToolCapNotice && this.openToolCapNotices.get(agentId) === heldOpenToolCapNotice) {
        this.openToolCapNotices.delete(agentId);
      }
      this.commit(agent, session, commitPromptHash, startup.renderedStartupThreadContextMessages, startup.startupBodyMessages, startup.focusedStartupBodies, acceptedMessages, firstTurn, {
        heldFirstInput,
        injectedRuntimeProfileControl,
        deprecatedMigrations,
      });
      if (hold?.kind === "credential_invalid" && acceptedMessages.length > 0) {
        this.emitFailedTurnForCredentialInvalidHold(agent, hold.record, acceptedMessages);
      }
      return;
    }
    const serverContext = this.pendingServerContext(agentId, session.id);
    const openToolCapNotice = this.openToolCapNotices.get(agentId) ?? null;
    const firstInput = async (withoutMessages: boolean) => {
      const prefix = `${openToolCapNotice ?? ""}${serverContext ? formatServerContextPrefix(serverContext.body) : ""}`;
      const outcome = await session.prompt(`${prefix}${prompt}`, { origin: DELIVERY_ORIGIN });
      if (outcome.kind === "accepted" && openToolCapNotice && this.openToolCapNotices.get(agentId) === openToolCapNotice) {
        this.openToolCapNotices.delete(agentId);
      }
      this.deps.recordEvent("daemon.agent.oar.first_input", {
        agentId,
        launchId: agent.launchId ?? undefined,
        source: promptSource,
        carried_deliveries: agent.carried.length,
        // The rows are counted on the first input the runtime took (a refused one is planned again).
        ...focusedBodyTraceAttrs(startup.focusedStartupBodies, outcome.kind === "accepted" ? startup.focusedStartupRows : []),
        outcome: outcome.kind,
        ...(outcome.kind === "rejected" ? { code: outcome.code, ...(outcome.failure ? { oar_failure: outcome.failure } : {}) } : {}),
        ...(withoutMessages ? { without_messages: true } : {}),
      }, outcome.kind === "rejected" ? "error" : "ok");
      this.checkpoint(agent);
      return outcome;
    };
    let outcome = await firstInput(false);
    // OAR refused it as one input too long (Antigravity's bound; decided by
    // its `failure`). Never the older driver, which would cut it without
    // saying so: the session starts on the input without its messages, and
    // they follow as deliveries one at a time, where one too long on its own
    // is refused with Raft's hint (`publishMessageTooLarge`).
    const tooLong = (rejected: typeof outcome) => rejected.kind === "rejected" && rejected.failure === "input_too_large";
    const carriedDeliveryMessages = new Set(agent.carried.map((delivery) => delivery.message));
    const deferred = tooLong(outcome) ? acceptedMessages.filter((message) => !carriedDeliveryMessages.has(message)) : [];
    if (tooLong(outcome) && (deferred.length > 0 || agent.carried.length > 0)) {
      startup = planFirstInput(false);
      ({ prompt, promptSource } = firstInputOf(startup));
      outcome = await firstInput(true);
      if (outcome.kind === "accepted") {
        const wakeContext = { ...(request.wakeMessageTransient ? { transient: true } : {}) };
        const carriedCount = agent.carried.length;
        agent.pending = [
          ...deferred.map((message) => this.newDelivery(message, [message === wakeMessage ? wakeContext : {}], {
            startEventIds: thirdPartyEventIdsFromEvents([message]),
          })),
          ...agent.carried.splice(0),
          ...agent.pending,
        ];
        agent.deliverSingly = deferred.length + carriedCount;
        agent.catchupBatch = null;
        agent.shownUnreadTargets = startup.unreadSummaryShown ? renderedUnreadSummaryTargets(request.unreadSummary) : [];
        acceptedMessages = [];
        firstTurn = this.turnStartFor("spawn", [], new Map(), { trigger_kind: "other" });
      }
    }
    if (tooLong(outcome)) {
      // Too long without any message: the startup input itself (standing prompt, MEMORY.md).
      throw new HandBack("first_input_rejected:input_too_large", undefined, { failHere: formatRuntimeStartupInputTooLargeMessage(agent.runtimeId) });
    }
    if (outcome.kind === "rejected") throw new HandBack(`first_input_rejected:${outcome.code}`);
    serverContext?.writtenTo.add(session.id);

    this.commit(agent, session, commitPromptHash, startup.renderedStartupThreadContextMessages, startup.startupBodyMessages, startup.focusedStartupBodies, acceptedMessages, firstTurn, {
      injectedRuntimeProfileControl,
      deprecatedMigrations,
    });
  }

  /**
   * The first input was taken, or is held (`heldFirstInput`, a provider
   * limit): from here the agent runs on OAR. A held first input is the first
   * held delivery; what its taking means (the deliveries it names taken, the
   * standing prompt and thread context reached the session) happens when
   * the runtime takes it.
   */
  private commit(
    agent: HostedAgent,
    session: Session,
    promptHash: string,
    renderedThreadContext: readonly AgentMessage[],
    bodies: readonly AgentMessage[],
    /** Focus: the messages of `bodies` the first input shows in full because they are focused. */
    focusedBodies: readonly AgentMessage[],
    acceptedMessages: readonly AgentMessage[],
    firstTurn: OarTurnStart,
    options: {
      heldFirstInput?: string;
      injectedRuntimeProfileControl?: NonNullable<AgentConfig["runtimeProfileControl"]> | null;
      deprecatedMigrations?: ReadonlyArray<{ key: string; traceparent?: string; source: "agent_config" | "wake_message" | "runtime_profile_message" }>;
    } = {},
  ): void {
    const { heldFirstInput, injectedRuntimeProfileControl, deprecatedMigrations = [] } = options;
    const { agentId } = agent;
    agent.committed = true;
    for (const migration of deprecatedMigrations) {
      this.completeDeprecatedRuntimeProfileMigration(agentId, migration.key, agent.launchId, migration.traceparent, migration.source);
    }
    if (acceptedMessages.length > 0) {
      agent.activeTurnFailedTurnTargets = mergeFailedTurnTargets(
        agent.activeTurnFailedTurnTargets,
        extractFailedTurnTargets(acceptedMessages),
      );
    }
    this.interruptedTurns.delete(agentId);
    // After this commit's own first input (its catch-up comes first): a microtask later.
    queueMicrotask(() => {
      if (!this.isCurrent(agent)) return;
      this.deps.onAgentCommitted?.(agentId);
      if (agent.pendingFailedTurnRetry) {
        const queuedRetry = agent.pendingFailedTurnRetry;
        agent.pendingFailedTurnRetry = null;
        void this.retryFailedTurn(agentId, queuedRetry);
      }
    });
    agent.birthLaunchId = agent.launchId;
    this.sendProcessSpawned(agent);
    this.sendStatus(agent, "active");
    // The old session is forgotten before the new one is reported.
    this.reportCursorSessionMigrated(agent);
    this.reportSession(agent, session.id);
    if (!this.isSessionPendingProgress(agent)) {
      const hosted = this.hostedSession(agentId);
      if (hosted) this.deps.sendRuntimeProfileReport?.(agentId, hosted, "session_init");
      this.reportContextViewSession(agent);
    }
    // `taken`: how a held first input landed; null for one taken before the commit (a prompt whose turn `observe` replays below).
    const firstInputTaken = (taken: InputTaken | null) => {
      this.recordStandingPrompt(agentId, session.id, promptHash);
      this.noteRendered(agentId, renderedThreadContext);
      this.recordRenderedThreadJoinContextReceipts(agent, renderedThreadContext);
      const nonFocusedBodies = bodies.filter((message) => !focusedBodies.includes(message));
      if (nonFocusedBodies.length > 0) {
        agent.visibleDelivery.recordConsumed(agentId, {
          messages: nonFocusedBodies,
          source: "spawn_starting_inbox_update",
          contextId: this.freshnessContext(agent)?.contextId,
        });
      }
      const startupNoticeMessages = acceptedMessages.filter((message) => !bodies.includes(message));
      this.recordWholeNoticePreviewsSeen(agent, startupNoticeMessages);
      const thirdPartyEventIds = thirdPartyEventIdsFromEvents(bodies);
      if (thirdPartyEventIds.length > 0) reportThirdPartyEventsDelivered(agentId, thirdPartyEventIds);
      if (injectedRuntimeProfileControl) this.ackInjectedRuntimeProfileControl(agent, injectedRuntimeProfileControl);
      const carriedDeliveries = agent.carried.splice(0);
      const runtimeProfileCandidates = new Set<AgentMessage>(acceptedMessages);
      for (const delivery of carriedDeliveries) runtimeProfileCandidates.add(delivery.message);
      this.ackInjectedRuntimeProfileMessages(agent, [...runtimeProfileCandidates]);
      const ordinary = acceptedMessages.filter((message) => !runtimeProfileNotificationFromMessage(message));
      if (ordinary.length > 0) this.publishMessageReceived(agent, ordinary, true);
      else if (agent.wakeRecycleNotice) {
        // #triage:#657: a first input with no message to open a turn shows the recycled start's row on its own.
        const notice = agent.wakeRecycleNotice;
        agent.wakeRecycleNotice = undefined;
        this.sink.publishFact({ agentId, ...agent.last, entries: [notice], launchId: agent.launchId ?? undefined }, this.producer(agent));
      }
      agent.heldFirstInputMessages = [];
      for (const delivery of carriedDeliveries) this.accept(agent, delivery);
      // Focus: the first input opens a turn; its focused bodies are reported
      // at that turn's first model output. Registered before `observe`
      // replays the turn, or, for a held first input, once it landed as a
      // prompt (one that was steered or queued instead opened no turn of its own).
      if (taken === null) this.noteModelSeenPending(agent, session, focusedBodies);
      else this.notePromptedFocusBodies(agent, session, focusedBodies, taken);
    };
    if (heldFirstInput === undefined) {
      // Its turn started before the commit; `observe` replays that `turn_started`.
      agent.nextTurn = firstTurn;
      this.publish(agent, "working", "Starting…", "starting");
      firstInputTaken(null);
    } else {
      // The session is open and idle: ready, with nothing running yet.
      // #proj-runtime:#93: do not commit a fresh or wake-recycled session here;
      // no prompt has been sent yet, so reporting it before its first turn runs
      // would persist an empty session that runtimes like Codex have not written
      // to disk.
      this.sendRuntimeReady(agent, false);
      this.publish(agent, "online", "Idle", "idle");
      const message: AgentMessage = {
        channel_id: "first-input",
        channel_name: "first-input",
        channel_type: "dm",
        sender_id: "system",
        sender_name: "system",
        sender_type: "system",
        content: "",
        timestamp: new Date(this.now()).toISOString(),
      };
      // The app events the start itself brought (its wake), not the carried deliveries, which report their own.
      const carriedMessages = new Set(agent.carried.map((delivery) => delivery.message));
      const startEventIds = this.startInputEventIds(agent.request, acceptedMessages.filter((each) => !carriedMessages.has(each)));
      agent.heldFirstInputMessages = [...acceptedMessages];
      const first = this.newDelivery(message, [{}], { rawInput: heldFirstInput, firstInput: true, onAccepted: firstInputTaken, turnStart: firstTurn, startEventIds });
      // Not taken after all (refused, or the session ended): the deliveries it names go with it.
      void first.settled.then((accepted) => {
        if (accepted) return;
        agent.heldFirstInputMessages = [];
        const dropped = agent.carried.splice(0);
        // #136: an ack-on-take one gets its answer now (acked, its app event
        // reported below), as a refused delivery does, never the pending lapse.
        for (const delivery of dropped) {
          if (this.ackOnTakeDelivery(delivery)) this.refuse(delivery, "runtime_refused");
          else delivery.settle(false);
        }
        // Its own app events, if any, were reported where it was dropped or refused.
        // The requeued ones wait for the agent's next start: this session
        // reported its runtime ready at the commit.
        this.reportDroppedAppEvents(agentId, agent.launchId, "first_input_refused", dropped.flatMap((delivery) => this.droppedAppEventIds(delivery)));
      });
      agent.pending.unshift(first);
      this.reportHeld(agent.carried);
    }
    if (agent.pendingServiceTierFallbackDiagnostic) {
      const diagnostic = agent.pendingServiceTierFallbackDiagnostic;
      agent.pendingServiceTierFallbackDiagnostic = null;
      this.publishDiagnostic(agent, diagnostic);
    }
    if (agent.pendingEffortFallbackDiagnostic) {
      const diagnostic = agent.pendingEffortFallbackDiagnostic;
      agent.pendingEffortFallbackDiagnostic = null;
      this.publishDiagnostic(agent, diagnostic);
    }
    this.observe(agent, session);
    void this.flushPending(agent, session);
    this.probeInheritedHold(agent);
  }

  /**
   * A start (a person's start or restart, an agent that arrived on this
   * machine, a restart after a daemon restart) does not trust an invalid
   * sign-in it finds: it is tried at once (credentialTrials.ts). A used-up
   * quota it finds is read again at once already: the held first input is a
   * delivery arrival (`scheduleQuotaHoldRecheck`, `immediateOnDelivery`).
   */
  private probeInheritedHold(agent: HostedAgent): void {
    const invalid = this.activeCredentialInvalid(agent);
    if (invalid) this.credentialTrials.trialNow(invalid.key, "agent_start");
    // #136: and a stated hold on its sign-in is tried at once when this start
    // began without one (a person's restart or stop then start, an agent
    // arriving here, a new daemon), not after an in-place restart (a crash).
    this.syncCustodyHold(agent);
    const custody = this.custodyOf(agent);
    if (custody && !agent.custodyAtStart) this.custodyTrialNow(custody.key, "agent_start");
  }

  /**
   * A trial of the sign-in `key` (credentialTrials.ts): the account-usage
   * read of a live agent of this host on it, when its runtime has one that
   * reads the sign-in the agent runs on. Null when none can.
   */
  private credentialTrialProbe(key: ProviderLimitCredentialKey): CredentialTrialProbe | null {
    for (const agent of this.agents.values()) {
      if (!this.isCurrent(agent) || agent.stopping || !agent.launch || this.credentialKey(agent) !== key) continue;
      if (!this.eligibleAccountUsageProvider(agent, this.providerLimitPool(agent))) continue;
      const launch = agent.launch;
      return {
        host: "oar",
        agentId: agent.agentId,
        run: async () => credentialTrialVerdictOfSnapshotKind((await this.readAccountUsage(launch)).kind),
        trace: (attrs) => this.deps.recordEvent("daemon.credential.trial", { ...attrs, runtime: agent.runtimeId, launchId: agent.launchId ?? undefined }),
      };
    }
    return null;
  }

  private reportContextViewSession(agent: HostedAgent): void {
    const hosted = this.hostedSession(agent.agentId);
    if (!hosted) return;
    this.deps.contextView?.sessionStarted(agent.agentId, hosted, agent.serverFeatures?.agentContextView ?? agent.request.config.agentContextView === true);
  }

  /**
   * A start for an agent this host already starts or runs. Running: the
   * session carries the new launch (RFC 071 `rebound`), as a legacy process
   * would. Starting: the launch in progress carries it; its
   * `process_spawned` names both launches.
   */
  private rebind(agent: HostedAgent, request: AgentStartRequest): OarStartOutcome {
    const { agentId } = agent;
    const launchId = request.launchId || null;
    this.deps.recordEvent("daemon.agent.oar.start_rebound", {
      agentId,
      launchId: launchId ?? undefined,
      previous_launch_id: agent.launchId ?? undefined,
      committed: agent.committed,
    });
    // #wg-rbac:#27: the launch keeps the runner credential it holds (the one
    // it was planned with, else its start's); the one this start brought, if
    // another, is revoked now, also when the rebind is refused below.
    // Reconciler step 11: a start older than a config already applied keeps
    // the request's config (the newer one); its launch and wake rebind as usual.
    const staleConfig = this.configRevisions.isStaleStart(request.config);
    const carried = this.carryRunnerCredential(agent, request);
    const config = staleConfig ? agent.request.config : carried;
    if (staleConfig) {
      this.deps.recordEvent("daemon.agent.config_push", { agentId, outcome: "stale_start_config_kept", launchId: launchId ?? undefined, host: "oar" });
    }
    if (!agent.committed) {
      if (agent.pastStartGate && request.recoveryGrant) {
        const gate = this.deps.daemonInstanceId() ? this.deps.gate : null;
        const refusal = gate?.startRefusal(agentId, launchId, request.recoveryGrant) ?? null;
        if (refusal) {
          logger.warn(`[Agent ${agentId}] ${refusal.detail}`);
          this.deps.recordEvent("daemon.agent.start.refused", { agentId, launchId: launchId ?? undefined, stage: "rebind", reason: refusal.reason, host: "oar" }, "error");
          if (launchId) this.deps.launches.settleNotSpawned(agentId, launchId, refusal.reason);
          if (request.wakeMessage && !sameWakeMessage(agent.request.wakeMessage, request.wakeMessage)) {
            void this.deliverMessage(agentId, request.wakeMessage, { transient: request.wakeMessageTransient });
          }
          return { kind: "rebound" };
        }
        agent.spentRecoveryGrant = request.recoveryGrant;
      }
      // The start's own wake stays its wake (no inbox holds it); this start's
      // wake is a delivery below, as on a running session, unless it is that
      // same wake (the legacy host's `rebindWake` check).
      const ownWake = agent.request.wakeMessage;
      agent.request = { ...request, config, wakeMessage: ownWake, wakeMessageTransient: agent.request.wakeMessageTransient };
      agent.launchId = launchId || agent.launchId;
      if (launchId && !agent.launchIds.includes(launchId)) agent.launchIds.push(launchId);
      this.maybeEndRestartWaitAfterConfigChange(agent);
      if (request.wakeMessage && !sameWakeMessage(ownWake, request.wakeMessage)) {
        void this.deliverMessage(agentId, request.wakeMessage, { transient: request.wakeMessageTransient });
      }
      return { kind: "rebound" };
    }
    const gate = this.deps.daemonInstanceId() ? this.deps.gate : null;
    const refusal = gate?.startRefusal(agentId, launchId, request.recoveryGrant) ?? null;
    if (refusal) {
      logger.warn(`[Agent ${agentId}] ${refusal.detail}`);
      this.deps.recordEvent("daemon.agent.start.refused", { agentId, launchId: launchId ?? undefined, stage: "rebind", reason: refusal.reason, host: "oar" }, "error");
      if (launchId) this.deps.launches.settleNotSpawned(agentId, launchId, refusal.reason);
      if (request.wakeMessage) void this.deliverMessage(agentId, request.wakeMessage, { transient: request.wakeMessageTransient });
      return { kind: "rebound" };
    }
    if (gate && !gate.openProcess(agentId, agent.processInstanceId, agent.launchId || launchId)) {
      this.deps.recordEvent("daemon.agent.start.refused", { agentId, launchId: launchId ?? undefined, stage: "rebind", reason: "terminal_failure_outcome_storage_blocked", host: "oar" }, "error");
      if (launchId) this.deps.launches.settleNotSpawned(agentId, launchId, "terminal_failure_outcome_storage_blocked");
      if (request.wakeMessage) void this.deliverMessage(agentId, request.wakeMessage, { transient: request.wakeMessageTransient });
      return { kind: "rebound" };
    }
    agent.launchId = launchId || agent.launchId;
    agent.request = { ...request, config };
    this.deps.onAgentConfigTaken?.(agentId, config);
    if (launchId) this.deps.launches.settleRebound(agentId, launchId, agent.processInstanceId);
    this.sendStatus(agent, "active");
    if (agent.runtimeReadySent) this.sendRuntimeReady(agent, true);
    if (agent.session) this.reportSession(agent, agent.session.id);
    if (!this.isSessionPendingProgress(agent)) this.reportContextViewSession(agent);
    if (request.wakeMessage) void this.deliverMessage(agentId, request.wakeMessage, { transient: request.wakeMessageTransient });
    // Reconciler step 7: the rebound config is the spec the session should
    // run with. Decided after its wake is held, which keeps it busy: the
    // session ends at the end of the turn that wake starts.
    this.reconcile(agent, "signal");
    return { kind: "rebound" };
  }

  /**
   * Only the fact (row C15): held deliveries make the stall a question for
   * reconcile (reconciler step 9), at its stall deadline.
   *
   * A silence while a tool call is still open is that tool running (a long
   * build, a test run, a foreground `sleep`), not a stalled runtime: no error,
   * the activity stays on the tool, as the legacy host does for a runtime that
   * is silent but alive (#oar-raft:#22). OAR's last record (`frame:tool_call_started`)
   * says so even when the host routed the tool to a sub-agent step; the host's
   * own open calls cover a tool start followed by other records.
   */
  private observeStalls(agent: HostedAgent, session: Session, observe: OarObserve): void {
    agent.unsubscribe.push(observe.observeStalls(session, {
      stallAfterMs: this.stallThresholds.stallMs,
      onStall: (info) => {
        if (!this.isCurrent(agent) || agent.session !== session) return;
        const config = this.agentConfig(agent);
        const installation = agent.launch?.installation;
        const runtimeCliVersion = installation?.via === "executable" ? installation.version : undefined;
        const silentBucket = bucketMs(info.silentForMs);
        const turnTraceOpen = agent.turnTrace.open;
        const turnTraceContext = turnTraceOpen ? agent.turnTrace.traceContext : null;
        if (agent.openToolCalls.size > 0 || info.lastRecordKind === "frame:tool_call_started") {
          try {
            this.deps.recordEvent("daemon.runtime.stall.silent_tool", {
              ...this.stallTraceAttrs(agent),
              model: config.model,
              runtime_cli_version: runtimeCliVersion,
              silent_for_ms_bucket: silentBucket,
              outstanding_tool_uses: agent.openToolCalls.size,
              last_record_kind: info.lastRecordKind,
            }, undefined, turnTraceContext);
          } catch (error) {
            logger.warn(`[Agent ${agent.agentId}] Failed to record silent_tool stall telemetry: ${errorMessage(error)}`);
          }
          return;
        }
        try {
          const counters = turnTraceOpen ? agent.turnTrace.runtimeTraceCounters : null;
          let sessionStatusKind: string | undefined;
          try {
            sessionStatusKind = session.status().value.kind;
          } catch {
            sessionStatusKind = undefined;
          }
          const queuedCount = agent.pending.length + agent.carried.length;
          const subagentsRunning = agent.taskRows.runningCount(Number.POSITIVE_INFINITY);
          this.deps.recordEvent("daemon.runtime.stall.detected", {
            ...this.stallTraceAttrs(agent),
            model: config.model,
            runtime_cli_version: runtimeCliVersion,
            runtime_version: config.runtimeContext?.daemonVersion,
            last_record_kind: info.lastRecordKind,
            last_event_kind: info.lastRecordKind,
            silent_for_ms_bucket: silentBucket,
            last_event_age_ms_bucket: silentBucket,
            outstanding_tool_uses: agent.openToolCalls.size,
            queued_messages_count: queuedCount,
            subagents_running_count: subagentsRunning,
            session_status_kind: sessionStatusKind,
            turn_open: agent.turnOpen,
            model_output: agent.modelOutput,
            ...(counters
              ? {
                runtime_events_count: counters.events,
                runtime_tool_calls_count: counters.toolCalls,
                runtime_tool_outputs_count: counters.toolOutputs,
                runtime_text_events_count: counters.textEvents,
                runtime_thinking_events_count: counters.thinkingEvents,
                runtime_raft_messages_sent_count: counters.raftMessagesSent,
              }
              : {}),
          }, "error", turnTraceContext);
          if (turnTraceOpen) {
            agent.turnTrace.event("daemon.runtime.stall.detected", {
              last_record_kind: info.lastRecordKind,
              silent_for_ms_bucket: silentBucket,
              queued_messages_count: queuedCount,
              subagents_running_count: subagentsRunning,
              session_status_kind: sessionStatusKind,
            });
          }
        } catch (error) {
          logger.warn(`[Agent ${agent.agentId}] Failed to record stall.detected telemetry: ${errorMessage(error)}`);
        }
        this.publish(agent, "error", `No runtime output for ${Math.round(info.silentForMs / 60_000)} min`, "runtime_stalled");
      },
    }));
    agent.unsubscribe.push(observe.observeStalls(session, {
      stallAfterMs: this.silentTurnEndMs,
      onStall: (info) => { void this.onSilentTurnLimit(agent, session, info); },
    }));
  }

  /**
   * Task #triage:#496: a turn silent for `silentTurnEndMs` (60 min) with no
   * tool open, no sub-agent or background task running, nothing held and no
   * delivery waiting is ended (OAR's abort; the session stays), and the
   * person sees why. Waiting deliveries are reconciler step 9's (replaced and
   * resumed with them). With the Server's `silent_turn_end` off it is only
   * recorded (`mode: would_end`), so the count comes from every Computer
   * before it is on everywhere.
   */
  private async onSilentTurnLimit(agent: HostedAgent, session: Session, info: { silentForMs: number; lastRecordKind: string }): Promise<void> {
    if (!this.isCurrent(agent) || agent.session !== session || agent.stopping) return;
    const status = session.status().value;
    if (status.kind !== "running" || (status.stop?.pendingAbortIds.length ?? 0) > 0) return;
    const skip = agent.openToolCalls.size > 0 || info.lastRecordKind === "frame:tool_call_started"
      ? "tool_open"
      : agent.taskRows.runningCount(Number.POSITIVE_INFINITY) > 0
        ? "subagents_running"
        : agent.pending.length > 0 || agent.carried.length > 0
          ? "deliveries_waiting"
          : this.stalledWithWorkDeliveryHold(agent) !== null || agent.steerHold.compacting || agent.turnEndCompaction.inFlight
            ? "held"
            : null;
    if (skip) return;
    const features = agent.serverFeatures ?? pickAgentServerFeatures(this.agentConfig(agent));
    const enabled = features.silentTurnEnd === true;
    const attrs = {
      ...this.stallTraceAttrs(agent),
      silent_for_ms_bucket: bucketMs(info.silentForMs),
      last_record_kind: info.lastRecordKind,
      mode: enabled ? "end" : "would_end",
    };
    if (!enabled) {
      this.deps.recordEvent(SILENT_TURN_ENDED_EVENT, { ...attrs, outcome: "would_end" });
      return;
    }
    agent.abortRequested = true;
    agent.silentTurnEnding = true;
    const aborted = await session.abort();
    if (aborted.kind === "accepted") {
      this.deps.recordEvent(SILENT_TURN_ENDED_EVENT, { ...attrs, outcome: "ended" });
      return;
    }
    agent.abortRequested = false;
    agent.silentTurnEnding = false;
    // The turn ended or was stopped meanwhile. A run the runtime starts on its
    // own (Antigravity past `end_turn`) never reaches here since OAR 0.121: it
    // is no turn, the status stays idle (outsideTurnContent).
    this.deps.recordEvent(SILENT_TURN_ENDED_EVENT, {
      ...attrs,
      outcome: "abort_rejected",
      ...(aborted.kind === "rejected" ? { code: aborted.code } : {}),
    }, "error");
  }

  /**
   * One screen to the server: only to one that reads it, while the server's
   * `bottegaScreen` feature is on, from the agent's current session. Traced
   * by its size, whether it was cut and how long it waited: never its text.
   */
  private sendAgentScreen(agent: HostedAgent, session: Session, screen: AgentScreenWire): boolean {
    if (!this.serverReadsAgentScreen || !this.isCurrent(agent) || agent.session !== session) return false;
    if ((agent.serverFeatures ?? agent.request.config).bottegaScreen !== true) return false;
    // The session the screen was drawn in: the server keeps it only while that is the agent's current session.
    this.deps.sendToServer({ type: "agent:screen", agentId: agent.agentId, ...(agent.launchId ? { launchId: agent.launchId } : {}), sessionId: session.id, screen });
    this.deps.recordEvent("daemon.agent.screen.sent", {
      agentId: agent.agentId,
      runtime: agent.runtimeId,
      bytes: agentScreenByteLength(screen),
      windows: screen.windows.length,
      truncated: screen.windows.some((win) => win.cut !== undefined),
      delay_ms: Math.max(0, this.now() - Date.parse(screen.capturedAt)),
    });
    return true;
  }

  private observe(agent: HostedAgent, session: Session): void {
    // Task #113: the mode this Codex thread runs under, for the next launch's
    // resume check. Every open, fresh or resumed: a resumed one only after the
    // check proved it was created in this mode.
    if (agent.codexLaunchMode) {
      const record = codexThreadRecord(session.id, agent.codexLaunchMode);
      if (!record || !this.codexThreadAccess.write(agent.agentId, record)) {
        logger.warn(`[Agent ${agent.agentId}] Codex thread access mode not recorded; a later Auto or Inherit launch starts a new thread`);
      }
    }
    // #wg-ax:#3 / #proj-runtime:#93: never overwrite lastSessions with a fresh
    // or wake-recycled session before it produces real model/turn progress.
    if (!this.isSessionPendingProgress(agent)) {
      this.lastSessions.write(agent.agentId, agent.startedSpec?.runtime ?? agent.runtimeId, session.id);
    }
    // Replays everything since the session opened (the first input's turn
    // started before the commit), then continues live.
    const summary = new SessionSummaryRecorder(
      this.sessionSummaries,
      agent.agentId,
      agent.runtimeId,
      session.id,
      path.join(this.deps.dataDir, agent.agentId),
      () => this.now(),
      agent.sessionCapabilities?.contextUsage ?? null,
      () => !this.isSessionPendingProgress(agent),
    );
    agent.summary = summary;
    agent.unsubscribe.push(session.rawEvents((record) => summary.observe(record), { sessionId: session.id, afterSeq: -1 }));
    // Subscribed before `session.events`: every root `abort` request/accepted
    // response and `turn_ended` frame is folded before `onTurnEnded` runs, live
    // and on `afterSeq: -1` replay (#oar-raft:#45).
    const turnAborts = new OarTurnAbortTracker(session.id);
    agent.turnAborts = turnAborts;
    let rawAntigravityPrefix = "";
    agent.unsubscribe.push(session.rawEvents((record) => {
      // #wg-ax:#3 / #proj-runtime:#93: commit a fresh or wake-recycled session
      // synchronously when real model progress lands in rawEvents, without
      // waiting for session.events's TEXT_COALESCE_MS (1 s) buffer.
      if (
        record.kind === "frame"
        && record.sessionId === session.id
        && record.agentPath.length === 0
      ) {
        if (record.body.events.some((ev) => ev.kind === "turn_ended")) {
          rawAntigravityPrefix = "";
        }
        if (this.isSessionPendingProgress(agent)) {
          for (const event of record.body.events) {
            if (event.kind === "text_delta" && Boolean(event.text)) {
              if (agent.runtimeId === "antigravity") {
                // #proj-runtime:#125: defer fast-commit while leading text on
                // Antigravity is whitespace-only or starts with `⚠` and stays
                // within the synthetic-warning length cap; `onEvent` /
                // `onTurnEnded` commits once real model output or a genuine
                // completed turn is confirmed.
                if (rawAntigravityPrefix.length <= ANTIGRAVITY_SYNTHETIC_WARNING_MAX_TEXT_CHARS) {
                  rawAntigravityPrefix += event.text;
                }
                const trimmed = rawAntigravityPrefix.trimStart();
                if (
                  rawAntigravityPrefix.length <= ANTIGRAVITY_SYNTHETIC_WARNING_MAX_TEXT_CHARS
                  && (trimmed.length === 0 || trimmed.startsWith("⚠"))
                ) {
                  continue;
                }
              }
              this.commitFreshSession(agent);
              break;
            }
            if (
              event.kind === "reasoning"
              || event.kind === "tool_call_started"
              || event.kind === "tool_call_ended"
            ) {
              this.commitFreshSession(agent);
              break;
            }
          }
        }
      }
      turnAborts.observe(record);
      const trailingUsage = trailingTurnUsageFromRecord(record, session.id);
      if (trailingUsage) agent.trailingTurnUsage.set(record.seq, trailingUsage);
    }, { sessionId: session.id, afterSeq: -1 }));
    // The Screen view (docs/contracts/agent-screen.md): Bottega's `bottega/screen` frames, from OAR's record stream only.
    if (agent.runtimeId === "bottega") {
      const screens = new BottegaScreenRelay({ now: () => this.now(), send: (screen) => this.sendAgentScreen(agent, session, screen) });
      agent.unsubscribe.push(() => screens.dispose());
      agent.unsubscribe.push(session.rawEvents((record) => screens.observe(record, session.id), { sessionId: session.id, afterSeq: -1 }));
    }
    // Subscribed before the events: a record's frame is read before its events arrive (oarCodexActivity.ts).
    const codex = agent.runtimeId === "codex" ? new CodexActivityReader(session.id) : null;
    agent.codexActivity = codex;
    agent.activity = new OarActivityProjector(codex ?? undefined, agent.classifyTool ?? undefined);
    agent.codexTraces = null;
    if (codex) {
      const traces = new CodexSessionTraces({
        developerInstructions: agent.launch?.options.appendSystemPrompt,
        resumed: agent.launch?.options.resume !== undefined,
        managedMcpServerName: agent.launch?.managedMcpServerName ?? null,
      }, (name, attrs) => this.recordCodexTrace(agent, session, name, attrs));
      agent.codexTraces = traces;
      traces.opened();
      agent.unsubscribe.push(session.rawEvents((record) => {
        if (this.isCurrent(agent) && agent.session === session) traces.observeRecord(record);
        const telemetry = codex.telemetry(record);
        if (telemetry && this.isCurrent(agent) && agent.session === session) this.recordRuntimeTelemetry(agent, session, telemetry);
        const diagnostics = codex.observe(record);
        if (diagnostics.length > 0 && this.isCurrent(agent) && agent.session === session) for (const diagnostic of diagnostics) this.publishDiagnostic(agent, diagnostic);
      }, { sessionId: session.id, afterSeq: -1 }));
    }
    // A Stop on a launch that ends the turn's processes (Codex, Grok:
    // `endTurnProcessesOnAbort`) is complete only when OAR answers the abort
    // request with its `cleanup` response, not at the accepted abort or the
    // turn's end: traced then, with what OAR ended.
    if (agent.launch?.options.endTurnProcessesOnAbort === true) {
      const aborts = new Set<string>();
      agent.unsubscribe.push(session.rawEvents((record) => {
        if (record.kind === "request") {
          if (record.direction === "toRuntime" && record.body.kind === "abort") aborts.add(record.id);
          return;
        }
        if (record.kind !== "response" || record.body.kind !== "cleanup" || !aborts.delete(record.requestId)) return;
        if (!this.isCurrent(agent) || agent.session !== session) return;
        const cleanup = record.body.result;
        this.deps.recordEvent("daemon.agent.turn_interrupt.cleanup", {
          agentId: agent.agentId,
          launchId: agent.launchId ?? undefined,
          runtime: agent.runtimeId,
          host: "oar",
          outcome: cleanup.kind,
          signalled: cleanup.signalled,
        }, cleanup.kind === "completed" ? "ok" : "error");
      }, { sessionId: session.id, afterSeq: -1 }));
    }
    agent.unsubscribe.push(session.events((event) => this.onEvent(agent, session, event), {
      cursor: { sessionId: session.id, afterSeq: -1 },
      coalesceText: { maxHoldMs: TEXT_COALESCE_MS },
    }));
    agent.heartbeat = setInterval(() => {
      if (!this.isCurrent(agent) || agent.stopping) return;
      if (session.status().value.kind === "running") {
        this.sink.publishHeartbeat({ agentId: agent.agentId, ...agent.last, launchId: agent.launchId ?? undefined }, this.producer(agent));
        return;
      }
      // #proj-runtime:#137: keep heartbeating while background tasks hold the
      // quiet turn in `working`, and drop back to Idle once silent local tasks expire.
      if (agent.last.activityKind === "working" && agent.last.detailKind === "subagent_activity" && this.mainTurnIsQuiet(agent)) {
        const expected = this.backgroundTaskCount(agent);
        if (this.syncQuietTurnStatus(agent)) {
          if (expected === 0) this.reconcile(agent, "background_tasks_done");
          return;
        }
        this.sink.publishHeartbeat({ agentId: agent.agentId, ...agent.last, launchId: agent.launchId ?? undefined }, this.producer(agent));
      }
    }, Math.max(1, this.deps.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS));
    agent.heartbeat.unref?.();
  }

  private onEvent(agent: HostedAgent, session: Session, event: Event): void {
    // A stopped or replaced launch never speaks for the agent again.
    if (!this.isCurrent(agent) || agent.session !== session) return;
    agent.lastEventAtMs = this.now();
    // A task's events come from wherever the runtime reports them: Grok on the parent, Qwen and Qoder on the sub-agent.
    this.publishTaskRow(agent, event);
    // Sub-agents (and nested child sessions, which carry their own session id)
    // stay in OAR's stream; only a running subagent's model reports and tool calls come out.
    if (event.agentPath.length > 0 || event.sessionId !== session.id) {
      if (isTurnProgressEvent(event, false)) {
        agent.lastTurnProgressAtMs = Math.max(agent.lastTurnProgressAtMs ?? 0, event.receivedAt);
        agent.nonProgressEventSinceProgress = false;
      }
      if (event.kind === "model") {
        this.publishSubagentModel(agent, event);
        return;
      }
      this.publishSubagentStep(agent, event);
      return;
    }
    if (!agent.runtimeReadySent && event.kind !== "turn_started" && event.kind !== "turn_active" && event.kind !== "user_message" && event.kind !== "exited") {
      this.sendRuntimeReady(agent, false);
    }
    // #proj-runtime:#125: agy emits synthetic quota/warning notices as an
    // `agent_message_chunk` starting with `⚠` (possibly after leading
    // whitespace) right before `end_turn` with zero model usage. Defer treating
    // that leading whitespace / `⚠`-prefixed text as real model output (which
    // would otherwise clear the provider-limit backoff ledger and reset retry
    // attempts back to 1) until either real model output arrives (`usage`,
    // `reasoning`, tool call, non-`⚠` leading text, or text > max warning
    // length) or `turn_ended` confirms a non-synthetic turn.
    let deferAntigravityWarningDelta = false;
    let flushDeferredAntigravityModelOutput = false;
    if (
      agent.runtimeId === "antigravity"
      && agent.turn.thinkingEvents === 0
      && agent.turn.toolCalls === 0
      && !agent.turn.antigravityModelConfirmed
    ) {
      if (event.kind === "text_delta" && Boolean(event.text)) {
        const nextDeferred = (agent.turn.antigravityDeferredText ?? "") + event.text;
        agent.turn.antigravityDeferredText = nextDeferred;
        const trimmed = nextDeferred.trimStart();
        if (
          nextDeferred.length <= ANTIGRAVITY_SYNTHETIC_WARNING_MAX_TEXT_CHARS
          && (trimmed.length === 0 || trimmed.startsWith("⚠"))
        ) {
          deferAntigravityWarningDelta = true;
          agent.turn.deferredAntigravityWarningModelOutput = true;
        } else {
          agent.turn.antigravityModelConfirmed = true;
          if (agent.turn.deferredAntigravityWarningModelOutput) {
            agent.turn.deferredAntigravityWarningModelOutput = false;
            flushDeferredAntigravityModelOutput = true;
          }
        }
      } else if (
        event.kind === "reasoning"
        || event.kind === "tool_call_started"
        || event.kind === "tool_call_ended"
      ) {
        agent.turn.antigravityModelConfirmed = true;
        if (agent.turn.deferredAntigravityWarningModelOutput) {
          agent.turn.deferredAntigravityWarningModelOutput = false;
          flushDeferredAntigravityModelOutput = true;
        }
      }
    }
    // #wg-ax:#3 / #proj-runtime:#93: only commit a freshly opened (or
    // wake-recycled) session once it produces real model/turn progress (not
    // admission metadata like `input_handled`, `model`, `turn_started`, or a
    // zero-output failure/exit).
    const sessionProgress = (!deferAntigravityWarningDelta && event.kind === "text_delta" && Boolean(event.text))
      || flushDeferredAntigravityModelOutput
      || event.kind === "reasoning"
      || event.kind === "tool_call_started"
      || event.kind === "tool_call_ended"
      || (event.kind === "turn_ended" && event.outcome.kind === "completed" && !agent.turn.deferredAntigravityWarningModelOutput && (agent.turn.textEvents + agent.turn.toolCalls > 0));
    if (sessionProgress) {
      this.commitFreshSession(agent);
    }
    if (event.kind === "turn_started") {
      agent.turnStartedAtMs = event.receivedAt;
      agent.lastTurnProgressAtMs = event.receivedAt;
      agent.nonProgressEventSinceProgress = false;
      agent.steerHold.reconnecting = false;
    }
    if (event.kind === "service_tier") this.observeServiceTier(agent, agent.launch, event.serviceTier);
    if (event.kind === "effort" && event.seq > agent.effortObservedThroughSeq) {
      this.observeEffort(agent, agent.launch, event.effort);
    }
    // Focus: the runtime discarded an input it had accepted; a steer with focused bodies is handed back.
    if (event.kind === "input_dropped" && event.inputId) this.onInputDropped(agent, session, event.inputId);
    if (event.kind === "text_delta" && event.text) agent.turn.textEvents += 1;
    if (event.kind === "tool_call_started") agent.turn.toolCalls += 1;
    if (event.kind === "reasoning") agent.turn.thinkingEvents += 1;
    if ((!deferAntigravityWarningDelta && event.kind === "text_delta" && event.text) || flushDeferredAntigravityModelOutput || event.kind === "tool_call_started") {
      this.releaseProviderLimitOnModelOutput(agent, event.kind === "tool_call_started" ? "tool_call_started" : "text_delta");
      // #136: the sign-in serves again: a stated hold the ledger no longer has (its wait ran out) ends too.
      this.noteCustodyModelOutput(agent);
      // #107: the sign-in serves: no probation after an expired record.
      this.expiryProbation.delete(this.credentialKey(agent));
    }
    // Reconciler step 9: open tool calls, and model output or a turn end ends
    // the stalled-replacement streak (as the legacy host's text, thinking and
    // tool calls do).
    // Cleared when the turn really ends: OAR turns every recorded prompt
    // request into a turn_started, a rejected (busy) one too, which must not
    // forget a tool that is still running (#oar-raft:#22, prompt-first OpenCode).
    if (event.kind === "turn_ended") {
      // #proj-runtime:#87: a tool call still open when a turn ends is
      // background work that outlives the turn (Antigravity backgrounded
      // run_command, which stays open across both `completed` and `aborted`
      // turns per OAR disk-scan, or Codex background terminals). Preserve it
      // for idle/recycle protection while clearing active-turn `openToolCalls`,
      // except on `failed` turns (dead tool call) or `aborted` turns whose
      // processes OAR ended (`endTurnProcessesOnAbort`).
      const preserveOpenTools = event.outcome.kind === "completed"
        || (event.outcome.kind === "aborted" && agent.launch?.options.endTurnProcessesOnAbort !== true);
      if (preserveOpenTools && agent.openToolCalls.size > 0) {
        const handedOffAtMs = this.now();
        for (const [callId, open] of agent.openToolCalls) {
          agent.postTurnOpenTools.set(callId, { ...open, handedOffAtMs });
        }
      }
      agent.openToolCalls.clear();
      this.finishOpenToolCapAbortOnTurnEnd(agent);
    }
    if (event.kind === "exited") {
      this.clearOpenToolCapAbortGrace(agent);
      agent.openToolCalls.clear();
      agent.postTurnOpenTools.clear();
      agent.steerHold.reconnecting = false;
      agent.lastTurnProgressAtMs = null;
      agent.nonProgressEventSinceProgress = false;
    }
    if (event.kind === "tool_call_started") {
      const inRunAtTool = agent.turnOpen || agent.nativeRunOpen || agent.turnEndCompaction.inFlight !== null;
      if (inRunAtTool) {
        if (!agent.openToolCalls.has(event.callId)) {
          agent.openToolCalls.set(event.callId, { name: event.tool, startedAtMs: this.now() });
        }
      } else if (!agent.postTurnOpenTools.has(event.callId)) {
        // #proj-runtime:#87: outside-turn tool calls (OAR #953) have no
        // closing turn_ended, so track them in postTurnOpenTools (counted in
        // backgroundTasks and bounded by BACKGROUND_TASK_SILENT_MS) rather than
        // leaking into active-turn openToolCalls.
        const nowMs = this.now();
        agent.postTurnOpenTools.set(event.callId, { name: event.tool, startedAtMs: nowMs, handedOffAtMs: nowMs });
      }
    }
    if (event.kind === "tool_call_ended") {
      // Focus: the last tool open at a steer's accept ended; the model's next request carries the steer.
      // An end with no matching start (the map already empty) marks nothing.
      if (agent.openToolCalls.delete(event.callId) && agent.openToolCalls.size === 0) for (const entry of agent.steeredFocusBodies) if (!entry.turnEnded) entry.stepPassed = true;
      const hadPostTurn = this.activePostTurnToolCount(agent) > 0;
      if (agent.postTurnOpenTools.delete(event.callId) && hadPostTurn && this.activePostTurnToolCount(agent) === 0 && agent.taskRows.runningCount() === 0) {
        queueMicrotask(() => {
          if (this.agents.get(agent.agentId) === agent && !agent.stopping) this.reconcile(agent, "background_tasks_done");
        });
      }
    }
    if ((event.kind === "text_delta" && event.text) || event.kind === "reasoning" || event.kind === "tool_call_started" || event.kind === "turn_ended") {
      this.stalledReplacements.delete(agent.agentId);
    }
    // Reconciler step 10b: the exit's facts. A turn start is the legacy
    // host's delivery: it clears the live runtime error.
    if (event.kind === "turn_started") {
      agent.turnStarts += 1;
      agent.turnOpen = true;
      agent.turnCutByExit = false;
      agent.lastFailure = null;
    }
    if ((!deferAntigravityWarningDelta && event.kind === "text_delta" && event.text) || flushDeferredAntigravityModelOutput || event.kind === "reasoning" || event.kind === "tool_call_started") {
      this.noteModelOutput(agent, event.kind === "reasoning" || event.kind === "tool_call_started" ? event.kind : "text_delta");
      // Focus: the model answers the input that opened this turn, so it took the bodies in it.
      this.flushPendingModelSeen(agent, session);
      this.reportSteeredFocusBodiesRead(agent, session);
    }
    let reconnected = false;
    if (event.kind === "retry") {
      agent.steerHold.reconnecting = true;
      agent.nonProgressEventSinceProgress = true;
      if (agent.lastTurnProgressAtMs === null && agent.turnStartedAtMs !== null) {
        agent.lastTurnProgressAtMs = agent.turnStartedAtMs;
      }
      this.deps.recordEvent("daemon.agent.provider_reconnect", {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: agent.runtimeId,
        model: (agent.runtimeConfig ?? agent.request.config).model,
        host: "oar",
        attempt: event.attempt,
      });
    } else if (isTurnProgressEvent(event, deferAntigravityWarningDelta) || flushDeferredAntigravityModelOutput) {
      reconnected = agent.steerHold.reconnecting;
      agent.steerHold.reconnecting = false;
      agent.nonProgressEventSinceProgress = false;
      agent.lastTurnProgressAtMs = Math.max(agent.lastTurnProgressAtMs ?? 0, event.receivedAt);
    }
    agent.codexTraces?.observeEvent(event.kind);
    if (event.kind === "compaction_started") {
      agent.steerHold.compacting = true;
      // Focus: what the model was shown before a compaction no longer vouches for a send.
      agent.seenSeqsByTarget.clear();
      // RFC 072 §7.2.3: the context may be gone from here on, so the new
      // context id is issued at start; a later resume of this session must not
      // get the pre-compaction id (a failed write forgets the session instead).
      if (agent.contextGeneration) {
        const contextId = writeContextGeneration(agent.contextGeneration.transportDir, { reason: "compaction", runtime: agent.runtimeId, compaction: agent.contextGeneration.compaction, passiveAx: agent.contextGeneration.passiveAx });
        agent.contextGeneration.contextId = contextId;
        rememberSessionContext(agent.contextGeneration.transportDir, session.id, contextId);
      }
    }
    if (event.kind === "compaction_ended") {
      agent.steerHold.compacting = false;
      this.releaseNoticeHold(agent, "compaction");
      if (agent.driver.session.compactionFailure === "sticks_to_session") {
        if (event.outcome === "completed") {
          try {
            this.compactionFailureLedger.clear(agent.agentId);
          } catch (error) {
            logger.warn(`[Agent ${agent.agentId}] compaction failure ledger not cleared: ${errorMessage(error)}`);
          }
        } else if (event.outcome === "failed") {
          const activeModel = (agent.runtimeConfig ?? agent.request.config).model ?? null;
          try {
            const count = this.compactionFailureLedger.recordFailure(agent.agentId, session.id, activeModel);
            this.deps.recordEvent("daemon.agent.compaction.terminal_failure_counted", {
              agentId: agent.agentId,
              launchId: agent.launchId ?? undefined,
              runtime: agent.runtimeId,
              model: activeModel ?? undefined,
              consecutive_failures: count,
              threshold: SESSION_NEEDS_RESET_THRESHOLD,
              needs_reset: count >= SESSION_NEEDS_RESET_THRESHOLD,
              host: "oar",
            });
          } catch (error) {
            logger.warn(`[Agent ${agent.agentId}] compaction failure not recorded: ${errorMessage(error)}`);
          }
        }
      }
    }
    // A held delivery steers at the next tool start, compaction end, or
    // recovery from provider_reconnect, not only at the turn end; not while it
    // would only be held again.
    if ((reconnected || event.kind === "tool_call_started" || event.kind === "compaction_ended") && agent.pending.length > 0 && launchSteers(agent.launch, session) && !this.steerHeldReason(agent) && !this.noticeHoldCovers(agent, session, agent.pending)) {
      void this.flushPending(agent, session);
    }
    if (event.kind === "turn_active") {
      agent.nativeRunOpen = true;
      this.cancelWarmRecycle(agent, { reason: "not_idle" });
    }
    const inRun = agent.turnOpen || agent.nativeRunOpen || agent.turnEndCompaction.inFlight !== null;
    const outsideTurn = outsideTurnContent(event, inRun);
    const facts = agent.activity?.facts(event) ?? [];
    // Outside-turn runtime activity (e.g. Antigravity resuming on its own after
    // a background command finishes, with no session/prompt or turn_active)
    // stays idle in OAR and emits no turn_ended, so do not open a
    // `runtime-progress` span that would hang open until the next prompt or
    // recycle (#oar-raft:#63). Prompted turns emit `turn_started`; only a
    // runtime-initiated `turn_active` run (`agent.nativeRunOpen`) opens a
    // `runtime-progress` span on model work.
    const allowRuntimeProgressStart = agent.nativeRunOpen;
    this.traceTurnEvent(agent, session, event, oarTraceCounterKinds(facts), allowRuntimeProgressStart);
    if (outsideTurn) {
      // #proj-runtime:#87: runtime-initiated work outside an OAR turn (e.g.
      // Antigravity resuming on its own after a background command finishes)
      // keeps session.status().kind === "idle" since OAR #953, so cancel any
      // pending warm-recycle stop instead of killing the process mid-work.
      this.cancelWarmRecycle(agent, { reason: "not_idle" });
      // No turn will end it: a working display goes back to quiet status (Idle,
      // or waiting on background tasks if any still run); an error or a notice shown stays.
      if ((agent.last.activityKind === "working" || agent.last.activityKind === "thinking") && !agent.stopping) this.syncQuietTurnStatus(agent);
    } else {
      for (const fact of facts) this.publish(agent, fact.activityKind, fact.detail, fact.detailKind, fact.entries);
    }
    // Progress with deliveries waiting and no deadline armed (the last
    // decision found nothing to wait for: an open tool, a hold, no turn): the
    // earliest it could be stalled is the stall threshold from now.
    if (agent.pending.length > 0 && agent.stallDeadline === null) this.armStallDeadline(agent, session, this.stallThresholds.stallMs);
    if (event.kind === "turn_ended" || event.kind === "exited") agent.nativeRunOpen = false;
    if (event.kind === "turn_ended") this.onTurnEnded(agent, session, event.outcome, event.seq);
    if (event.kind === "exited") this.onExited(agent, session, event.code);
  }

  private recordCodexTrace(agent: HostedAgent, session: Session, name: string, attrs: Record<string, unknown>): void {
    const runtimeContext = (agent.runtimeConfig ?? agent.request.config).runtimeContext;
    this.deps.recordEvent(name, {
      // The legacy driver's names and sources: the shape event's attribute contract keeps no others.
      agent_id: agent.agentId,
      server_id: runtimeContext?.serverId,
      machine_id: runtimeContext?.machineId,
      launch_id: agent.launchId ?? undefined,
      process_instance_id: agent.processInstanceId,
      runtime_version: runtimeContext?.daemonVersion,
      runtime: agent.runtimeId,
      host: "oar",
      session_id: session.id,
      session_id_present: true,
      ...runtimeTelemetryVersionAttrs(this.deps.daemonVersion, this.deps.computerVersion),
      ...attrs,
    });
  }

  /** The legacy host's `daemon.runtime.telemetry.*`: trace only, nothing reads it to decide anything. */
  private recordRuntimeTelemetry(agent: HostedAgent, session: Session, event: Extract<ParsedEvent, { kind: "telemetry" }>): void {
    // On the turn span as the legacy host adds it (its tokens are the turn's `input_tokens` ...).
    agent.turnTrace.noteTelemetry(event, {
      ...sanitizeRuntimeTelemetryPayloadAttrs(event.attrs),
      ...runtimeTelemetryVersionAttrs(this.deps.daemonVersion, this.deps.computerVersion),
      ...(event.source ? { source: event.source } : {}),
      ...(event.usageKind ? { usageKind: event.usageKind } : {}),
      sessionId: session.id,
      ...(event.turnId ? { turnId: event.turnId } : {}),
    });
    this.deps.recordEvent(`daemon.runtime.telemetry.${event.name}`, {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      model: (agent.runtimeConfig ?? agent.request.config).model,
      host: "oar",
      telemetry_name: event.name,
      ...sanitizeRuntimeTelemetryPayloadAttrs(event.attrs),
      ...runtimeTelemetryVersionAttrs(this.deps.daemonVersion, this.deps.computerVersion),
      ...(event.source ? { source: event.source } : {}),
      ...(event.usageKind ? { usageKind: event.usageKind } : {}),
      ...(event.turnId ? { turnId: event.turnId } : {}),
      sessionId: session.id,
    });
  }

  /** A turn that ended with text the user saw, but no tool call and so no Raft send (`runtime.turn.communication_gap`). */
  private recordCommunicationGap(agent: HostedAgent): void {
    if (!agent.codexActivity) return;
    const attrs = codexCommunicationGapAttrs("codex", {
      textEvents: agent.codexActivity.turnShowedText ? agent.turn.textEvents : 0,
      toolCalls: agent.turn.toolCalls,
      // A send is a tool call here: the agent's raft CLI runs in its shell.
      raftMessageSendAttempts: 0,
      thinkingEvents: agent.turn.thinkingEvents,
    });
    if (!attrs) return;
    agent.turnTrace.event("runtime.turn.communication_gap", attrs);
    this.deps.recordEvent("daemon.runtime.turn.communication_gap", { ...this.identityTraceAttrs(agent, agent.session?.id), ...attrs });
  }

  /** The legacy host's identity attrs (its `processLifecycleIdentityAttrs`), so one query finds both hosts' rows. */
  private identityTraceAttrs(agent: HostedAgent, sessionId: string | undefined): Record<string, unknown> {
    const runtimeContext = (agent.runtimeConfig ?? agent.request.config).runtimeContext;
    return {
      agent_id: agent.agentId,
      server_id: runtimeContext?.serverId,
      machine_id: runtimeContext?.machineId,
      launch_id: agent.launchId ?? undefined,
      process_instance_id: agent.processInstanceId,
      session_id: sessionId,
      session_id_present: Boolean(sessionId),
      runtime: agent.runtimeId,
      host: "oar",
    };
  }

  /**
   * The turn span (oarTurnTrace.ts), for one root event: a prompt's
   * `turn_started` opens it with what the input handed over said; model work
   * during a runtime-initiated turn (`turn_active`, `allowRuntimeProgressStart`)
   * opens one too (`reason: "runtime-progress"`), ending a cut turn's span
   * still waiting for its exit as interrupted first so that turn is never
   * folded into the cut one. Outside-turn output with neither `turn_started`
   * nor `turn_active` has no closing `turn_ended`, so it does not open a span.
   * Every root event is counted as the legacy driver's events it stands for.
   */
  private traceTurnEvent(
    agent: HostedAgent,
    session: Session,
    event: Event,
    kinds: ReturnType<typeof oarTraceCounterKinds>,
    allowRuntimeProgressStart = false,
  ): void {
    const trace = agent.turnTrace;
    if (event.kind === "turn_started") {
      const start = agent.nextTurn ?? { reason: "prompt", attrs: { trigger_kind: "other" } };
      agent.nextTurn = null;
      trace.start(this.tracer, this.turnSpanAttrs(agent, session), start, event.requestId);
    } else if (allowRuntimeProgressStart && !trace.turnRunning && isOarModelWork(kinds)) {
      trace.start(this.tracer, this.turnSpanAttrs(agent, session), { reason: "runtime-progress", attrs: { trigger_kind: "other" } }, null);
    }
    trace.note(event, kinds);
    if (event.kind === "usage") {
      trace.noteUsage(event.usage.tokens);
      trace.noteContext(event.usage.context);
    }
    if (event.kind === "control_rejected" && event.action === "prompt") trace.promptRejected(event.requestId, event.code, event.reason);
  }

  /** The legacy host's turn span start attributes, where they apply to an OAR session. */
  private turnSpanAttrs(agent: HostedAgent, session: Session): Record<string, unknown> {
    const config = agent.runtimeConfig ?? agent.request.config;
    const installation = agent.launch?.installation;
    return {
      agentId: agent.agentId,
      runtime: agent.runtimeId,
      model: config.model,
      // A bundled runtime is the version the daemon pins; only a machine-installed CLI reports its own.
      runtime_cli_version: installation?.via === "executable" ? installation.version : undefined,
      hasSession: Boolean(session.id),
      ...this.identityTraceAttrs(agent, session.id),
      runtime_version: config.runtimeContext?.daemonVersion,
    };
  }

  /** What a turn started by `messages` (or a pre-rendered input: `attrs` names its trigger) puts on its span. */
  private turnStartFor(
    reason: string,
    messages: readonly AgentMessage[] | undefined,
    deliveries: ReadonlyMap<AgentMessage, Delivery>,
    attrs: Record<string, unknown> = {},
  ): OarTurnStart {
    return {
      reason,
      attrs: {
        ...messagesTraceAttrs(messages, (message) => deliveries.get(message)?.contexts.find((context) => context.deliveryId)?.deliveryId),
        // A caller that knows the trigger better passes trigger_kind (the legacy host's rule).
        ...(attrs.trigger_kind === undefined ? messageTurnTriggerAttrs(messages, this.now(), (message) => deliveries.get(message)?.receivedAtMs) : {}),
        ...attrs,
      },
      ...(messages && messages.length > 0 ? { messages } : {}),
    };
  }

  /**
   * The turn span's end at the turn's end. A turn the process's end cut short
   * waits for the exit (`onExited`), whose outcome it takes, as on the legacy
   * host; a release ends it if no exit comes.
   */
  private endTurnTrace(agent: HostedAgent, outcome: TurnOutcome, seq: number, nativeOutcomeKind: TurnOutcome["kind"] = outcome.kind): void {
    const trace = agent.turnTrace;
    const trailingUsage = agent.trailingTurnUsage.get(seq);
    for (const candidate of agent.trailingTurnUsage.keys()) {
      if (candidate <= seq) agent.trailingTurnUsage.delete(candidate);
    }
    if (trailingUsage) trace.noteUsage(trailingUsage);
    // The turn's own token counts go on its summary (agent usage,
    // #proj-o11y:42f2af5c), as on the legacy host.
    this.turnSummaries.noteTokens(agent.agentId, activityTurnTokensFrom(trace.runtimeTraceCounters.tokens, (agent.runtimeConfig ?? agent.request.config).model));
    trace.event("runtime.turn.completed", {
      turn_outcome: nativeOutcomeKind,
      ...(outcome.kind === "aborted" && nativeOutcomeKind !== "aborted" ? { host_aborted: true } : {}),
    });
    if (agent.turnCutByExit) {
      trace.awaitExit();
      return;
    }
    if (outcome.kind === "completed") {
      trace.endAtTurnEnd("ok", { outcome: "turn-completed" }, seq);
    } else if (outcome.kind === "aborted") {
      trace.endAtTurnEnd("cancelled", { outcome: "turn-interrupted" }, seq);
    } else {
      const { diagnostic, failure } = classifiedFailure(outcome);
      const phase: RuntimeErrorPhase = agent.modelOutput ? "turn" : "session_init";
      // The class and fingerprint of the turn's own cause (OAR's reason
      // carries Codex's last error), as the legacy host's turn span.
      trace.endAtTurnEnd("error", { outcome: "runtime-error", phase, oar_failure: failure, runtime_error_class: diagnostic.errorClass, runtime_error_fingerprint: diagnostic.fingerprint }, seq);
    }
  }

  /**
   * Glimpse layer 2 (#oar-raft:#57): what the agent's raft CLI printed of
   * passive AX (including `send_attachment`) during the turn now ending, taken
   * out of its ledger (`passiveRenderCounts.ts`). Only with passive AX on for
   * this launch; otherwise no attributes.
   */
  private takePassiveRenderTraceAttrs(agent: HostedAgent): Record<string, unknown> {
    if (!agent.contextGeneration?.passiveAx) return {};
    // Must never stop the span from ending.
    try {
      const take = takePassiveRenderCounts(agent.agentLedgerPath);
      const carriedOver = agent.passiveRenderTakeFailed;
      agent.passiveRenderTakeFailed = take.outcome === "ledger_busy" || take.outcome === "unknown_version" || take.outcome === "unavailable";
      return passiveRenderTraceAttrs(take, agent.contextGeneration.contextId, carriedOver);
    } catch {
      return { passive_render_outcome: "unavailable" };
    }
  }

  /**
   * A launch released with its turn span still open (a stop, a stalled
   * session replaced, a crash): the span ends with it, so none outlives its
   * launch or a restart.
   */
  private endTurnTraceOnRelease(agent: HostedAgent, reason: string): void {
    const trace = agent.turnTrace;
    // A turn that already ended keeps its own outcome; it ends now rather than
    // on the next tick, after the launch is gone (and after stopAll returned).
    trace.flushPendingEnd();
    if (!trace.open) return;
    if (reason === "stalled_recovery") {
      trace.end("error", { outcome: "runtime-stalled", exit_reason: reason, runtime_exit_before_turn_boundary: true });
    } else if (OAR_STOP_REASONS.has(reason)) {
      trace.end("cancelled", { outcome: "process-exit", expectedTerminationReason: reason, runtime_exit_before_turn_boundary: true });
    } else if (reason === "terminal_runtime_error") {
      trace.end("error", { outcome: "runtime-error", exit_reason: reason, runtime_exit_before_turn_boundary: true });
    } else {
      trace.end("error", { outcome: "process-crash", exit_reason: reason, runtime_exit_before_turn_boundary: true });
    }
  }

  private onTurnEnded(agent: HostedAgent, session: Session, outcome: TurnOutcome, seq: number): void {
    // Reconciler step 10b: whether the process's end cut this turn short
    // (the exit's turn boundary), and a completed turn that did something
    // ends the crash streaks (the legacy host's turn end with no runtime
    // error). A completed turn with no output is not progress: D6 counts it.
    agent.turnOpen = false;
    // OAR keeps the runtime's own turn outcome on `turn_ended` (OpenCode 1.x
    // answers cancel with `end_turn` -> `completed`). When OAR's record stream
    // already holds an accepted host `abort` before this `turn_ended`, treat
    // that completed end as host-aborted (#oar-raft:#45).
    const hostAbortedTurn = agent.turnAborts?.consumeAbortedTurnEnd(seq) ?? false;
    let effectiveOutcome: TurnOutcome = outcome.kind === "completed" && hostAbortedTurn ? { kind: "aborted" } : outcome;
    // #proj-runtime:#125: Antigravity (`agy acp`) emits synthetic quota/warning
    // notices as a short `⚠`-prefixed `end_turn` with zero model usage. If OAR
    // left the turn `completed` (e.g. appended banked-reset copy or new wording),
    // promote it to a runtime failure, trace ONLY the normalized fingerprint
    // hash (logging raw text + fingerprint locally), and back off so deliveries
    // stop looping.
    const syntheticWarning = agent.runtimeId === "antigravity" && effectiveOutcome.kind === "completed"
      ? detectAntigravitySyntheticWarning(session.records(), seq)
      : null;
    if (syntheticWarning) {
      agent.turn.deferredAntigravityWarningModelOutput = false;
      const installation = agent.launch?.installation;
      const cliVersion = (installation?.via === "executable" ? installation.version : undefined)
        ?? this.deps.detectedRuntimeCliVersion?.(agent.runtimeId);
      const turnDurationMs = agent.turnStartedAtMs !== null
        ? Math.max(0, Math.round(this.now() - agent.turnStartedAtMs))
        : undefined;
      // #proj-runtime:#125 (Warden/Tenny privacy boundary): trace receives ONLY
      // the normalized fingerprint hash (`warning_fingerprint`), never raw text
      // or a text prefix; write the text + fingerprint to the local daemon log
      // for operator correlation on this Computer.
      logger.warn(
        `[Agent ${agent.agentId}] Antigravity synthetic warning (classification=${syntheticWarning.classification}, warning_fingerprint=${syntheticWarning.warningFingerprint}, len=${syntheticWarning.textLength}): ${syntheticWarning.localLogText}`,
      );
      this.deps.recordEvent(ANTIGRAVITY_SYNTHETIC_WARNING_EVENT, {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: agent.runtimeId,
        model: this.agentConfig(agent).model,
        ...(cliVersion ? { cli_version: cliVersion } : {}),
        classification: syntheticWarning.classification,
        text_length: syntheticWarning.textLength,
        ...(turnDurationMs !== undefined ? { turn_duration_ms: turnDurationMs } : {}),
        warning_fingerprint: syntheticWarning.warningFingerprint,
      }, "error", agent.turnTrace.traceContext);
      effectiveOutcome = syntheticWarning.outcome;
    } else if (
      (effectiveOutcome.kind === "completed" || effectiveOutcome.kind === "aborted")
      && agent.turn.deferredAntigravityWarningModelOutput
    ) {
      // Confirmed non-synthetic reply starting with `⚠` (or leading whitespace):
      // flush deferred model-output actions.
      agent.turn.deferredAntigravityWarningModelOutput = false;
      this.commitFreshSession(agent);
      this.releaseProviderLimitOnModelOutput(agent, "text_delta");
      this.noteCustodyModelOutput(agent);
      this.expiryProbation.delete(this.credentialKey(agent));
      this.noteModelOutput(agent, "text_delta");
      this.flushPendingModelSeen(agent, session);
      this.reportSteeredFocusBodiesRead(agent, session);
    }
    // #proj-runtime:#148: Claude Code can finish a turn with `subtype: "success"`,
    // `is_error !== true`, `num_turns >= 1`, explicit all-zero usage, and zero
    // model output. Promote it to a runtime failure, surface any `result` text
    // to the user (without leaking raw text into traces), and back off / fence.
    const claudeEmptyTurn = agent.runtimeId === "claude" && effectiveOutcome.kind === "completed"
      ? detectOarClaudeZeroUsageEmptyTurn(session.records(), seq)
      : null;
    if (claudeEmptyTurn) {
      const installation = agent.launch?.installation;
      const cliVersion = (installation?.via === "executable" ? installation.version : undefined)
        ?? this.deps.detectedRuntimeCliVersion?.(agent.runtimeId);
      logger.warn(
        `[Agent ${agent.agentId}] Claude zero-usage empty turn (host=oar, num_turns=${claudeEmptyTurn.metadata.numTurns}, stop_reason=${claudeEmptyTurn.metadata.stopReason ?? "none"}, result_text_present=${claudeEmptyTurn.metadata.resultTextPresent}): ${claudeEmptyTurn.localLogText}`,
      );
      this.deps.recordEvent(CLAUDE_ZERO_USAGE_EMPTY_TURN_EVENT, {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: agent.runtimeId,
        model: this.agentConfig(agent).model,
        ...(cliVersion ? { cli_version: cliVersion } : {}),
        ...claudeZeroUsageEmptyTurnTraceAttrs(claudeEmptyTurn.metadata, "oar"),
      }, "error", agent.turnTrace.traceContext);
      effectiveOutcome = claudeEmptyTurn.outcome;
    }
    agent.turnCutByExit = (effectiveOutcome.kind === "failed" && effectiveOutcome.failure === "runtime_exited") || (effectiveOutcome.kind === "aborted" && !agent.abortRequested && !hostAbortedTurn);
    agent.abortRequested = false;
    // The turn that just ended had any waiting sub-agent results in its input.
    agent.subagentWake = { resultUnread: false, lastTurnAborted: effectiveOutcome.kind === "aborted" };
    if (effectiveOutcome.kind === "completed" && agent.turn.textEvents + agent.turn.toolCalls > 0) {
      this.endExitStreaks(agent, "runtime_progress:turn_end");
      // Reconciler step 12: a turn of the session completed; it fits.
      this.exitStreaks.sticky.endSessionReset(agent.agentId);
    }
    let turnEnded: AgentTurnEndedOutcome;
    let terminal = false;
    let rewakeReason: ZeroProgressTransientRewakeReason | null = null;
    let failedTurnError: {
      errorClass: string | null;
      rawMessage: string;
      providerLimitKind: FailedTurnProviderLimitKind | null;
      providerLimitUntilMs: number | null;
      credentialInvalid: boolean;
    } | null = null;
    const turnHadProgress = agent.turn.textEvents + agent.turn.toolCalls > 0;
    const turnWasAutoRewake = agent.currentTurnIsAutoRewake;
    const turnInputText = agent.currentTurnInputText;
    const turnTargets = agent.activeTurnFailedTurnTargets;
    agent.activeTurnFailedTurnTargets = [];
    agent.currentTurnHasManualRetry = false;
    agent.currentTurnIsAutoRewake = false;
    agent.currentTurnInputText = null;
    if (effectiveOutcome.kind === "failed") {
      agent.turn.runtimeErrors += 1;
      turnEnded = "failed";
      // Ended before the failure is acted on: that may end the session.
      this.endTurnTrace(agent, effectiveOutcome, seq, outcome.kind);
      ({ terminal, rewakeReason, failedTurnError } = this.onFailedTurn(agent, effectiveOutcome, {
        fallbackBackoff: syntheticWarning?.classification === "unrecognized_warning",
        ...(syntheticWarning || claudeEmptyTurn?.metadata.resultTextPresent ? { omitTraceExcerpt: true } : {}),
      }));
    } else {
      turnEnded = effectiveOutcome.kind === "aborted" ? "interrupted" : "completed";
      const blank = effectiveOutcome.kind === "completed" ? agent.codexActivity?.blankFinalAnswer() : null;
      if (blank) this.publishDiagnostic(agent, blank);
      if (effectiveOutcome.kind === "completed") this.recordCommunicationGap(agent);
      this.endTurnTrace(agent, effectiveOutcome, seq, outcome.kind);
      if (effectiveOutcome.kind === "aborted" && agent.silentTurnEnding) this.publish(agent, "error", silentTurnEndedDetail(this.silentTurnEndMs), "runtime_stalled");
      // A stopped turn's summary says so (#oar-raft:#37): its idle frame would close it as `completed`.
      else if (effectiveOutcome.kind === "aborted") this.publishQuietTurnStatus(agent, this.turnSummaries.finish(agent.agentId, "interrupted", this.now()));
      else {
        this.turnSummaries.noteRuntimeTurnEnd(agent.agentId, "completed", this.now());
        this.publishQuietTurnStatus(agent);
      }
    }
    agent.silentTurnEnding = false;
    // RFC 071 §4.4 E2: a clean turn with model output is recovery evidence.
    if (effectiveOutcome.kind === "completed" && agent.turn.runtimeErrors === 0 && agent.turn.textEvents + agent.turn.toolCalls > 0) {
      const batch = agent.catchupBatch && agent.catchupBatch.launchId === agent.launchId ? agent.catchupBatch : null;
      this.sendRuntimeOutcome(agent, {
        kind: "turn_completed",
        textEvents: agent.turn.textEvents,
        toolCalls: agent.turn.toolCalls,
        ...(batch && batch.renderedRows > 0 ? { catchupBatchId: batch.batchId, catchupRenderedRows: batch.renderedRows } : {}),
      });
    } else if (effectiveOutcome.kind === "completed" && turnEnded === "completed" && agent.turn.textEvents + agent.turn.toolCalls === 0) {
      turnEnded = "failed";
    }
    agent.catchupBatch = null;
    agent.turn = {
      textEvents: 0,
      toolCalls: 0,
      runtimeErrors: 0,
      thinkingEvents: 0,
      deferredAntigravityWarningModelOutput: false,
      antigravityDeferredText: "",
      antigravityModelConfirmed: false,
    };
    agent.steerHold = { compacting: false, refusals: 0, reconnecting: false };
    agent.lastTurnProgressAtMs = null;
    agent.nonProgressEventSinceProgress = false;
    agent.turnEnds += 1;
    // #136: a trial delivery taken with no model output since: the trial failed (model output passed it already).
    this.judgeTrialAtTurnEnd(agent);
    // Focus: a turn that ended with no model output shows nothing about the input that opened it.
    this.dropPendingModelSeen(agent, "turn_ended_without_output");
    // Focus: the steers this turn accepted are shown by its clean end only.
    this.settleSteeredFocusBodies(agent, session, effectiveOutcome.kind === "completed");
    // Task #triage:#399: the turn's outstanding notice ends with it; what it
    // held is handed over below, once, as the next turn's input.
    this.releaseNoticeHold(agent, "turn_end");
    this.reportFirstTurnEnded(agent, turnEnded);
    const pendingNoticeForFailure = effectiveOutcome.kind === "failed" && failedTurnError && turnTargets.length > 0
      ? { targets: turnTargets, partialOutput: turnHadProgress, error: failedTurnError }
      : null;
    if (terminal) {
      if (pendingNoticeForFailure && !agent.stopping) {
        this.emitFailedTurnNoticeIfEnabled(agent, pendingNoticeForFailure);
      }
      return;
    }
    if (!this.isCurrent(agent) || agent.session !== session) return;
    // #triage:#744 (item 3): if this turn failed with zero output and zero tool
    // calls due to a strictly transient error and nothing else is queued to wake
    // the agent, schedule at most one automatic re-wake with backoff.
    // #proj-runtime:#139: emit `agent:turn_failed` after auto-rewake fails or skips.
    let autoRewakeHandled = false;
    if (
      (agent.serverFeatures ?? agent.request.config).transientFailureAutoRewake === true
      && effectiveOutcome.kind === "failed"
      && rewakeReason !== null
      && !turnHadProgress
      && !turnWasAutoRewake
      && !agent.stopping
      && !this.drain.holds(agent.agentId)
      && agent.turnEndCompaction.inFlight === null
      && !agent.credentialAccountChanged
      && !this.custodyActive(agent)
    ) {
      if (agent.pending.length === 0) {
        autoRewakeHandled = this.scheduleZeroProgressTransientRewake(agent, session, rewakeReason, turnInputText, {
          pendingFailedTurnNotice: pendingNoticeForFailure,
        });
      } else if (agent.flushing) {
        // Fast-failing adapter emitted turn_ended before handOff's session.prompt settled
        // and removed the just-delivered batch from agent.pending.
        agent.deferredZeroProgressTransientRewake = {
          reason: rewakeReason,
          inputText: turnInputText,
          pendingFailedTurnNotice: pendingNoticeForFailure,
        };
        autoRewakeHandled = true;
      }
    }
    if (!autoRewakeHandled && pendingNoticeForFailure && !agent.stopping) {
      this.emitFailedTurnNoticeIfEnabled(agent, pendingNoticeForFailure);
    }
    // Working → Idle only when the turn is over and nothing waited for it: a
    // held delivery handed over now opens the next turn, whose end is the edge.
    const idleEdge = effectiveOutcome.kind !== "failed" && agent.pending.length === 0;
    // A clean turn end: the runtime ended it itself, with output (not aborted, not failed).
    const cleanEnd = turnEnded === "completed";
    void this.flushPending(agent, session).then(() => {
      if (idleEdge) this.notifyWorkingToIdle(agent, session);
      // Server features: a turn end is a "became idle" fact (reconciler step 6).
      this.reconcile(agent, "turn_end");
      // Only one of the two acts on a turn end: warm recycle goes first when
      // its gate passes (the session is about to be replaced; compacting it
      // first would pay for a context nothing resumes).
      if (idleEdge && !this.maybeMarkWarmRecycle(agent, session, cleanEnd)) void this.maybeCompactAtTurnEnd(agent, session);
    });
  }

  /**
   * RFC 070 §6.5 (wakeRecycleWarm.ts): at a clean turn end with nothing
   * running, held or queued, a session of a summary runtime whose last reported
   * context is past the warm threshold (on a window of at least 400k) is
   * marked. Past the ceiling it is ended now; otherwise after the quiet
   * period, unless a delivery arrives first (`cancelWarmRecycle`). Only while
   * the Server's `wake_recycle_warm` is on, for the runtimes whose summary
   * supplies the next start's facts (`summarySuppliesResumeFacts`). Returns whether it marked.
   */
  private maybeMarkWarmRecycle(agent: HostedAgent, session: Session, cleanEnd: boolean): boolean {
    const config = this.warmRecycleConfig(agent);
    if (!config) return false;
    // A mark cancelled before its stop (a delivery) skipped its turn end's
    // compaction: this turn end is compaction's, below the ceiling (asked
    // once; the turn end after it may mark again).
    const yieldToCompaction = this.warmRecycle.takeYield(agent.agentId, session.id);
    const summary = agent.summary?.current() ?? null;
    const context = summary && summary.sessionId === session.id ? summary.context : null;
    // The turn-end compaction gate's facts: the last reported context and the model's window.
    const priorRecycleYielded = this.wakeRecycleFailures.hasFailed(agent.agentId, session.id);
    if (priorRecycleYielded && this.wakeRecycleFailures.noteYield(agent.agentId, session.id, "warm_recycle")) {
      this.deps.recordEvent("daemon.agent.wake_recycle.yielded", {
        agentId: agent.agentId,
        runtime: agent.runtimeId,
        gate: "warm_recycle",
        reason: "prior_recycle_start_failed",
        host: "oar",
      });
    }
    const decision = cleanEnd && !this.warmRecycle.declined(agent.agentId, session.id) && !priorRecycleYielded && this.warmRecycleStoppable(agent, session)
      ? decideWarmRecycleMark(config, { contextTokens: context?.tokens ?? null, windowTokens: context?.window ?? null })
      : null;
    if (!decision?.mark || (yieldToCompaction && decision.band === "quiet")) {
      // This turn end decides again: a mark an earlier one left is not kept past it.
      this.warmRecycle.cancel(agent.agentId);
      return false;
    }
    const mark: WarmRecycleMark = { sessionId: session.id, contextTokens: decision.contextTokens, windowTokens: decision.windowTokens, band: decision.band, markedAtMs: this.now() };
    this.warmRecycle.mark(agent.agentId, mark, decision.band === "quiet" ? { quietMs: config.quietMs, onQuiet: () => this.stopForWarmRecycle(agent, session) } : null);
    const described = describeWarmRecycleMarked(this.warmRecycleTraceBase(agent), mark, config);
    this.deps.recordEvent(WARM_RECYCLE_MARKED_EVENT, described.attrs);
    logger.info(described.logLine);
    if (decision.band === "ceiling") this.stopForWarmRecycle(agent, session);
    return true;
  }

  /** The warm-recycle knobs for this agent, or null when it is off for it (the flag, the local off switch, a runtime with no facts for the next start). */
  private warmRecycleConfig(agent: HostedAgent): WarmRecycleConfig | null {
    const agentConfig = this.agentConfig(agent);
    const features = agent.serverFeatures ?? pickAgentServerFeatures(agentConfig);
    const config = resolveWarmRecycleConfig({ envVars: agentConfig.envVars, wakeRecycleWarm: features.wakeRecycleWarm === true });
    if (!config.enabled || !warmRecycleCoversRuntime("oar", agent.runtimeId, agent.sessionCapabilities?.contextUsage, { includeExcludedRuntime: config.includeExcludedRuntime })) return null;
    return config;
  }

  private warmRecycleTraceBase(agent: HostedAgent) {
    return { agentId: agent.agentId, launchId: agent.launchId ?? undefined, runtime: agent.runtimeId, host: "oar" as const };
  }

  /**
   * Idle as the cold-idle stop reads it (`reconcileColdIdle`): no turn,
   * compaction, background task or sub-agent, nothing held or being written;
   * and, as the legacy host's `warmRecycleStoppable`, no failure or hold in
   * the way. Of the legacy checks: the provider-limit wait, a credential
   * hold (an invalid credential or a provider limit on it) and a drain are
   * `stalledWithWorkDeliveryHold`; the live runtime error is `lastFailure`
   * (cleared by a turn start, so set only by this session's latest turn).
   * Not mirrored, being covered elsewhere: a sticky failure (input too large,
   * an unusable model) fails its turn, which is no clean end, and ends or
   * replaces the session there. Runtime CLI version floors
   * (`COLD_IDLE_RUNTIME_VERSION_FLOORS`, e.g. Claude `2.1.220`) are enforced
   * here just as in `AgentProcessManager.warmRecycleStoppable`.
   */
  private warmRecycleStoppable(agent: HostedAgent, session: Session): boolean {
    if (!this.isCurrent(agent) || agent.session !== session || agent.stopping || !agent.committed) return false;
    if (this.codexRealtime.isActive(agent.agentId)) return false;
    if (!runtimeVersionAllowsColdIdle(agent.runtimeId, this.deps.detectedRuntimeCliVersion?.(agent.runtimeId))) return false;
    if (agent.steerHold.compacting || agent.turnEndCompaction.inFlight) return false;
    if (agent.lastFailure !== null || this.stalledWithWorkDeliveryHold(agent) !== null) return false;
    if (agent.pending.length > 0 || agent.carried.length > 0 || agent.flushing) return false;
    if (agent.openToolCalls.size > 0) return false;
    const status = session.status().value;
    // #proj-runtime:#87: OAR #953 records outside-turn output on idle
    // `status.activity` instead of flipping `status.kind` to `running`;
    // a subsequent turn (`prompt` / `turn_active` → `turn_ended`) clears it,
    // so any `status.activity` means the runtime produced work after the last
    // turn ended and the quiet window was not quiet.
    if (this.agentNotIdle(agent, session) !== null || status.kind !== "idle" || status.activity !== undefined) return false;
    // Ending the session kills its running tasks (sub-agents, background commands, and open post-turn tool calls): a task with no end holds it (as in reconcileColdIdle).
    return agent.taskRows.runningCount(Number.POSITIVE_INFINITY) === 0 && this.activePostTurnToolCount(agent) === 0;
  }

  /**
   * The warm-recycle stop: everything is decided again, then the session is
   * ended as the cold-idle stop ends it (clean, the session kept, the next
   * delivery's start is the Server's); that start finds the stop remembered
   * and recycles (`planWakeSessionRecycle`, `warmStop`).
   */
  private stopForWarmRecycle(agent: HostedAgent, session: Session): void {
    const mark = this.warmRecycle.pending(agent.agentId);
    if (!mark) return;
    if (mark.sessionId !== session.id || !this.warmRecycleConfig(agent) || !this.warmRecycleStoppable(agent, session)) {
      this.cancelWarmRecycle(agent, { reason: "not_idle" });
      return;
    }
    const nowMs = this.now();
    this.warmRecycle.stopped(agent.agentId, nowMs);
    const described = describeWarmRecycleStopped(this.warmRecycleTraceBase(agent), mark, nowMs);
    this.deps.recordEvent(WARM_RECYCLE_STOPPED_EVENT, described.attrs);
    logger.info(described.logLine);
    this.planEnd(agent, session, "cold_idle_recycle", null);
    this.specHandbacks.mark(agent.agentId);
    void this.endSession(agent, "warm_recycle");
  }

  /** A delivery before the stop: the session keeps running, and its next clean turn end decides again. */
  private cancelWarmRecycle(agent: HostedAgent, cause: { reason: WarmRecycleCancelReason; senderKind?: WarmRecycleSenderKind; triggerKind?: string }): void {
    // The mark skipped its turn end's compaction: the next turn end is compaction's (`takeYield`).
    const mark = this.warmRecycle.cancel(agent.agentId, { yieldNext: true });
    if (!mark) return;
    const described = describeWarmRecycleCancelled(this.warmRecycleTraceBase(agent), mark, this.now(), cause);
    this.deps.recordEvent(WARM_RECYCLE_CANCELLED_EVENT, described.attrs);
    logger.info(described.logLine);
  }

  /**
   * #proj-runtime:#54 phase 3: at a turn end with nothing running, held or
   * queued, a session whose installation OAR declares manual compaction and a
   * trustworthy context size and window for, on a rolled-out runtime (`turnEndCompactionAllowed`),
   * and whose last reported context is past the
   * threshold (on a window of at least 400k) compacts with OAR's
   * `Session.compact()`. A refusal (Codex: a goal active, input queued) is a
   * skip: the arm is kept for a later turn end. Deliveries that arrive during
   * it are held (`handOff`) and handed over once it settles.
   */
  private async maybeCompactAtTurnEnd(agent: HostedAgent, session: Session): Promise<void> {
    if (!turnEndCompactionAllowed(agent.runtimeId, agent.sessionCapabilities)) return;
    if (!this.isCurrent(agent) || agent.session !== session || agent.stopping || !agent.committed) return;
    const state = agent.turnEndCompaction;
    if (state.inFlight) return;
    const agentConfig = this.agentConfig(agent);
    const features = agent.serverFeatures ?? pickAgentServerFeatures(agentConfig);
    const config = resolveTurnEndCompactionConfig({ envVars: agentConfig.envVars, turnEndCompaction: features.turnEndCompaction === true });
    if (!config.enabled) return;
    const summary = agent.summary?.current() ?? null;
    const context = summary && summary.sessionId === session.id ? summary.context : null;
    const facts: TurnEndContextFacts = { contextTokens: context?.tokens ?? null, windowTokens: context?.window ?? null };
    const armed = state.arming.observe(session.id, facts.contextTokens, config.minContextTokens);
    const decision = decideTurnEndCompaction(config, facts, armed);
    const base = { agentId: agent.agentId, launchId: agent.launchId ?? undefined, runtime: agent.runtimeId, host: "oar", ...turnEndCompactionTraceAttrs(config, facts) };
    if (!decision.fire) {
      // One event per session and reason, so a busy agent's every turn end doesn't repeat it.
      const key = `${session.id}:${decision.reason}`;
      if (state.lastSkipKey !== key) {
        state.lastSkipKey = key;
        this.deps.recordEvent(TURN_END_COMPACTION_EVENT, { ...base, outcome: `skipped:${decision.reason}` });
      }
      return;
    }
    const notIdle = this.agentNotIdle(agent, session);
    const blocked = !session.compact
      ? "unsupported"
      : agent.steerHold.compacting
        ? "compacting"
        : agent.pending.length > 0 || agent.carried.length > 0 || agent.flushing
          ? "deliveries_waiting"
          : notIdle !== null
            ? notIdle
            : session.status().value.kind !== "idle"
              ? "agent_busy"
              : null;
    if (blocked) {
      // Not this turn end; the next one decides again (the arm is kept).
      this.deps.recordEvent(TURN_END_COMPACTION_EVENT, { ...base, outcome: `skipped:${blocked}` });
      return;
    }
    const startedAtMs = this.now();
    state.inFlight = { startedAtMs, heldSinceMs: null };
    state.arming.markFired();
    // What the runtime's own compaction shows, from the moment it is asked for: the agent already answered, and is not stuck.
    this.publish(agent, "working", "Compacting context", "compacting_context");
    this.deps.recordEvent(TURN_END_COMPACTION_EVENT, { ...base, outcome: "started" });
    let outcome: Awaited<ReturnType<NonNullable<Session["compact"]>>> | null = null;
    let thrown = false;
    try {
      outcome = await session.compact!({ timeoutMs: TURN_END_COMPACTION_WAIT_MS });
    } catch (error) {
      thrown = true;
      logger.warn(`[Agent ${agent.agentId}] Turn-end compaction failed to run: ${errorMessage(error)}`);
    }
    const inFlight = state.inFlight;
    state.inFlight = null;
    const nowMs = this.now();
    const result = thrown || !outcome
      ? "failed:threw"
      : outcome.kind === "completed"
        ? "completed"
        : outcome.kind === "rejected"
          ? `refused:${outcome.code}`
          : outcome.kind === "aborted"
            ? "aborted"
            : `${outcome.kind}:${outcome.code}`;
    // A refusal did nothing: keep the arm for a later turn end.
    if (outcome?.kind === "rejected") state.arming.rearm();
    const after = agent.summary?.current() ?? null;
    this.deps.recordEvent(TURN_END_COMPACTION_EVENT, {
      ...base,
      outcome: result,
      duration_ms: nowMs - startedAtMs,
      ...(after && after.sessionId === session.id && after.context ? { context_after_tokens: after.context.tokens } : {}),
      deliveries_held: agent.pending.length,
      ...(inFlight?.heldSinceMs != null ? { hold_ms: nowMs - inFlight.heldSinceMs } : {}),
    });
    logger.info(turnEndCompactionLogLine({ agentId: agent.agentId, host: "oar", outcome: result, contextTokens: facts.contextTokens, contextAfterTokens: after && after.sessionId === session.id && after.context ? after.context.tokens : null, durationMs: nowMs - startedAtMs }));
    // Hand over what waited behind it (nothing else would: a compaction is no turn, so no turn end flushes them).
    if (this.isCurrent(agent) && agent.session === session && agent.pending.length > 0) void this.flushPending(agent, session);
    // Nothing waited: back to quiet status, without the idle hooks (they ran at the turn end before it; a compaction ends no work).
    else if (this.isCurrent(agent) && agent.session === session && !agent.stopping && session.status().value.kind === "idle") this.publishQuietTurnStatus(agent);
  }

  /**
   * The idle hook, once the agent is still this launch's, idle, with nothing
   * held; then the app Inbox drain, as the legacy host's idle transition runs
   * `notifyAgentWorkingToIdle` then `drainAppInboxAfterIdleTransition`.
   */
  private notifyWorkingToIdle(agent: HostedAgent, session: Session): void {
    if (!this.isCurrent(agent) || agent.session !== session || agent.stopping) return;
    if (agent.pending.length > 0 || agent.flushing || session.status().value.kind !== "idle") return;
    // A host-asked compaction is no work of the agent's: a turn end it reports runs no idle hooks.
    if (agent.turnEndCompaction.inFlight) return;
    if (this.deps.onAgentWorkingToIdle) {
      try {
        this.deps.onAgentWorkingToIdle(agent.agentId);
      } catch (error) {
        // Runs in the session's event handling; never let it escape.
        logger.error(`[Agent ${agent.agentId}] Working-to-idle listener failed`, error);
      }
    }
    this.drainAppInboxAtIdle(agent);
  }

  /**
   * An item the agent was not told of yet is offered at the idle edge: the
   * one a Server wake started this launch for (that start's first input
   * carries no app notice), or one whose notice did not land. Advisory, as
   * the legacy host's drain: the agent is live here, nothing is started.
   */
  private drainAppInboxAtIdle(agent: HostedAgent): void {
    if (!this.deps.appInboxForAgent) return;
    let items: readonly AgentInboxAppItem[];
    try {
      items = this.deps.appInboxForAgent(agent.agentId).list();
    } catch (error) {
      // Runs in the session's event handling: a store failure must not escape.
      logger.error(`[Agent ${agent.agentId}] Failed to read App Inbox at idle`, error);
      this.deps.recordEvent("daemon.agent.app_inbox_notice", { agentId: agent.agentId, outcome: "store_read_failed", host: "oar" }, "error");
      return;
    }
    this.pruneAppNoticeMemo(agent.agentId, items);
    const first = items.find((item) => !this.appItemNoticed(agent.agentId, item));
    if (!first) return;
    this.deps.recordEvent("daemon.agent.app_inbox_notice", { agentId: agent.agentId, outcome: "idle_drain", pending_app_items: items.length, host: "oar" });
    void this.notifyAgentAppInbox(agent.agentId, first, { startStoppedAgent: false }).catch((error) => {
      logger.error(`[Agent ${agent.agentId}] Failed to drain App Inbox at idle`, error);
      // As the legacy host's drain: a throw outside the notice's own outcomes is traced.
      this.deps.recordEvent("daemon.agent.app_inbox_notice", { agentId: agent.agentId, outcome: "drain_threw", error_class: errorClassOf(error), host: "oar" }, "error");
    });
  }

  private appItemNoticed(agentId: string, item: AgentInboxAppItem): boolean {
    const memo = this.appNoticedByAgent.get(agentId);
    return memo !== undefined && appInboxItemNoticed(memo, item);
  }

  private markAppItemsNoticed(agentId: string, items: readonly AgentInboxAppItem[]): void {
    let memo = this.appNoticedByAgent.get(agentId);
    if (!memo) {
      memo = new Map();
      this.appNoticedByAgent.set(agentId, memo);
    }
    for (const item of items) memo.set(item.itemId, item.createdAtMs);
  }

  /** Forget items the Inbox no longer lists, and the memo once empty (the legacy host's pruneAppInboxNoticeMemo). */
  private pruneAppNoticeMemo(agentId: string, items: readonly AgentInboxAppItem[]): void {
    const memo = this.appNoticedByAgent.get(agentId);
    if (!memo) return;
    const current = new Set(items.map((item) => item.itemId));
    for (const itemId of memo.keys()) {
      if (!current.has(itemId)) memo.delete(itemId);
    }
    if (memo.size === 0) this.appNoticedByAgent.delete(agentId);
  }

  /**
   * A failed turn, by OAR's typed failure class, mapped to the legacy host's
   * handling of the same runtime fact. Returns whether the session was ended.
   */
  private onFailedTurn(
    agent: HostedAgent,
    outcome: Extract<TurnOutcome, { kind: "failed" }>,
    options: { fallbackBackoff?: boolean; omitTraceExcerpt?: boolean } = {},
  ): {
    terminal: boolean;
    rewakeReason: ZeroProgressTransientRewakeReason | null;
    failedTurnError: {
      errorClass: string | null;
      rawMessage: string;
      providerLimitKind: FailedTurnProviderLimitKind | null;
      providerLimitUntilMs: number | null;
      credentialInvalid: boolean;
    };
  } {
    const runtimeId = agent.runtimeId;
    const { diagnostic, fromText, failure } = classifiedFailure(outcome);
    const phase: RuntimeErrorPhase = agent.modelOutput ? "turn" : "session_init";
    // Reconciler step 10b: the live runtime error an exit reads (its
    // recoverable class), until the next turn starts. A runtime_exited
    // failure is the exit itself (`turnCutByExit`).
    if (failure !== "runtime_exited") agent.lastFailure = { failure, reason: outcome.reason };
    // The plan does not include the model (task #352) or the model requires
    // usage credits (#proj-runtime:#152): the user changes the model or plan.
    // Check across non-auth failures so OAR `quota` / `billing` / `rate_limited`
    // classifications never shadow a model-specific access refusal.
    const planAccess = failure !== "auth" && diagnostic.requiredAction === "user_model_access";
    const failureEnvelope = !options.omitTraceExcerpt && outcome.reason
      ? buildRuntimeErrorDiagnosticEnvelope(outcome.reason)
      : null;
    const failureExcerpt = options.omitTraceExcerpt ? undefined : failureEnvelope?.eventAttrs.runtime_error_message_excerpt;
    this.deps.recordEvent("daemon.agent.oar.turn_failed", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: runtimeId,
      phase,
      failure,
      ...(fromText ? { failure_from_text: true } : {}),
      ...(planAccess ? { required_action: "user_model_access" } : {}),
      runtime_error_class: diagnostic.errorClass,
      runtime_error_fingerprint: diagnostic.fingerprint,
      ...(typeof failureExcerpt === "string" && failureExcerpt.length > 0 ? { runtime_error_message_excerpt: failureExcerpt } : {}),
      ...(failureEnvelope?.spanAttrs.runtime_error_message_truncated ? { runtime_error_message_truncated: true } : {}),
    }, "error", agent.turnTrace.traceContext);
    // #proj-raft-computer:#46 (reconciler step 4a): a rejected sign-in, a
    // plan without the model, an exhausted billing balance: the credential's
    // current version is invalid, the session is not broken. Recorded on the
    // credential (both hosts hold every agent it applies to); this session
    // keeps running, no E1, and its deliveries are held until the credential
    // changes, a turn on it produces model output, or a person stops the
    // agent (Retry). The user still sees what to do.
    const credentialInvalid: { reason: CredentialInvalidReason; detail: string } | null = failure === "auth"
      ? { reason: "user_reauth", detail: formatRuntimeLoginRequiredMessage(runtimeId, this.agentConfig(agent).model) }
      : planAccess
        ? { reason: "user_model_access", detail: formatRuntimePlanAccessMessage(runtimeId, this.agentConfig(agent).model) }
        : failure === "billing"
          ? { reason: "billing", detail: formatRuntimeBillingExhaustedMessage(runtimeId) }
          : null;
    if (credentialInvalid) {
      // This agent shows its own error (what to do), not the held notice.
      agent.credentialInvalidVisibility = { kind: "own_error" };
      this.clearZeroProgressTransientRewake(agent, "credential_invalid");
      const httpStatus = outcome.status ?? (typeof failureEnvelope?.spanAttrs.runtime_error_http_status === "number"
        ? failureEnvelope.spanAttrs.runtime_error_http_status
        : undefined);
      this.recordCredentialInvalid(agent, credentialInvalid.reason, failure, undefined, {
        runtime_error_class: diagnostic.errorClass,
        runtime_error_fingerprint: diagnostic.fingerprint,
        ...(httpStatus !== undefined ? { runtime_error_http_status: httpStatus } : {}),
        ...(typeof failureExcerpt === "string" && failureExcerpt.length > 0 ? { runtime_error_message_excerpt: failureExcerpt } : {}),
        ...(failureEnvelope?.spanAttrs.runtime_error_message_truncated ? { runtime_error_message_truncated: true } : {}),
      });
      this.publish(agent, "error", credentialInvalid.detail, "runtime_error", [], diagnostic);
      return {
        terminal: false,
        rewakeReason: null,
        failedTurnError: {
          errorClass: planAccess ? "ModelConfigError" : failure === "billing" ? "BillingError" : "AuthError",
          rawMessage: outcome.reason || credentialInvalid.detail,
          providerLimitKind: null,
          providerLimitUntilMs: null,
          credentialInvalid: failure === "auth",
        },
      };
    }
    // Reconciler step 12 (rows C8, C9): a failure a new message would only
    // repeat. No terminal record: a session that no longer fits is replaced
    // (once), an unusable model gives the agent back to the server at once.
    const sticky: "input_too_large" | "model_unsupported" | null = failure === "input_too_large"
      ? "input_too_large"
      : failure === "model_unavailable" ? "model_unsupported" : null;
    if (!sticky) {
      // #proj-raft-computer:#46 (design row C6): a provider limit is the
      // credential's. Recorded there, it holds this agent's deliveries, and
      // those of every agent on the same shared sign-in on either host, until
      // it ends; the session keeps running.
      // #proj-runtime:#155: fallback backoff for an unrecognized Antigravity
      // synthetic warning is scoped to this agent only (`agentScoped: true`)
      // because an unclassified warning is not evidence of a credential-wide
      // rate limit and must not fan out to peer agents sharing the login.
      const structuredLimit = oarFailureProviderLimit(failure, outcome, runtimeId);
      const fallbackLimit: RuntimeErrorProviderLimit | null = !structuredLimit && options.fallbackBackoff
        ? { kind: "transient_rate_limit", source: "text" }
        : null;
      const providerLimit = structuredLimit ?? fallbackLimit;
      if (providerLimit) {
        if (providerLimit.kind === "quota_exhausted") {
          this.clearZeroProgressTransientRewake(agent, "quota_exhausted");
        }
        this.recordProviderLimit(agent, providerLimit, failure, fallbackLimit ? { agentScoped: true } : undefined);
        if (providerLimit.kind === "quota_exhausted" && providerLimitReportedResetInMs(providerLimit, this.now()) === undefined) {
          this.waitForAccountUsageReset(agent, failure).catch((error) => logger.warn(`[Agent ${agent.agentId}] account usage read after a used-up quota failed: ${String(error)}`));
        }
      }
      const visibleDetail = failure === "unknown"
        && phase === "session_init"
        && !providerLimit
        && diagnostic.errorClass === "RuntimeError"
        && isGenericRuntimeErrorFallbackMessage(outcome.reason)
        ? formatRuntimeImmediateStartFailureMessage(runtimeId, {
            customClaudeProvider: runtimeId === "claude" && isClaudeCustomProviderConfig(this.agentConfig(agent)),
          })
        : `${runtimeDisplayName(runtimeId)} turn failed: ${outcome.reason}`;
      const parsedResetMs = providerLimit?.resetsAt ? Date.parse(providerLimit.resetsAt) : Number.NaN;
      const failedTurnError = {
        errorClass: diagnostic.errorClass || failure,
        rawMessage: outcome.reason || visibleDetail,
        providerLimitKind: providerLimit?.kind ?? null,
        providerLimitUntilMs: Number.isFinite(parsedResetMs) ? parsedResetMs : null,
        credentialInvalid: false,
      };
      const classifiedTemporary = (agent.serverFeatures ?? agent.request.config).failedTurnNotice === true
        && providerLimit?.kind !== "quota_exhausted"
        && failure !== "model_refused"
        ? classifyFailedTurnFailure({
          errorClass: failedTurnError.errorClass,
          rawMessage: failedTurnError.rawMessage,
          providerLimitKind: failedTurnError.providerLimitKind,
          providerLimitUntilMs: failedTurnError.providerLimitUntilMs,
          credentialInvalid: false,
          nowMs: this.now(),
        })
        : null;
      const keepStatusLightOnTemporaryError = Boolean(
        classifiedTemporary && RETRYABLE_FAILED_TURN_CLASSES.has(classifiedTemporary.failureClass),
      );
      if (keepStatusLightOnTemporaryError) {
        this.publish(agent, "online", "Process idle", "idle", [{ kind: "text", text: `Error: ${visibleDetail}` }]);
      } else {
        this.publish(agent, "error", visibleDetail, "runtime_error", [], diagnostic);
      }
      const rewakeReason = zeroProgressTransientRewakeReason({
        turnHadProgress: false,
        alreadyAutoRewoken: false,
        errorClass: diagnostic.errorClass,
        oarFailure: failure,
        rawMessage: outcome.reason,
        providerLimit,
        modelRefusal: failure === "model_refused",
        credentialInvalid: false,
        stickyOrTerminal: false,
        interruptedOrExited: failure === "runtime_exited",
      });
      return {
        terminal: false,
        rewakeReason,
        failedTurnError,
      };
    }
    // RFC 071 §7 E1, before the launch is released (it names launch and session).
    const evidence = terminalFailureFromRawText("sticky_runtime_error", outcome.reason);
    this.sendRuntimeOutcome(agent, {
      kind: "terminal_failure",
      failureKind: evidence.failureKind,
      fingerprint: evidence.fingerprint,
      errorClass: evidence.errorClass,
    });
    const label = runtimeDisplayName(runtimeId);
    const records = this.exitStreaks.sticky;
    logger.warn(`[Agent ${agent.agentId}] ${runtimeId} turn failed (${failure}); ending the OAR session`);
    if (sticky === "model_unsupported") {
      const config = this.agentConfig(agent);
      records.noteUnusableModel(agent.agentId, { runtime: config.runtime || runtimeId, model: config.model ?? null });
      this.handStickyFailureToServer(agent, "model_unsupported", `${label} cannot use this model: ${outcome.reason}`, failure, diagnostic);
      return {
        terminal: true,
        rewakeReason: null,
        failedTurnError: {
          errorClass: "ModelConfigError",
          rawMessage: outcome.reason,
          providerLimitKind: null,
          providerLimitUntilMs: null,
          credentialInvalid: false,
        },
      };
    }
    if (records.sessionReset(agent.agentId)) {
      this.handStickyFailureToServer(agent, "session_needs_reset", `${label} failed again in the new session Raft started for it (${formatRuntimeInputTooLargeMessage(runtimeId)}). Raft stopped starting new sessions. ${formatRuntimeResetSessionGuidance()}`, failure, diagnostic);
      return {
        terminal: true,
        rewakeReason: null,
        failedTurnError: {
          errorClass: "InputTooLargeError",
          rawMessage: outcome.reason,
          providerLimitKind: null,
          providerLimitUntilMs: null,
          credentialInvalid: false,
        },
      };
    }
    this.publish(agent, "error", formatRuntimeInputTooLargeMessage(runtimeId), "runtime_error", [], diagnostic);
    this.replaceSession(agent, "input_too_large");
    return {
      terminal: true,
      rewakeReason: null,
      failedTurnError: {
        errorClass: "InputTooLargeError",
        rawMessage: outcome.reason,
        providerLimitKind: null,
        providerLimitUntilMs: null,
        credentialInvalid: false,
      },
    };
  }

  /**
   * Reconciler step 12 (row C8, the legacy host's
   * `replaceSessionAfterStickyFailure`): the session no longer fits the
   * model. The server forgets it (`agent:session:invalidate`, as D4 does)
   * and the agent starts again here on a new session, with the deliveries
   * the old one held (`restartAfterEnd`), once: the same failure before a
   * turn of the new one completes is the server's (`session_needs_reset`).
   */
  private replaceSession(agent: HostedAgent, cause: SessionResetCause): void {
    const session = agent.session;
    if (agent.recycledFromSessionId) {
      this.recordFailedWakeRecycleStart(agent, cause);
    } else {
      this.exitStreaks.sticky.noteSessionReset(agent.agentId, cause);
    }
    if (session?.id && !this.isSessionPendingProgress(agent)) {
      this.forgetSessionContext(agent, session.id);
      this.deps.sendToServer({ type: "agent:session:invalidate", agentId: agent.agentId, sessionId: session.id, ...(agent.launchId ? { launchId: agent.launchId } : {}), reason: cause });
    }
    const label = runtimeDisplayName(agent.runtimeId);
    this.deps.recordEvent("daemon.agent.session_replaced", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      cause,
      session_id_present: Boolean(session?.id),
      carried_count: [...agent.carried, ...agent.pending].filter((delivery) => !this.isTransient(delivery)).length,
      host: "oar",
    }, "error");
    this.publish(agent, "working", `${label} session no longer fits the model's input limit; starting a new session…`, "runtime_unavailable", [{
      kind: "text",
      text: `The ${label} session no longer fits the model's input limit. Starting a new session; earlier runtime context is not restored. Raft messages and workspace files are kept.`,
    }]);
    this.restartAfterEnd(
      agent,
      { kind: "session_replaced", session: { kind: "new", reason: "no_session" }, crashStreak: this.exitStreaks.crashStreak(agent.agentId), hold: null },
      "session_replaced",
      0,
      () => { void this.endSession(agent, "terminal_runtime_error"); },
    );
  }

  /**
   * Reconciler step 12 (the legacy host's `handStickyFailureToServer`): the
   * agent is given back to the server at the first report: a failed start
   * with a typed reason that pauses its automatic wakes at once
   * (`runtime_spawn_failed` to a server that does not count it), an error
   * the person sees, and the session ended (held deliveries stay unread on
   * the server).
   */
  private handStickyFailureToServer(
    agent: HostedAgent,
    stickyReason: "model_unsupported" | "runtime_repeated_failure" | "session_needs_reset",
    detail: string,
    failure: FailureClass,
    diagnostic: RuntimeErrorActivityDiagnostic,
    options?: { emitFailedTurn?: boolean; rawMessage?: string },
  ): void {
    const reason = reportedStickyFailureReason(stickyReason, this.serverCountsStickyReasons);
    if (agent.recycledFromSessionId) {
      this.recordFailedWakeRecycleStart(agent, stickyReason);
    }
    this.deps.recordEvent("daemon.agent.sticky_failure.handed_to_server", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      cause: failure,
      reason: stickyReason,
      reported_reason: reason,
      dropped_count: [...agent.carried, ...agent.pending].filter((delivery) => !this.isTransient(delivery)).length,
      host: "oar",
    }, "error");
    this.reportStartFailure(agent, detail, reason);
    this.publish(agent, "error", detail, "runtime_error", [], diagnostic);
    // Only non-turn-end callers (e.g. `recoverIdleRefusal`) emit here; turn-end
    // callers (`onFailedTurn`) emit once from `onTurnEnded` with the exact error.
    if (options?.emitFailedTurn === true && !agent.stopping) {
      const queuedMessages = [...agent.carried, ...agent.pending]
        .filter((delivery) => !this.isTransient(delivery))
        .map((delivery) => delivery.message);
      const stickyTargets = mergeFailedTurnTargets(
        mergeFailedTurnTargets(
          agent.activeTurnFailedTurnTargets,
          agent.carriedSupersededFailedTurnTargets,
        ),
        extractFailedTurnTargets(queuedMessages),
      );
      if (stickyTargets.length > 0) {
        agent.activeTurnFailedTurnTargets = [];
        agent.carriedSupersededFailedTurnTargets = [];
        agent.currentTurnHasManualRetry = false;
        agent.carriedManualRetryTargets = false;
        this.emitFailedTurnNoticeIfEnabled(agent, {
          targets: stickyTargets,
          partialOutput: agent.turn.textEvents + agent.turn.toolCalls > 0,
          error: {
            errorClass: diagnostic.errorClass || failure,
            rawMessage: options.rawMessage ?? detail,
            providerLimitKind: null,
            providerLimitUntilMs: null,
            credentialInvalid: false,
          },
        });
      }
    }
    void this.endSession(agent, "terminal_runtime_error");
  }

  /**
   * Reconciler step 10b (rows D1-D6; before it the OAR host never
   * restarted an agent on an exit): the runtime exited on its
   * own. The legacy host's rule decides (`planExit`, from `exitFacts`), and
   * this host acts on the plan:
   * - start now (D1 with deliveries held, D4 on a new session) or after the
   *   crash streak's backoff (D3, D6 with deliveries held) or the provider
   *   limit's wait (which a release of the limit ends early): the agent
   *   starts again here with them (`restartAfterEnd`).
   * - the next wake (D2, D5, D3 with nothing held, a credential hold): as
   *   before, the agent is released, `inactive` with the exit; held
   *   deliveries are dropped (a held tracked mention is handed back, so the
   *   server wakes the agent; plain ones stay unread for that start).
   * - the cap: handed to the server (`handCrashStreakToServer`).
   */
  private onExited(agent: HostedAgent, session: Session, code: number | null): void {
    this.deps.recordEvent("daemon.agent.oar.exited", { agentId: agent.agentId, launchId: agent.launchId ?? undefined, code, held: agent.pending.length }, "error");
    if (agent.recycledFromSessionId) {
      this.recordFailedWakeRecycleStart(agent, "process_exited");
    }
    const { facts, plan } = this.planEnd(agent, session, null, code);
    // A turn this exit cut short ends with it, as on the legacy host's close.
    agent.turnTrace.end(plan.clean ? "ok" : "error", {
      outcome: plan.clean ? "process-exit" : "process-crash",
      runtime_turn_boundary_satisfied: facts.turnBoundarySatisfied,
      runtime_exit_before_turn_boundary: !facts.turnBoundarySatisfied || undefined,
      exitCode: code,
    });
    // #proj-runtime:#139: emit failed-turn notice when a session exits mid-turn without turn_ended
    // and will not auto-restart, OR when the active/queued turn carried a manual retry (which is not
    // in the pending inbox and therefore will not be re-delivered after an automatic restart).
    const willAutoRestart = !plan.handToServer && (plan.start === "now" || typeof plan.start === "object");
    const activeCrashTargets = !facts.turnBoundarySatisfied ? agent.activeTurnFailedTurnTargets : [];
    const queuedRetryTargets = agent.carriedManualRetryTargets ? agent.carriedSupersededFailedTurnTargets : [];
    const manualRetryCrash = (activeCrashTargets.length > 0 && agent.currentTurnHasManualRetry) || queuedRetryTargets.length > 0;
    const crashTargets = mergeFailedTurnTargets(
      !willAutoRestart || agent.currentTurnHasManualRetry ? activeCrashTargets : [],
      queuedRetryTargets,
    );
    if (!plan.clean && (!willAutoRestart || manualRetryCrash) && crashTargets.length > 0) {
      agent.activeTurnFailedTurnTargets = [];
      agent.currentTurnHasManualRetry = false;
      if (queuedRetryTargets.length > 0) {
        agent.carriedSupersededFailedTurnTargets = [];
        agent.carriedManualRetryTargets = false;
      }
      this.emitFailedTurnNoticeIfEnabled(agent, {
        targets: crashTargets,
        partialOutput: agent.turn.textEvents + agent.turn.toolCalls > 0,
        error: {
          errorClass: null,
          rawMessage: `Runtime exited unexpectedly (code=${code ?? "null"})`,
          providerLimitKind: null,
          providerLimitUntilMs: null,
          credentialInvalid: false,
        },
      });
    }
    if (plan.handToServer) {
      this.handCrashStreakToServer(agent, session, plan, facts, code);
      return;
    }
    const restartInMs = plan.start === "now" ? 0 : typeof plan.start === "object" ? plan.start.afterMs : null;
    if (restartInMs !== null) {
      if (plan.session.kind === "new" && plan.session.reason === "resume_failed") {
        const label = runtimeDisplayName(agent.runtimeId);
        const what = plan.session.cause === "repeated_early_crash" ? "keeps crashing on resume" : "cannot be resumed";
        this.publish(agent, "working", `Stored ${label} session ${what}; starting a new session…`, "runtime_unavailable", [{
          kind: "text",
          text: `Stored ${label} session ${plan.session.sessionId} ${what}. Starting a new session; earlier runtime context may not be restored.`,
        }]);
      } else if (restartInMs > 0) {
        // D3, D6, a provider limit's wait: kept wakeable (the restart is this
        // host's), as the legacy host does.
        this.sendStatus(agent, "active");
        const what = plan.kind === "zero_evidence_turn" ? `Exited without output (exit code ${code ?? "unknown"})` : `Crashed (exit code ${code ?? "unknown"})`;
        const when = plan.hold === "provider_limit" ? "restarting when the provider limit ends" : `restarting in ${Math.ceil(restartInMs / 1000)} s`;
        this.publish(agent, "offline", `${what}; ${when}`, "runtime_crashed");
      }
      this.sendProcessExited(agent, code);
      this.restartAfterEnd(agent, plan, "exit", restartInMs, () => {
        this.release(agent, "runtime_exited");
        this.trackUnwind(agent.agentId, this.disposeSession(agent, session, "runtime_exited"));
      });
      return;
    }
    this.sendStatus(agent, "inactive", { code, signal: null });
    this.publish(agent, "offline", `Crashed (exit code ${code ?? "unknown"})`, "runtime_crashed");
    this.sendProcessExited(agent, code);
    // The next wake is the server's start (it re-selects the host).
    this.release(agent, "runtime_exited");
    this.trackUnwind(agent.agentId, this.disposeSession(agent, session, "runtime_exited"));
  }

  /**
   * Reconciler step 10b: an end's facts for `planExit`, read from OAR. What
   * OAR does not expose is read conservatively (README, "Exit and restart"):
   * - code: OAR's `exited` code; null when it has none, and for the daemon's
   *   own stops (planned before the dispose). Signal and OOM: never exposed
   *   (OAR keeps the pid): null and false, so an exit with no code is a crash
   *   (D5), never clean and never an early crash of a resumed session.
   * - turn boundary: no turn runs and the exit did not cut the last one short.
   * - runtime error: the last turn failed and no turn started since. Its
   *   recoverable class: OAR's failure class (`oarRecoverableExitError`), an
   *   unclassified one by its text as the legacy host reads it; a stream
   *   failure by the same text.
   * - sticky failure: never here: OAR's sticky failures (input too large, an
   *   unusable model) end the session through E1 first (`onFailedTurn`).
   * - inbox: every non-transient delivery held (OAR defers none), a first
   *   input held at the commit included.
   * - credential: the shared ledger's invalid record and provider limit.
   * - session: the session and the one the launch resumed; no known resume
   *   error (a resume OAR refuses at open hands the start to the legacy host
   *   before the commit), the shared early-crash record.
   * - model output, uptime since the session's open, the shared streaks, and
   *   the backoff policy (the legacy host's delivery backoff).
   * - a turn that did nothing (D6): an exit on its own with work held and no
   *   model output from the session.
   */
  private exitFacts(agent: HostedAgent, session: Session, expected: ExitExpectedTermination | null, code: number | null): ExitFacts {
    const { agentId } = agent;
    const now = this.now();
    const failure = agent.lastFailure;
    const held = [...agent.carried, ...agent.pending].filter((delivery) => !this.isTransient(delivery));
    return {
      code,
      signal: null,
      oom: false,
      turnBoundarySatisfied: !agent.turnOpen && !agent.turnCutByExit,
      expectedTermination: expected,
      runtimeError: failure !== null,
      stickyFailure: false,
      providerStreamFailure: failure !== null && isProviderStreamFailureText(failure.reason),
      recoverableError: failure ? oarRecoverableExitError(failure.failure, failure.reason) : null,
      inbox: { wakes: held.length > 0, pending: held.length > 0 },
      credential: {
        invalid: this.activeCredentialInvalid(agent) !== null,
        limitUntilMs: this.providerLimitForAgent(agent, now)?.record.untilMs ?? null,
      },
      nowMs: now,
      session: {
        sessionId: session.id,
        resumedSessionId: agent.launch?.options.resume ?? null,
        knownResumeError: null,
        resumeFailures: this.exitStreaks.resumeFailureRecord(agentId),
      },
      modelOutput: agent.modelOutput,
      // D6 on a persistent session (Tenny, review of #13336): an exit on its
      // own with work held and no model output from the session did nothing
      // the host can see, whether or not a turn ever started; planExit then
      // counts it (backoff and cap) where a plain clean exit would start
      // again at once, forever.
      zeroEvidenceTurn: expected === null && !agent.modelOutput && held.length > 0,
      uptimeMs: agent.openedAtMs === null ? 0 : Math.max(0, now - agent.openedAtMs),
      crashStreak: this.exitStreaks.crashStreak(agentId),
      capStreak: this.exitStreaks.capStreak(agentId),
      backoff: {
        baseMs: this.providerLimitBackoff.baseMs,
        maxMs: this.providerLimitBackoff.maxMs,
        jitterRatio: this.providerLimitBackoff.jitterRatio,
        jitterUnit: this.providerLimitBackoff.jitterRandom(),
      },
    };
  }

  /**
   * Reconciler step 10b: plan a session's end (an exit, or the daemon's own
   * stop: `expected`), keep what the plan leaves in the shared exit streaks,
   * and trace it (`daemon.agent.exit.planned`, as the legacy host does). A
   * new session chosen for a resume failure is forgotten by the server too.
   */
  private planEnd(agent: HostedAgent, session: Session, expected: ExitExpectedTermination | null, code: number | null): { facts: ExitFacts; plan: ExitPlan } {
    const { agentId } = agent;
    const facts = this.exitFacts(agent, session, expected, code);
    const plan = planExit(facts);
    this.exitStreaks.recordPlan(agentId, plan);
    const launchId = agent.launchId ?? undefined;
    if (plan.earlyCrashCounted && facts.session.resumedSessionId) {
      const fellBackFresh = plan.session.kind === "new" && plan.session.reason === "resume_failed";
      this.deps.recordEvent("daemon.runtime.resume_failed", {
        ...this.stallTraceAttrs(agent),
        session_id: facts.session.resumedSessionId,
        consecutive_count: fellBackFresh ? plan.sessionFacts.resumeFailure?.earlyCrashes ?? 0 : plan.resumeFailures?.count ?? 0,
        threshold: RESUME_FAILURE_THRESHOLD,
        fell_back_fresh: fellBackFresh,
        exit_code: code,
        uptime_ms_bucket: bucketMs(facts.uptimeMs),
      }, "error");
    }
    if (plan.session.kind === "new" && plan.session.reason === "resume_failed") {
      this.forgetSessionContext(agent, plan.session.sessionId);
      this.deps.sendToServer({ type: "agent:session:invalidate", agentId, sessionId: plan.session.sessionId, ...(launchId ? { launchId } : {}), reason: plan.session.cause });
    }
    this.deps.recordEvent("daemon.agent.exit.planned", {
      agentId,
      launchId,
      runtime: agent.runtimeId,
      host: "oar",
      expected_termination: expected ?? undefined,
      exit_code: code,
      oar_failure: agent.lastFailure?.failure,
      held_count: facts.inbox.pending ? [...agent.carried, ...agent.pending].length : 0,
      plan_kind: plan.kind,
      plan_start: typeof plan.start === "string" ? plan.start : "after",
      plan_start_after_ms: typeof plan.start === "string" ? undefined : plan.start.afterMs,
      plan_hold: plan.hold ?? undefined,
      plan_session: plan.session.kind === "new" ? `new:${plan.session.reason}` : plan.session.kind,
      plan_session_cause: plan.session.kind === "new" && plan.session.reason === "resume_failed" ? plan.session.cause : undefined,
      early_crash_counted: plan.earlyCrashCounted || undefined,
      crash_streak: plan.crashStreak,
      cap_streak: plan.capStreak,
      hand_to_server: plan.handToServer || undefined,
      keep_snapshot: plan.keepSnapshot,
    }, plan.clean ? "ok" : "error");
    return { facts, plan };
  }

  /**
   * Reconciler steps 9 and 10b: start the agent again on this host after its
   * session ended (`end` ends it), on the session the plan chose, with the
   * same launch (`process_spawned` `respawn`) and a new runner credential.
   * The deliveries the ended session held never leave the daemon (a plain one
   * was acked on custody, so the server has nothing to send again) and go in
   * the new start's first input, once. The start is registered at once, so a
   * server start meanwhile rebinds onto it (one start; its launch is named
   * too) and a delivery is held for it; it launches once the ended session is
   * undone and `delayMs` (the crash streak's backoff) is over. A start OAR
   * cannot run (`fallback`) shows the agent stopped (`restartFailed`).
   */
  private restartAfterEnd(
    agent: HostedAgent,
    plan: Pick<ExitPlan, "session" | "crashStreak" | "hold"> & { kind: ExitPlan["kind"] | "session_replaced" },
    cause: OarRestartCause,
    delayMs: number,
    end: () => void,
  ): void {
    const { agentId } = agent;
    // #136: a trial of this launch ends with it (before its deliveries are carried over).
    this.endCustodyTrial(agent, cause);
    // Out of the session before its end, which would drop them. A first
    // input the launch still held (a credential hold at its commit) is its
    // own: the restart builds one from the same start, with what it named.
    // So does a new session after a resume failure (the legacy host's cold
    // start): what the old session took is not in the new one.
    const held = [...agent.carried.splice(0), ...agent.pending.splice(0)];
    const heldFirstInput = held.find((delivery) => delivery.firstInput);
    const carried = held.filter((delivery) => !delivery.firstInput);
    heldFirstInput?.settle(false);
    const fallingBackToPriorSession = Boolean(
      agent.recycledFromSessionId
      && !(plan.session.kind === "new" && plan.session.reason === "spec_drop"),
    );
    const sameStartInputs = Boolean(heldFirstInput) || plan.kind === "resume_failed" || fallingBackToPriorSession || agent.freshSessionAwaitingProgress;
    const fallbackSessionId = fallingBackToPriorSession
      ? agent.recycledFromSessionId
      : (agent.freshSessionAwaitingProgress
        ? null
        : (plan.session.kind === "resume" ? plan.session.sessionId : null));
    // A restart for server features starts on them (the request still carries the ones it started on).
    const requestConfig = cause === "server_features" && agent.serverFeatures
      ? withAgentServerFeatures(agent.request.config, agent.serverFeatures)
      : agent.request.config;
    const config: AgentConfig = { ...requestConfig, sessionId: fallbackSessionId };
    // The ended launch's runner credential is revoked with it; the next launch mints its own.
    delete config.agentCredentialKey;
    delete config.agentCredentialId;
    delete config.agentCredentialExpiresAt;
    const { wakeMessage, wakeMessageTransient, unreadSummary, openTasks, activeWorkbench, resumePrompt, resumeMessages, catchupBatchId } = agent.request;
    // #136 & #proj-runtime:#139: restarted in place keeps a stated hold for the
    // next launch EXCEPT when restarting for `credential_account` — releasing
    // the old credential's custody on session end ensures switching onto a new
    // credential never stays stuck under the old hold (if the new credential is
    // also invalid, the new launch's commit re-states custody on the new key).
    if (cause !== "credential_account") {
      this.inPlaceRestarts.add(agentId);
    }
    end();
    this.deps.recordEvent("daemon.agent.oar.restart_scheduled", {
      agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      cause,
      plan_kind: plan.kind,
      plan_session: plan.session.kind === "new" ? `new:${plan.session.reason}` : plan.session.kind,
      delay_ms: delayMs,
      carried_count: carried.length,
      crash_streak: plan.crashStreak,
      host: "oar",
    });
    const restart = this.startHosted({
      agentId,
      config,
      launchId: agent.launchId ?? undefined,
      wakeMessageTransient: false,
      recoveryGrant: null,
      claimedConnectionEpochId: null,
      ...(sameStartInputs ? { wakeMessage, wakeMessageTransient, unreadSummary, resumePrompt, resumeMessages, catchupBatchId } : {}),
      // Not a start input that was used up: a restart that resumes the session
      // without its first input still names the tasks it holds (never an empty
      // resume for an agent with open work); a new session ignores them.
      ...(openTasks ? { openTasks } : {}),
      ...(activeWorkbench ? { activeWorkbench } : {}),
    }, { carried, notBeforeMs: delayMs > 0 ? this.now() + delayMs : null, untilLimitReleased: plan.hold === "provider_limit", localRestart: true });
    void restart.then((outcome) => {
      if (outcome.kind === "fallback") this.restartFailed(agent, outcome, cause);
    });
  }

  /** #proj-raft-computer:#151: a backoff or drain hold of the launch, from `fromMs` to now, into `launchTiming.waitMs`. */
  private noteLaunchWait(agent: HostedAgent, fromMs: number): void {
    agent.launchTiming.waitMs = (agent.launchTiming.waitMs ?? 0) + (this.now() - fromMs);
  }

  /** A restart's backoff: resolves when it is over, or at once when the start is stopped. */
  private restartBackoff(agent: HostedAgent, delayMs: number): Promise<void> {
    const { signal } = agent.abort;
    return new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        if (agent.startWait) agent.startWait.end = null;
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, delayMs));
      timer.unref?.();
      signal.addEventListener("abort", done, { once: true });
      if (agent.startWait) agent.startWait.end = done;
    });
  }

  /** Abortable sleep that does not touch `agent.startWait` (used for Codex `in_use` resume backoff). */
  private sleepAbortable(signal: AbortSignal, delayMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, delayMs));
      timer.unref?.();
      signal.addEventListener("abort", done, { once: true });
    });
  }

  /**
   * Reconciler step 10b, capped (the legacy host's `handCrashStreakToServer`):
   * CRASH_STREAK_CAP crashes in a row that the cap counts. This host does not
   * start the agent again: its held deliveries go (unread on the server; a
   * tracked mention is not handed back, the server's held cycle settles it,
   * as on the legacy host), the exit and a failed start
   * (`runtime_repeated_failure`, step 12; `runtime_spawn_failed` to an older
   * server) are reported for the server's early-exit and
   * start-failure breakers, which own the next start, and an error with no
   * required action shows (Restart ends the streak). Traced as
   * `daemon.agent.spawn.local_restart_stopped` with the last exit's sanitized
   * facts (never the error's text).
   */
  private handCrashStreakToServer(agent: HostedAgent, session: Session, plan: ExitPlan, facts: ExitFacts, code: number | null): void {
    const { agentId } = agent;
    const summary = typeof code === "number" ? `exit code ${code}` : "unknown exit";
    const dropped = [...agent.carried, ...agent.pending].filter((delivery) => !this.isTransient(delivery)).length;
    const lastError = agent.lastFailure?.reason || null;
    const lastErrorAttrs = buildRuntimeErrorDiagnosticEnvelope(lastError || summary).spanAttrs;
    logger.warn(`[Agent ${agentId}] Local restarts stopped after ${plan.capStreak} crashes in a row (${summary}); ${dropped} held delivery(ies) left to the Server`);
    this.deps.recordEvent("daemon.agent.spawn.local_restart_stopped", {
      agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      host: "oar",
      source: "process_close",
      failure_reason: plan.kind,
      stop_cause: "attempts_exhausted",
      attempts: plan.capStreak,
      crash_streak: plan.crashStreak,
      dropped_count: dropped,
      exit_kind: plan.kind,
      exit_code: code,
      exit_uptime_ms_bucket: bucketMs(facts.uptimeMs),
      oar_failure: agent.lastFailure?.failure,
      runtime_error_reported: Boolean(lastError),
      runtime_error_class: lastErrorAttrs.runtime_error_class,
      runtime_error_fingerprint: lastErrorAttrs.runtime_error_fingerprint,
      runtime_error_http_status: lastErrorAttrs.runtime_error_http_status,
    }, "error");
    // The exit itself, as every crash reports it (the early-exit breaker, F1).
    this.sendStatus(agent, "inactive", { code, signal: null });
    this.sendProcessExited(agent, code);
    const label = runtimeDisplayName(agent.runtimeId);
    const detail = plan.kind === "zero_evidence_turn"
      ? formatZeroEvidenceStreakMessage(label, plan.capStreak)
      : formatCrashStreakExhaustedMessage(label, plan.capStreak, summary);
    // The failed start for the start-failure breaker (F2). Reconciler step
    // 12: counted by this host after the start was ready (whose readiness
    // ended the server's own count), so it pauses at this first report.
    this.reportStartFailure(agent, detail, reportedStickyFailureReason("runtime_repeated_failure", this.serverCountsStickyReasons), lastError || undefined);
    const { requiredAction: _requiredAction, ...runtimeError } = buildRuntimeErrorActivityDiagnostic(lastError || detail, { reasonProvenance: "daemon_fallback", nativeReasonPresent: false });
    this.publish(
      agent,
      "error",
      detail,
      "runtime_error",
      [{ kind: "text", text: `Error: ${detail}` }, ...(lastError ? [{ kind: "text" as const, text: `Last error: ${buildBoundedVisibleCrashDetail(lastError)}` }] : [])],
      runtimeError,
    );
    this.release(agent, "crash_streak_exhausted");
    this.trackUnwind(agentId, this.disposeSession(agent, session, "runtime_exited"));
  }

  /**
   * The legacy host's `reportStartFailure` frames: `inactive`, and the failed
   * start's activity with its typed reason, which the server's start-failure
   * breaker counts.
   */
  private reportStartFailure(agent: HostedAgent, detail: string, reason: SpawnFailureReason = "runtime_spawn_failed", errorText?: string): void {
    // The carrier's `message` is the runtime's own error text where this host
    // has one (the last error of a crash streak), else the shown detail.
    const report = startFailureActivity({ reason, detail: errorText ?? detail, userMessage: detail }, this.agentConfig(agent).model);
    this.sendStatus(agent, "inactive");
    this.deps.sendToServer({
      type: "agent:activity",
      agentId: agent.agentId,
      detail: report.detail,
      detailKind: "runtime_unavailable",
      ...(agent.launchId ? { launchId: agent.launchId } : {}),
      observedAtMs: this.now(),
      isHeartbeat: false,
      spawnFailure: report.spawnFailure,
    });
  }

  /** Reconciler step 10b: model output ends the crash streaks and the early-crash record (the provider answers; the session resumed). */
  private noteModelOutput(agent: HostedAgent, kind: string): void {
    agent.modelOutput = true;
    this.exitStreaks.deleteResumeFailureRecord(agent.agentId);
    // Reconciler step 12: the runtime can use its model after all.
    this.exitStreaks.sticky.forgetUnusableModel(agent.agentId);
    this.endExitStreaks(agent, `runtime_progress:${kind}`);
  }

  /** Ends the agent's crash streak and its cap streak (traced when there was one). */
  private endExitStreaks(agent: HostedAgent, resetSource: string): void {
    const attempts = this.exitStreaks.crashStreak(agent.agentId);
    if (!this.exitStreaks.deleteStreaks(agent.agentId)) return;
    this.deps.recordEvent("daemon.agent.runtime_error_process_restart.reset", {
      agentId: agent.agentId,
      runtime: agent.runtimeId,
      launchId: agent.launchId ?? undefined,
      attempts,
      reset_source: resetSource,
      host: "oar",
    });
  }

  /** The config the agent's runtime runs with: its credential and model. */
  private agentConfig(agent: HostedAgent): AgentConfig {
    return agent.runtimeConfig ?? agent.request.config;
  }

  /** The provider credential the agent's runtime runs on (`providerLimitCredentialKey`). */
  private credentialKey(agent: HostedAgent): ProviderLimitCredentialKey {
    return providerLimitCredentialKey(agent.agentId, this.agentConfig(agent));
  }

  /** #proj-runtime:#88: the quota pool the agent's model shares on its credential, if the runtime splits quotas by pool/provider. */
  private providerLimitPool(agent: HostedAgent): string | undefined {
    return providerLimitPoolForAgent(agent.agentId, this.agentConfig(agent));
  }

  /**
   * What holds the agent's deliveries now: its credential's provider limit
   * while the wait runs, or an invalid record on its credential (for
   * `user_model_access` only while it runs that model). Null: nothing.
   */
  private deliveryHold(agent: HostedAgent):
    | { kind: "provider_limit"; key: ProviderLimitCredentialKey; record: ProviderLimitBackoffRecord }
    | { kind: "credential_invalid"; key: ProviderLimitCredentialKey; record: CredentialInvalidRecord }
    | null {
    const invalid = this.activeCredentialInvalid(agent);
    if (invalid) return { kind: "credential_invalid", ...invalid };
    const limit = this.activeProviderLimit(agent);
    return limit ? { kind: "provider_limit", ...limit } : null;
  }

  /**
   * What every frame of the agent states about its hold (`deliveryHold`): the
   * record holding it now. #136: a stated hold outlives the ledger's wait
   * until a trial passes; meanwhile frames say what it last was (without an
   * end that has passed).
   */
  private deliveryHoldDiagnostic(agent: HostedAgent): DeliveryHoldActivityDiagnostic | undefined {
    const ledger = this.ledgerDeliveryHoldDiagnostic(agent);
    if (ledger || !this.custodyActive(agent)) return ledger;
    const stated = this.custodyOf(agent)!.diagnostic;
    if (stated.reason !== "provider_limit" || stated.untilMs === undefined || stated.untilMs > this.now()) return stated;
    // The wait (and the reset it waited for) is over: still held until a trial passes, with no end to show.
    const { untilMs: _passed, resetsAtMs: _reset, ...rest } = stated;
    return rest;
  }

  /** The ledger's hold of the agent as frames state it (a short rate-limit backoff is none). */
  private ledgerDeliveryHoldDiagnostic(agent: HostedAgent): DeliveryHoldActivityDiagnostic | undefined {
    const hold = this.deliveryHold(agent);
    if (!hold) return undefined;
    const stated: DeliveryHoldActivityDiagnostic = hold.kind === "provider_limit"
      ? providerLimitDeliveryHold(hold.record)
      : { reason: "credential_invalid", detail: hold.record.invalidReason, since: hold.record.recordedAtMs };
    // A short rate-limit backoff is not stated (nor re-stated at its start or end).
    return isStatedDeliveryHold(stated) ? stated : undefined;
  }

  /**
   * The agent's hold began, changed or ended without a frame of its own (a
   * limit or invalid record on its credential, a wait's end): its current
   * activity is re-stated, as a new fact (never a heartbeat, which the server
   * reads as a replay), so the server learns the hold now.
   */
  private restateDeliveryHold(agent: HostedAgent): void {
    if (agent.stopping || !agent.committed || !this.isCurrent(agent)) return;
    if (sameDeliveryHold(this.sink.lastDeliveryHold(agent.agentId), this.deliveryHoldDiagnostic(agent))) return;
    this.sink.publishFact({ agentId: agent.agentId, ...agent.last, entries: [], launchId: agent.launchId ?? undefined }, this.producer(agent));
  }

  // ---- #136 delivery custody (oarDeliveryCustody.ts; docs/contracts/agent-delivery-hold.md) ----

  /** A delivery from a server that reads delivery holds: acked on take, handed back while held. */
  private ackOnTakeContext(context: AgentDeliveryContext): boolean {
    return context.ackOnTake === true && this.serverReadsDeliveryHolds;
  }

  private ackOnTakeDelivery(delivery: Delivery): boolean {
    return !delivery.custody && delivery.contexts.some((context) => context.ackOnTake === true);
  }

  /** The hold the agent stated, kept by agent id: an in-place restart (a crash, a spec restart) keeps it and its breaker. */
  private custodyOf(agent: HostedAgent): CustodyHold | null {
    return this.custodyHolds.get(agent.agentId) ?? null;
  }

  /** The agent's deliveries are held by a hold it stated to this server. */
  private custodyActive(agent: HostedAgent): boolean {
    return this.serverReadsDeliveryHolds && this.custodyHolds.has(agent.agentId);
  }

  /** The agents with a stated hold on `key`, live or between launches. */
  private custodyIdsOn(key: ProviderLimitCredentialKey): string[] {
    return [...this.custodyHolds].filter(([, hold]) => hold.key === key).map(([agentId]) => agentId);
  }

  /**
   * When the ledger lets a trial of the agent's sign-in come: no earlier than
   * its wait's end; at a reported reset. A used-up quota (#proj-runtime:#107)
   * is tried during its wait too (`quota`).
   */
  /**
   * #107 review: the bound of a sign-in's one breaker when its agents are held
   * for different kinds: any hold that is no used-up quota's keeps the
   * shorter waits (a quota-only sign-in gets the quota waits).
   */
  private keyTrialBound(key: ProviderLimitCredentialKey, agent: HostedAgent, own: DeliveryTrialBound): DeliveryTrialBound {
    if (!own.quota) return own;
    for (const agentId of this.custodyIdsOn(key)) {
      const each = this.agents.get(agentId);
      if (!each || each === agent) continue;
      const bound = this.trialBound(each);
      if (!bound.quota) return bound;
    }
    return own;
  }

  private trialBound(agent: HostedAgent): DeliveryTrialBound {
    const limit = this.activeProviderLimit(agent);
    if (!limit) return {};
    const quota = limit.record.providerLimitKind === "quota_exhausted";
    return { untilMs: limit.record.untilMs, reportedReset: quota && Boolean(limit.record.resetsAt), ...(quota ? { quota: true } : {}) };
  }

  /**
   * The ledger holds the agent (a stated hold): it begins its stated hold
   * (the frame, then every delivery it still holds handed back), or states
   * what changed. Nothing when the ledger no longer holds it: a stated hold
   * ends only by `releaseCustody`.
   */
  private syncCustodyHold(agent: HostedAgent): void {
    if (!this.serverReadsDeliveryHolds || agent.stopping || !this.isCurrent(agent)) return;
    const diagnostic = this.ledgerDeliveryHoldDiagnostic(agent);
    const hold = diagnostic ? this.deliveryHold(agent) : null;
    if (!diagnostic || !hold) return;
    const current = this.custodyOf(agent);
    if (current && current.key === hold.key) {
      current.diagnostic = diagnostic;
      const bound = this.trialBound(agent);
      const breaker = this.trialBreakers.get(hold.key);
      // #107 review: the hold changed kind (a quota's now, or no longer): its waits follow.
      const reboundMoved = breaker?.rebound(this.keyTrialBound(hold.key, agent, bound)) === true;
      // A reset reported later (a usage read found it): tried then.
      const resetMoved = Boolean(breaker && bound.reportedReset && bound.untilMs !== undefined && breaker.reportedReset(bound.untilMs));
      if (reboundMoved || resetMoved) this.restateCustodyOn(hold.key);
      else this.stateCustodyHold(agent.agentId);
      return;
    }
    if (current) this.releaseCustody(agent.agentId, "credential_changed", "superseded");
    let breaker = this.trialBreakers.get(hold.key);
    if (!breaker) {
      const key = hold.key;
      breaker = new DeliveryTrialBreaker(this.custodyTimings, () => this.now(), () => this.restateCustodyOn(key), this.trialBound(agent), () => this.custodyTrialDue(key));
      this.trialBreakers.set(key, breaker);
    } else if (breaker.rebound(this.keyTrialBound(hold.key, agent, this.trialBound(agent)))) {
      // #107 review: another agent's breaker on the sign-in, for a hold of another kind now.
      this.restateCustodyOn(hold.key);
    }
    this.unsentReleases.delete(agent.agentId);
    this.custodyHolds.set(agent.agentId, { key: hold.key, diagnostic, sinceMs: this.now(), stated: null, launchId: agent.launchId });
    // The frame first: the server reads the held rejections that follow as this hold's.
    this.stateCustodyHold(agent.agentId);
    const handedBack = this.handBackHeldDeliveries(agent);
    this.deps.recordEvent("daemon.agent.delivery_hold.began", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      delivery_hold_reason: diagnostic.reason,
      ...(diagnostic.detail ? { delivery_hold_detail: diagnostic.detail } : {}),
      credential_key_kind: providerLimitCredentialKeyKind(hold.key),
      handed_back_count: handedBack,
      next_trial_in_ms_bucket: bucketMs(breaker.nextTrialAtMs - this.now()),
      host: "oar",
    });
    this.restateDeliveryHold(agent);
  }

  /**
   * #proj-runtime:#107: the agent's sign-in is on probation (its invalid
   * record expired, `expiryProbation`) and a delivery arrives: the hold is
   * stated again with a trial due now, so this delivery is the trial
   * (`heldArrival`). Passed (model output): released `trial_passed`. Failed:
   * handed back held, not lost; the refusal records the hold again and the
   * trials go on. Probation is used up either way.
   */
  private beginExpiryProbation(agent: HostedAgent): void {
    const key = this.credentialKey(agent);
    const record = this.expiryProbation.get(key);
    if (!record || !this.serverReadsDeliveryHolds || agent.stopping || !this.isCurrent(agent)) return;
    if (!credentialInvalidAppliesToModel(record, this.agentConfig(agent).model)) return;
    this.expiryProbation.delete(key);
    let breaker = this.trialBreakers.get(key);
    if (!breaker) {
      breaker = new DeliveryTrialBreaker(this.custodyTimings, () => this.now(), () => this.restateCustodyOn(key), {}, () => this.custodyTrialDue(key));
      this.trialBreakers.set(key, breaker);
    }
    breaker.trialNow();
    const diagnostic: DeliveryHoldActivityDiagnostic = { reason: "credential_invalid", detail: record.invalidReason, since: record.recordedAtMs };
    this.unsentReleases.delete(agent.agentId);
    this.custodyHolds.set(agent.agentId, { key, diagnostic, sinceMs: this.now(), stated: null, launchId: agent.launchId, probation: record });
    this.stateCustodyHold(agent.agentId);
    this.deps.recordEvent("daemon.agent.delivery_hold.began", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      delivery_hold_reason: diagnostic.reason,
      delivery_hold_detail: record.invalidReason,
      credential_key_kind: providerLimitCredentialKeyKind(key),
      handed_back_count: 0,
      expiry_probation: true,
      host: "oar",
    });
  }

  /** `agent:delivery:hold` `held` for the agent, when it says something new (or `force`: after a ready). */
  private stateCustodyHold(agentId: string, { force = false }: { force?: boolean } = {}): void {
    const hold = this.custodyHolds.get(agentId);
    const breaker = hold ? this.trialBreakers.get(hold.key) : undefined;
    if (!hold || !breaker || !this.serverReadsDeliveryHolds) return;
    const live = this.agents.get(agentId);
    if (live?.launchId) hold.launchId = live.launchId;
    const reason = hold.diagnostic.reason;
    const now = this.now();
    const untilMs = hold.diagnostic.reason === "provider_limit" && hold.diagnostic.untilMs !== undefined && hold.diagnostic.untilMs > now ? hold.diagnostic.untilMs : undefined;
    const stated = { reason, ...(untilMs !== undefined ? { untilMs } : {}), nextTrialAtMs: breaker.nextTrialAtMs };
    if (!force && hold.stated && hold.stated.reason === stated.reason && hold.stated.untilMs === stated.untilMs && hold.stated.nextTrialAtMs === stated.nextTrialAtMs) return;
    hold.stated = stated;
    this.deps.sendToServer({
      type: "agent:delivery:hold",
      agentId,
      ...(hold.launchId ? { launchId: hold.launchId } : {}),
      state: "held",
      ...stated,
    });
  }

  /** Every held agent on `key` states the breaker's time again (only those whose frame changes, but a trial's start closes every gate). */
  private restateCustodyOn(key: ProviderLimitCredentialKey): void {
    for (const agentId of this.custodyIdsOn(key)) this.stateCustodyHold(agentId);
  }

  /** The ack-on-take deliveries the agent still holds go back to the server, held (the trial excepted). The number. */
  private handBackHeldDeliveries(agent: HostedAgent): number {
    const back = agent.pending.filter((delivery) => this.ackOnTakeDelivery(delivery) && !delivery.trial);
    if (back.length === 0) return 0;
    agent.pending = agent.pending.filter((delivery) => !back.includes(delivery));
    for (const delivery of back) this.handBackHeld(delivery);
    return back.length;
  }

  private handBackHeld(delivery: Delivery): void {
    delivery.trial = undefined;
    for (const context of delivery.contexts) context.onRejectedHeld?.();
    delivery.settle(false);
  }

  /**
   * A server delivery for a held agent: the sign-in's trial when one is due
   * (none runs and the stated time came) and the agent has a session to take
   * it; else handed back. Either way the gate the server opened at the stated
   * time is closed again before anything more is sent back: a trial's start
   * states every agent on the sign-in with the next wait, and a hand-back with
   * the gate open (the stated time passed) states a later one first.
   */
  private heldArrival(agent: HostedAgent, message: AgentMessage, context: AgentDeliveryContext): boolean | Promise<boolean> {
    const hold = this.custodyOf(agent)!;
    const breaker = this.trialBreakers.get(hold.key)!;
    const now = this.now();
    const attrs = {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      delivery_hold_reason: hold.diagnostic.reason,
      credential_key_kind: providerLimitCredentialKeyKind(hold.key),
      host: "oar",
    };
    // One trial per sign-in at a time: none while the sign-in trial's usage read runs either,
    // and never on a session awaiting a credential-account restart.
    if (breaker.due(now) && !this.credentialTrials.running(hold.key) && agent.committed && agent.session && !agent.credentialAccountChanged) {
      if (context.mentionDelivery) context.onMentionTransition?.("daemon_received", "accepted");
      this.supersedeTrial(breaker.begin(agent.agentId));
      const delivery = this.newDelivery(message, [context], { custody: false, trial: agent.agentId });
      this.restateCustodyOn(hold.key);
      this.deps.recordEvent("daemon.agent.delivery_hold.trial", { ...attrs, outcome: "started", failures: breaker.failures });
      agent.pending.push(delivery);
      void this.flushPending(agent, agent.session);
      return delivery.settled;
    }
    if (breaker.postpone(now)) this.restateCustodyOn(hold.key);
    context.onRejectedHeld?.();
    if (hold.diagnostic.reason === "credential_invalid" && context.transient !== true) {
      const activeInvalid = this.activeCredentialInvalid(agent);
      if (activeInvalid) this.emitFailedTurnForCredentialInvalidHold(agent, activeInvalid.record, [message]);
    }
    this.deps.recordEvent("daemon.agent.delivery_hold.handed_back", { ...attrs, trial_running: breaker.trial !== null, transient: context.transient === true });
    // A delivery arrival, as when the host kept it: a used-up quota is read again (its cooldown applies).
    if (hold.diagnostic.reason === "provider_limit") this.scheduleQuotaHoldRecheck(agent, { immediateOnDelivery: true });
    return false;
  }

  /** The trial time came: an agent on the sign-in whose start's first input is held tries it now (`firstInputAsTrial`). */
  private custodyTrialDue(key: ProviderLimitCredentialKey): void {
    for (const agentId of this.custodyIdsOn(key)) {
      const agent = this.agents.get(agentId);
      if (!agent?.session || !agent.committed || !this.isCurrent(agent) || !agent.pending.some((delivery) => delivery.firstInput)) continue;
      void this.flushPending(agent, agent.session);
      return;
    }
  }

  /** The index in `pending` of a held first input taken as the due trial, or -1. */
  private firstInputAsTrial(agent: HostedAgent): number {
    const hold = this.custodyOf(agent);
    const breaker = hold ? this.trialBreakers.get(hold.key) : undefined;
    const at = agent.pending.findIndex((delivery) => delivery.firstInput === true);
    if (at < 0 || !hold || !breaker?.due() || this.credentialTrials.running(hold.key) || !agent.committed) return -1;
    this.supersedeTrial(breaker.begin(agent.agentId));
    agent.pending[at]!.trial = agent.agentId;
    this.restateCustodyOn(hold.key);
    this.deps.recordEvent("daemon.agent.delivery_hold.trial", { agentId: agent.agentId, launchId: agent.launchId ?? undefined, runtime: agent.runtimeId, outcome: "started", first_input: true, failures: breaker.failures, host: "oar" });
    return at;
  }

  /**
   * A trial overdue (no verdict by its deadline, e.g. waiting behind a long
   * turn) that a newer one took over: no longer a trial. Not taken yet, it
   * is an ordinary delivery (taken and acked once the hold ends; a start's
   * first input, held again). Taken, it still waits for its verdict: a pass
   * releases the sign-in, a failure only acks it (no failure counted, nothing
   * held again).
   */
  private supersedeTrial(agentId: string | null): void {
    const agent = agentId ? this.agents.get(agentId) : undefined;
    if (!agent) return;
    for (const delivery of [...agent.pending, ...agent.carried]) if (delivery.trial === agent.agentId) delivery.trial = undefined;
    if (agent.trialAwaiting) agent.trialAwaiting.superseded = true;
    this.deps.recordEvent("daemon.agent.delivery_hold.trial", { agentId: agent.agentId, launchId: agent.launchId ?? undefined, runtime: agent.runtimeId, outcome: "superseded", taken: agent.trialAwaiting !== null, host: "oar" });
  }

  /**
   * A superseded trial the runtime took is acked now (`completeAccept`)
   * before anything replaces or clears `trialAwaiting`: the agent's own
   * newer trial taken, or a failure. True when there was one.
   */
  private settleSupersededTrial(agent: HostedAgent, cause: string): boolean {
    const awaiting = agent.trialAwaiting;
    if (!awaiting?.superseded) return false;
    agent.trialAwaiting = null;
    this.completeAccept(agent, awaiting.delivery, awaiting.taken);
    this.deps.recordEvent("daemon.agent.delivery_hold.trial", { agentId: agent.agentId, launchId: agent.launchId ?? undefined, runtime: agent.runtimeId, outcome: "superseded_settled", cause, host: "oar" });
    return true;
  }

  /** The runtime took the trial delivery: its ack waits for the verdict; reported pending meanwhile. False: no trial runs for it any more. */
  private trialTaken(agent: HostedAgent, delivery: Delivery, taken: InputTaken | null): boolean {
    const hold = this.custodyOf(agent);
    const breaker = hold ? this.trialBreakers.get(hold.key) : undefined;
    if (!hold || breaker?.trial?.agentId !== agent.agentId || !this.serverReadsDeliveryHolds) {
      delivery.trial = undefined;
      return false;
    }
    // The agent's own overdue trial, taken before: acked, never overwritten (it would sit in no list).
    this.settleSupersededTrial(agent, "newer_trial_taken");
    agent.trialAwaiting = { delivery, takenAtMs: this.now(), landed: taken?.landed ?? "prompted", turnStartsAtTake: taken?.turnStartsBefore ?? agent.turnStarts, taken };
    this.reportPending([delivery]);
    this.deps.recordEvent("daemon.agent.delivery_hold.trial", { agentId: agent.agentId, launchId: agent.launchId ?? undefined, runtime: agent.runtimeId, outcome: "taken", landed: agent.trialAwaiting.landed, host: "oar" });
    // The turn it opened already ended before the write settled, and its output (had there been any) passed the trial already.
    if (taken?.landed === "prompted" && agent.turnEnds > taken.turnEndsBefore) this.custodyTrialFailed(agent, "turn_ended_without_output");
    return true;
  }

  /**
   * Model output while held: from a turn that started after the hold began
   * (or after the trial was steered into the running one), the sign-in
   * serves again. The trial passed: every agent on it is released.
   */
  private noteCustodyModelOutput(agent: HostedAgent): void {
    const hold = this.custodyOf(agent);
    if (!hold || !this.serverReadsDeliveryHolds) return;
    const started = agent.turnStartedAtMs;
    const steeredTrial = agent.trialAwaiting?.landed === "steered";
    if (!steeredTrial && (started === null || started < hold.sinceMs)) return;
    this.custodyTrialPassed(hold.key, agent);
  }

  private custodyTrialPassed(key: ProviderLimitCredentialKey, agent: HostedAgent): void {
    const breaker = this.trialBreakers.get(key);
    this.deps.recordEvent("daemon.agent.delivery_hold.trial", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      outcome: "passed",
      with_trial_delivery: agent.trialAwaiting !== null,
      failures: breaker?.failures ?? 0,
      credential_key_kind: providerLimitCredentialKeyKind(key),
      host: "oar",
    });
    for (const agentId of this.custodyIdsOn(key)) {
      const each = this.agents.get(agentId);
      // Still held by the ledger (another pool's limit): kept, and tried again at once.
      if (each && each !== agent && this.ledgerDeliveryHoldDiagnostic(each)) continue;
      this.releaseCustody(agentId, "trial_passed", "trial_passed");
    }
    const left = this.trialBreakers.get(key);
    if (left?.trialNow()) this.restateCustodyOn(key);
  }

  /** The trial failed: every agent on the sign-in waits longer (stated first), then the trial delivery goes back held. */
  private custodyTrialFailed(agent: HostedAgent, cause: string, delivery?: Delivery): void {
    const hold = this.custodyOf(agent);
    // A newer trial took over: this one's failure counts nothing; the runtime took it, so it is acked.
    // Also when the failure is the newer trial's own (`delivery`, refused before its take): never dropped.
    if (this.settleSupersededTrial(agent, cause) && !delivery) return;
    const awaiting = agent.trialAwaiting;
    const trialDelivery = delivery ?? awaiting?.delivery;
    agent.trialAwaiting = null;
    if (hold) {
      const breaker = this.trialBreakers.get(hold.key);
      if (breaker?.trial?.agentId === agent.agentId) {
        breaker.fail(this.trialBound(agent));
        this.restateCustodyOn(hold.key);
      }
      this.deps.recordEvent("daemon.agent.delivery_hold.trial", {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: agent.runtimeId,
        outcome: "failed",
        cause,
        failures: breaker?.failures ?? 0,
        ...(breaker ? { next_trial_in_ms_bucket: bucketMs(breaker.nextTrialAtMs - this.now()) } : {}),
        host: "oar",
      });
    }
    if (trialDelivery) {
      agent.pending = agent.pending.filter((each) => each !== trialDelivery);
      agent.carried = agent.carried.filter((each) => each !== trialDelivery);
      if (!trialDelivery.firstInput) this.handBackHeld(trialDelivery);
      else {
        // A start's own first input has no server delivery to hand back. Taken
        // by the failed turn, it is held again, nothing of it settled (its
        // wake and catch-up not remembered, the deliveries it carries not
        // acked): the next trial or the release writes it again
        // (at-least-once). Refused before the runtime took it: refused as before.
        trialDelivery.trial = undefined;
        if (delivery) trialDelivery.settle(false);
        else agent.pending.unshift(trialDelivery);
      }
    }
    // #107: a probation trial failed with no refusal recorded (no output, a refused write): the
    // expired record's reason is recorded again, so the hold has the ledger's end (its expiry) again.
    if (hold?.probation && !this.activeCredentialInvalid(agent) && this.custodyOf(agent) === hold) {
      const { invalidReason, model, code } = hold.probation;
      this.providerLimits.recordInvalid(hold.key, { invalidReason, ...(model !== undefined ? { model } : {}), recordedAtMs: this.now(), ...(code ? { code } : {}) }, { host: "oar" }, this.agentConfig(agent));
    }
  }

  /** `refuse` of a trial delivery: a failed trial while the hold lasts; after it, an ordinary refusal. */
  private trialDeliveryRefused(delivery: Delivery, code: RejectionCode): void {
    const agent = delivery.trial ? this.agents.get(delivery.trial) : undefined;
    delivery.trial = undefined;
    if (agent && this.custodyOf(agent) && this.serverReadsDeliveryHolds) {
      this.custodyTrialFailed(agent, `refused_${code}`, delivery);
      return;
    }
    this.refuse(delivery, code);
  }

  /** A turn ended with the trial delivery taken and no verdict yet: no model output came of it, the trial failed. */
  private judgeTrialAtTurnEnd(agent: HostedAgent): void {
    const awaiting = agent.trialAwaiting;
    if (!awaiting) return;
    // A queued input runs in a later turn than the one running when it was written.
    if (awaiting.landed === "queued" && agent.turnStarts <= awaiting.turnStartsAtTake) return;
    this.custodyTrialFailed(agent, "turn_ended_without_output");
  }

  /** A sign-in changed on disk, an agent started on it: its held agents are tried at once. */
  private custodyTrialNow(key: ProviderLimitCredentialKey, trigger: "credentials_changed" | "agent_start"): void {
    const breaker = this.trialBreakers.get(key);
    if (!breaker || !this.serverReadsDeliveryHolds || !breaker.trialNow()) return;
    this.deps.recordEvent("daemon.agent.delivery_hold.trial_now", { trigger, credential_key_kind: providerLimitCredentialKeyKind(key), held_agents: this.custodyIdsOn(key).length, host: "oar" });
    this.restateCustodyOn(key);
  }

  /**
   * The stated hold ends (`released`): a passed trial, a release in the
   * ledger, the agent leaving this host. A trial delivery the runtime took
   * is acked now. Its sign-in's breaker goes with its last held agent. The
   * release is stated again after the next ready (`unsentReleases`): one sent
   * while disconnected, or into a socket that was already dead, is not lost.
   */
  private releaseCustody(agentId: string, cause: string, releaseCause: AgentDeliveryHoldReleaseCause, { send = true }: { send?: boolean } = {}): void {
    const hold = this.custodyHolds.get(agentId);
    if (!hold) return;
    this.custodyHolds.delete(agentId);
    const agent = this.agents.get(agentId);
    if (agent) {
      const awaiting = agent.trialAwaiting;
      agent.trialAwaiting = null;
      if (awaiting) this.completeAccept(agent, awaiting.delivery, awaiting.taken);
      for (const delivery of agent.pending) delivery.trial = undefined;
      if (agent.launchId) hold.launchId = agent.launchId;
    }
    if (send) {
      const released = { reason: hold.diagnostic.reason, releaseCause, launchId: hold.launchId, sentOn: this.serverReadsDeliveryHolds ? this.deliveryHoldConnection : null };
      this.unsentReleases.set(agentId, released);
      if (this.serverReadsDeliveryHolds) this.sendDeliveryHoldReleased(agentId, released);
    }
    this.deps.recordEvent("daemon.agent.delivery_hold.released", {
      agentId,
      launchId: hold.launchId ?? undefined,
      ...(agent ? { runtime: agent.runtimeId } : {}),
      delivery_hold_reason: hold.diagnostic.reason,
      release_cause: cause,
      delivery_hold_release_cause: releaseCause,
      stated: send,
      connected: this.serverReadsDeliveryHolds,
      held_ms_bucket: bucketMs(this.now() - hold.sinceMs),
      host: "oar",
    });
    const breaker = this.trialBreakers.get(hold.key);
    if (breaker && this.custodyIdsOn(hold.key).length === 0) {
      breaker.dispose();
      this.trialBreakers.delete(hold.key);
    } else if (breaker?.trial?.agentId === agentId && breaker.abandonTrial()) {
      // Its agent left before a verdict: the others are tried at once.
      this.restateCustodyOn(hold.key);
    }
    if (!agent) return;
    this.restateDeliveryHold(agent);
    if (!agent.stopping && this.isCurrent(agent) && agent.committed && agent.session) void this.flushPending(agent, agent.session);
  }

  private sendDeliveryHoldReleased(agentId: string, released: { reason: DeliveryHoldReason; releaseCause: AgentDeliveryHoldReleaseCause; launchId: string | null; sentOn?: number | null }): void {
    this.deps.sendToServer({
      type: "agent:delivery:hold",
      agentId,
      ...(released.launchId ? { launchId: released.launchId } : {}),
      state: "released",
      reason: released.reason,
      releaseCause: released.releaseCause,
    });
  }

  /**
   * The agent's launch ends (`release`). A trial it took, or was about to
   * take, failed with it (its delivery goes back held). Only an in-place
   * restart the host itself runs now (`inPlaceRestarts`: a crash restart, a
   * spec or stall restart, a resume on a new session) keeps the hold and its
   * breaker: the next launch states the same hold and does not try it at
   * once. Any other end releases it: a stop or a move, the legacy fallback,
   * an exit with no restart (an idle or warm recycle, a terminal error, the
   * crash cap, the next wake left to the server): no hold outlives the
   * process; a later start that is still limited holds again. A shutdown
   * states nothing (the next daemon instance's ready clears the holds).
   */
  private leaveCustody(agent: HostedAgent, reason: string): void {
    if (agent.pendingRenewTimer) clearTimeout(agent.pendingRenewTimer);
    agent.pendingRenewTimer = null;
    if (!this.custodyOf(agent)) return;
    this.endCustodyTrial(agent, reason);
    if (this.inPlaceRestarts.has(agent.agentId) && !AGENT_STOP_RELEASE_REASONS.has(reason)) return;
    this.releaseCustody(agent.agentId, `agent_${reason}`, AGENT_STOP_RELEASE_REASONS.has(reason) ? "stopped" : "left", { send: !this.shuttingDown });
  }

  /**
   * The launch ends with its sign-in's trial taken or about to be: the trial
   * failed (its delivery back held). The agent's own superseded trial, taken,
   * is acked first, so a newer trial of its own still waiting in `pending` is
   * failed too (else it would be carried into the next launch as a trial,
   * the breaker still naming this agent until the trial's deadline).
   */
  private endCustodyTrial(agent: HostedAgent, reason: string): void {
    if (!this.custodyOf(agent)) return;
    this.settleSupersededTrial(agent, `ended_${reason}`);
    const pendingTrial = [...agent.pending, ...agent.carried].find((delivery) => delivery.trial === agent.agentId);
    if (agent.trialAwaiting || pendingTrial) this.custodyTrialFailed(agent, `ended_${reason}`, agent.trialAwaiting ? undefined : pendingTrial);
  }

  /**
   * Ack-on-take deliveries that wait (for a turn end, the commit, a trial's
   * verdict) are reported pending once, then every
   * AGENT_DELIVERY_PENDING_RENEW_MS while they wait (a tracked mention's
   * first report is its `daemon_pending`), and again after every ready: the
   * server re-sends one only when the renewals stop for
   * AGENT_DELIVERY_PENDING_LAPSE_MS.
   */
  private reportPending(deliveries: readonly Delivery[]): void {
    const waiting = deliveries.filter((delivery) => this.ackOnTakeDelivery(delivery));
    if (waiting.length === 0) return;
    for (const delivery of waiting) {
      if (delivery.pendingSentAtMs !== undefined) continue;
      delivery.pendingSentAtMs = this.now();
      for (const context of delivery.contexts) if (!context.mentionDelivery || delivery.trial) context.onPending?.();
    }
    // Armed for every waiting one, a delivery carried into a new launch (reported by the last) included.
    const agent = [...this.agents.values()].find((each) => this.waitingAckOnTake(each).some((delivery) => waiting.includes(delivery)));
    if (agent) this.armPendingRenewal(agent);
  }

  /** The agent's ack-on-take deliveries that wait for the runtime (held, carried, or a trial's verdict). */
  private waitingAckOnTake(agent: HostedAgent): Delivery[] {
    return [...agent.carried, ...agent.pending, ...(agent.trialAwaiting ? [agent.trialAwaiting.delivery] : [])]
      .filter((delivery) => this.ackOnTakeDelivery(delivery));
  }

  /** Every waiting delivery of the agent reported pending again now; the number. */
  private renewPending(agent: HostedAgent): number {
    const waiting = this.waitingAckOnTake(agent);
    for (const delivery of waiting) {
      delivery.pendingSentAtMs ??= this.now();
      for (const context of delivery.contexts) context.onPending?.();
    }
    return waiting.length;
  }

  private armPendingRenewal(agent: HostedAgent): void {
    if (agent.pendingRenewTimer) return;
    const timer = setTimeout(() => {
      if (agent.pendingRenewTimer !== timer) return;
      agent.pendingRenewTimer = null;
      if (agent.stopping || !this.isCurrent(agent) || this.waitingAckOnTake(agent).length === 0) return;
      // Disconnected: nothing sent, but the timer keeps going (and the next ready renews at once).
      if (this.serverReadsDeliveryHolds) {
        const count = this.renewPending(agent);
        this.deps.recordEvent("daemon.agent.delivery.pending_renewed", { agentId: agent.agentId, launchId: agent.launchId ?? undefined, count, host: "oar" });
      }
      this.armPendingRenewal(agent);
    }, this.custodyTimings.pendingRenewMs);
    timer.unref?.();
    agent.pendingRenewTimer = timer;
  }

  /** The invalid record on the agent's credential that applies to its model, or null. */
  private activeCredentialInvalid(agent: HostedAgent): { key: ProviderLimitCredentialKey; record: CredentialInvalidRecord } | null {
    if (!this.providerLimits.hasAnyInvalid()) return null;
    const key = this.credentialKey(agent);
    const record = this.providerLimits.invalidFor(key, this.agentConfig(agent).model);
    return record ? { key, record } : null;
  }

  /** Trace attrs of a delivery hold. */
  private holdTraceAttrs(hold: NonNullable<ReturnType<OarAgentHost["deliveryHold"]>>): Record<string, unknown> {
    return hold.kind === "provider_limit"
      ? {
        outcome: "held_for_provider_limit",
        credential_key_kind: providerLimitCredentialKeyKind(hold.key),
        provider_limit_kind: hold.record.providerLimitKind,
        remaining_ms_bucket: bucketMs(hold.record.untilMs - this.now()),
      }
      : {
        outcome: "held_for_credential_invalid",
        credential_key_kind: providerLimitCredentialKeyKind(hold.key),
        credential_invalid_reason: hold.record.invalidReason,
        host: "oar",
      };
  }

  /** Reconciler step 15: the account a runtime on `config` signs in as (never throws). */
  private credentialAccountOf(config: AgentConfig): CredentialAccount | null {
    try {
      return this.readCredentialAccount(config);
    } catch {
      return { kind: "unknown" };
    }
  }

  /** A failed turn said the agent's credential is invalid: recorded, and announced to both hosts. */
  private recordCredentialInvalid(
    agent: HostedAgent,
    reason: CredentialInvalidReason,
    failure: FailureClass,
    worker?: { config: AgentConfig; crossRuntime: boolean },
    diagnosticAttrs?: Record<string, unknown>,
  ): void {
    // `worker`: a Worker's turn failed (its own launch config; the key's owner is still the agent, except a Worker
    // the Worker host built on another runtime: that runtime's sign-in). The agent's own: its credential key, always.
    const config = worker?.config ?? this.agentConfig(agent);
    const key = worker ? workerProviderLimitCredentialKey(agent.agentId, worker.config, worker.crossRuntime) : this.credentialKey(agent);
    this.providerLimits.recordInvalid(key, {
      invalidReason: reason,
      ...(reason === "user_model_access" ? { model: config.model } : {}),
      recordedAtMs: this.now(),
    }, { host: "oar", agentId: agent.agentId }, config);
    this.deps.recordEvent("daemon.agent.credential_invalid.recorded", {
      agentId: agent.agentId,
      runtime: config.runtime,
      model: config.model,
      launchId: agent.launchId ?? undefined,
      source: "failed_turn",
      failure,
      inbox_count: agent.pending.length,
      credential_invalid_reason: reason,
      credential_key_kind: providerLimitCredentialKeyKind(key),
      host: "oar",
      ...(diagnosticAttrs ?? {}),
    }, "error");
    logger.warn(worker?.crossRuntime
      ? `[Agent ${agent.agentId}] a Worker's ${config.runtime} credential invalid (${reason}) on this Computer's sign-in; the agent is not held`
      : `[Agent ${agent.agentId}] ${config.runtime} credential invalid (${reason}); session kept, deliveries held until the credential changes`);
  }

  /**
   * The provider limit applying to `agent` (its credential's limit in its pool,
   * or an agent-scoped fallback backoff on `agent:<id>`), preferring an active
   * wait and then the later deadline.
   */
  private providerLimitForAgent(
    agent: HostedAgent,
    now: number,
  ): { key: ProviderLimitCredentialKey; record: ProviderLimitBackoffRecord } | null {
    if (!this.providerLimits.hasAny()) return null;
    const key = this.credentialKey(agent);
    const sharedRecord = this.providerLimits.get(key, now, this.providerLimitPool(agent));
    const ownKey = ownProviderLimitCredentialKey(agent.agentId);
    const ownRecord = ownKey !== key ? this.providerLimits.get(ownKey, now) : undefined;
    if (!sharedRecord) return ownRecord ? { key: ownKey, record: ownRecord } : null;
    if (!ownRecord) return { key, record: sharedRecord };
    const sharedActive = sharedRecord.untilMs > now;
    const ownActive = ownRecord.untilMs > now;
    if (sharedActive !== ownActive) return ownActive ? { key: ownKey, record: ownRecord } : { key, record: sharedRecord };
    return ownRecord.untilMs > sharedRecord.untilMs ? { key: ownKey, record: ownRecord } : { key, record: sharedRecord };
  }

  /** The provider limit on the agent's credential (and quota pool, when scoped) while its wait runs, or null. */
  private activeProviderLimit(agent: HostedAgent): { key: ProviderLimitCredentialKey; record: ProviderLimitBackoffRecord } | null {
    const now = this.now();
    const entry = this.providerLimitForAgent(agent, now);
    return entry && entry.record.untilMs > now ? entry : null;
  }

  /**
   * #proj-runtime:#75: a used-up quota with no reported reset (OAR reports
   * Codex's used-up plan as `quota` without `resetsAt`, or only as the text).
   * The account's live windows say when it comes back: the account-level
   * windows at 100%, each with a usable reset, hold the credential until the
   * latest of them (fullWindowsResetAt). Recorded over the backoff the
   * failure started, as the same attempt (the ledger keeps the longer end),
   * and only while the credential is still limited: a release (model output,
   * a sign-in, a stop) or a replaced or stopping agent in the meantime drops
   * the reading. One read per credential at a
   * time. A failed or windowless read leaves the backoff.
   */
  private accountUsageReadKey(key: ProviderLimitCredentialKey, pool: string | undefined): string {
    return `${key}\u0000${pool ?? ""}`;
  }

  private eligibleAccountUsageProvider(agent: HostedAgent, pool: string | undefined, options: { forRecheck?: boolean } = {}): RuntimeAccountUsageProvider | null {
    const usageProvider = agent.runtimeId === "kimi-sdk" ? "kimi" : agent.runtimeId;
    if (usageProvider !== "claude" && usageProvider !== "codex" && usageProvider !== "kimi" && usageProvider !== "grok" && usageProvider !== "antigravity") {
      return null;
    }
    // Antigravity uses model-group buckets rather than whole-account windows;
    // skip quota-reset lookups and periodic/delivery quota-hold re-checks so we
    // don't spawn `agy -p /usage` only to discard model-scoped readings
    // (credentialTrialProbe still runs to detect login recovery).
    if (options.forRecheck && usageProvider === "antigravity") return null;
    return isAccountUsageQuotaLookupEligible(usageProvider, this.agentConfig(agent), pool) ? usageProvider : null;
  }

  /** Clamped last-check timestamp for `readKey` (immune to backward wall-clock jumps). */
  private clampedLastAccountUsageCheckMs(readKey: string, recordedAtMs: number, now: number): number {
    const storedCheck = this.lastAccountUsageCheckMs.get(readKey) ?? 0;
    const clampedCheck = storedCheck > now ? 0 : storedCheck;
    const clampedRecorded = recordedAtMs > now ? now : recordedAtMs;
    return Math.max(clampedCheck, clampedRecorded);
  }

  private async waitForAccountUsageReset(agent: HostedAgent, failure: FailureClass): Promise<void> {
    const launch = agent.launch;
    const key = this.credentialKey(agent);
    const pool = this.providerLimitPool(agent);
    if (!this.eligibleAccountUsageProvider(agent, pool, { forRecheck: true })) {
      return;
    }
    const readKey = this.accountUsageReadKey(key, pool);
    const recorded = this.providerLimits.get(key, this.now(), pool);
    if (!launch || !recorded || this.accountUsageReads.has(readKey)) return;
    this.accountUsageReads.add(readKey);
    const readStartedAtMs = this.now();
    this.lastAccountUsageCheckMs.set(readKey, readStartedAtMs);
    let snapshot: AccountUsageSnapshot | null;
    try {
      snapshot = await this.readAccountUsage(launch);
    } catch {
      snapshot = null;
    } finally {
      this.accountUsageReads.delete(readKey);
      this.lastAccountUsageCheckMs.set(readKey, this.now());
    }
    const now = this.now();
    const current = this.providerLimits.get(key, now, pool);
    // A model's own limit ends at its window's reset (with the account's); a whole-sign-in one at the account's.
    const quotaScope = current?.pool ? claudeQuotaScopeForHold(this.agentConfig(agent), current) : {};
    const resetsAt = snapshot ? fullWindowsResetAt(snapshot, now, quotaScope) : undefined;
    const status = snapshot ? accountUsageQuotaStatus(snapshot, now, quotaScope) : { kind: "unusable" as const };
    // Released in the meantime (the record is gone, or a sign-in's restore replaced it with nothing newer): drop the reading. A newer hit is the same quota.
    const stillHeld = current !== undefined && current.providerLimitKind === "quota_exhausted" && current.recordedAtMs >= recorded.recordedAtMs && this.agents.get(agent.agentId) === agent && !agent.stopping;
    // `snapshot_kind`: available / unavailable / reauth_required / unsupported, or `read_failed` (thrown or timed out).
    this.deps.recordEvent("daemon.agent.provider_limit.account_usage_read", {
      agentId: agent.agentId,
      runtime: agent.runtimeId,
      trigger: "quota_hit",
      snapshot_kind: snapshot?.kind ?? "read_failed",
      reset_found: resetsAt !== undefined,
      ...(status.kind === "exhausted" ? { full_window_count: status.fullWindowCount } : status.kind === "clear" ? { full_window_count: 0 } : {}),
      ...(resetsAt ? { resets_at: resetsAt, resets_in_ms_bucket: bucketMs(Math.max(0, Date.parse(resetsAt) - now)) } : {}),
      ...(resetsAt && !stillHeld ? { dropped: "limit_changed" } : {}),
    }, "ok", agent.turnTrace.traceContext);
    if (!resetsAt || !stillHeld) return;
    this.recordProviderLimit(agent, {
      kind: "quota_exhausted",
      resetsAt,
      ...(current.modelWindow ? { modelWindow: current.modelWindow } : {}),
      source: "account_usage",
    }, failure, { sameAttempt: true });
  }

  /**
   * #proj-runtime:#98: schedule a periodic account-usage re-check (or trigger
   * one immediately on an incoming delivery past the short per-credential
   * anti-burst cooldown) while messages wait on a long `quota_exhausted` hold.
   */
  private scheduleQuotaHoldRecheck(agent: HostedAgent, options: { immediateOnDelivery?: boolean } = {}): void {
    if (agent.providerLimitRecheckTimer) {
      clearTimeout(agent.providerLimitRecheckTimer);
      agent.providerLimitRecheckTimer = null;
    }
    if (!this.isCurrent(agent) || agent.stopping || agent.pending.length === 0 || !agent.launch) return;
    const hold = this.activeProviderLimit(agent);
    if (!hold || hold.record.providerLimitKind !== "quota_exhausted") return;
    const pool = this.providerLimitPool(agent);
    if (!this.eligibleAccountUsageProvider(agent, pool, { forRecheck: true })) return;
    const now = this.now();
    const remainingMs = hold.record.untilMs - now;
    const minRemainingMs = Math.min(60_000, this.quotaHoldRecheck.deliveryCooldownMs);
    if (remainingMs <= minRemainingMs) return;
    const readKey = this.accountUsageReadKey(hold.key, pool);
    const lastCheckMs = this.clampedLastAccountUsageCheckMs(readKey, hold.record.recordedAtMs, now);
    if (options.immediateOnDelivery && !this.accountUsageReads.has(readKey) && now - lastCheckMs >= this.quotaHoldRecheck.deliveryCooldownMs) {
      void this.recheckQuotaHold(agent, "delivery_arrival").catch((error) => {
        logger.warn(`[Agent ${agent.agentId}] quota hold re-check failed: ${String(error)}`);
      });
      return;
    }
    // If a read is already in flight on this credential, schedule the next check
    // a full interval from now so peer agents never busy-spin in 1ms timers.
    const dueMs = (this.accountUsageReads.has(readKey) ? now : lastCheckMs) + this.quotaHoldRecheck.intervalMs;
    if (dueMs >= hold.record.untilMs) return;
    const delayMs = Math.max(1, dueMs - now);
    const timer = setTimeout(() => {
      if (agent.providerLimitRecheckTimer === timer) {
        agent.providerLimitRecheckTimer = null;
        void this.recheckQuotaHold(agent, "periodic").catch((error) => {
          logger.warn(`[Agent ${agent.agentId}] periodic quota hold re-check failed: ${String(error)}`);
        });
      }
    }, delayMs);
    timer.unref?.();
    agent.providerLimitRecheckTimer = timer;
  }

  private async recheckQuotaHold(agent: HostedAgent, trigger: "delivery_arrival" | "periodic"): Promise<void> {
    if (!this.isCurrent(agent) || agent.stopping || agent.pending.length === 0 || !agent.launch) return;
    const hold = this.activeProviderLimit(agent);
    if (!hold || hold.record.providerLimitKind !== "quota_exhausted") return;
    const pool = this.providerLimitPool(agent);
    if (!this.eligibleAccountUsageProvider(agent, pool, { forRecheck: true })) return;
    const readKey = this.accountUsageReadKey(hold.key, pool);
    if (this.accountUsageReads.has(readKey)) {
      this.scheduleQuotaHoldRecheck(agent);
      return;
    }
    const readStartedAtMs = this.now();
    const lastCheckMs = this.clampedLastAccountUsageCheckMs(readKey, hold.record.recordedAtMs, readStartedAtMs);
    const minGapMs = trigger === "delivery_arrival" ? this.quotaHoldRecheck.deliveryCooldownMs : this.quotaHoldRecheck.intervalMs;
    if (readStartedAtMs - lastCheckMs < minGapMs) {
      this.scheduleQuotaHoldRecheck(agent);
      return;
    }
    this.accountUsageReads.add(readKey);
    // Stamp immediately so peer agents sharing this credential see the in-flight
    // check and never busy-spin while awaiting the provider response.
    this.lastAccountUsageCheckMs.set(readKey, readStartedAtMs);
    let snapshot: AccountUsageSnapshot | null;
    try {
      snapshot = await this.readAccountUsage(agent.launch);
    } catch {
      snapshot = null;
    } finally {
      this.accountUsageReads.delete(readKey);
      this.lastAccountUsageCheckMs.set(readKey, this.now());
    }
    const now = this.now();
    const current = this.providerLimits.get(hold.key, now, pool);
    const status = snapshot ? accountUsageQuotaStatus(snapshot, now, claudeQuotaScopeForHold(this.agentConfig(agent), current)) : { kind: "unusable" as const };
    // Causality fence: a newer quota_exhausted hit recorded AFTER this read
    // started must never be released or shortened by a pre-hit usage reading.
    const stillHeld = current !== undefined
      && current.providerLimitKind === "quota_exhausted"
      && current.recordedAtMs <= readStartedAtMs
      && this.isCurrent(agent)
      && !agent.stopping;
    let recheckOutcome: "released" | "shortened" | "still_exhausted" | "unusable" | undefined;
    const resetsAt = status.kind === "exhausted" ? status.resetsAt : undefined;
    if (stillHeld) {
      if (status.kind === "clear") {
        recheckOutcome = "released";
        this.providerLimits.releaseMatching(
          hold.key,
          "account_usage_available",
          { host: "oar", agentId: agent.agentId },
          (record) => record.providerLimitKind === "quota_exhausted"
            && record.recordedAtMs <= readStartedAtMs
            && providerLimitAppliesToPool(record, pool),
          now,
        );
      } else if (status.kind === "exhausted") {
        if (resetsAt) {
          const newDelayMs = providerLimitBackoffDelayMs({
            providerLimit: { kind: "quota_exhausted", resetsAt },
            exponentialDelayMs: 0,
            nowMs: now,
          });
          const newUntilMs = now + newDelayMs;
          const minShortenMs = Math.min(60_000, this.quotaHoldRecheck.deliveryCooldownMs);
          const shortened = this.providerLimits.shortenMatchingQuotaResets(
            hold.key,
            { untilMs: newUntilMs, resetsAt, nowMs: now, maxRecordedAtMs: readStartedAtMs, minShortenMs },
            { host: "oar", agentId: agent.agentId },
            (record) => providerLimitAppliesToPool(record, pool),
          );
          recheckOutcome = shortened.length > 0 ? "shortened" : "still_exhausted";
        } else {
          recheckOutcome = "still_exhausted";
        }
        this.scheduleQuotaHoldRecheck(agent);
      } else {
        recheckOutcome = "unusable";
        this.scheduleQuotaHoldRecheck(agent);
      }
    } else if (current && current.providerLimitKind === "quota_exhausted" && this.isCurrent(agent) && !agent.stopping) {
      // A newer quota hold replaced the old one while this read was in flight; keep periodic re-check armed for it.
      this.scheduleQuotaHoldRecheck(agent);
    }
    this.deps.recordEvent("daemon.agent.provider_limit.account_usage_read", {
      agentId: agent.agentId,
      runtime: agent.runtimeId,
      trigger: trigger === "delivery_arrival" ? "hold_recheck_delivery" : "hold_recheck_periodic",
      snapshot_kind: snapshot?.kind ?? "read_failed",
      reset_found: resetsAt !== undefined,
      ...(status.kind === "exhausted" ? { full_window_count: status.fullWindowCount } : status.kind === "clear" ? { full_window_count: 0 } : {}),
      ...(resetsAt ? { resets_at: resetsAt, resets_in_ms_bucket: bucketMs(Math.max(0, Date.parse(resetsAt) - now)) } : {}),
      ...(recheckOutcome ? { recheck_outcome: recheckOutcome } : { dropped: "limit_changed" }),
    }, "ok", agent.turnTrace.traceContext);
  }

  /**
   * A failed turn hit the provider limit `limit`: recorded on the agent's
   * credential, with the legacy host's wait (until a usable reported reset,
   * else its exponential delivery backoff, at most QUOTA_RESET_BACKOFF_MAX_MS).
   * The attempts carry on from the credential's last limit, so a limit hit
   * again keeps growing the wait. The ledger announces it to both hosts:
   * this agent and the others on a shared sign-in hold their deliveries.
   */
  private recordProviderLimit(agent: HostedAgent, limit: RuntimeErrorProviderLimit, failure: FailureClass, options: { sameAttempt?: boolean; config?: AgentConfig; crossRuntime?: boolean; agentScoped?: boolean } = {}): void {
    // `config`: a Worker's turn hit it (its own launch config: its model's pool; the key's owner is still the agent,
    // except a Worker the Worker host built on another runtime, `crossRuntime`: that runtime's sign-in, never the agent's).
    const config = options.config ?? this.agentConfig(agent);
    const key = options.agentScoped
      ? ownProviderLimitCredentialKey(agent.agentId)
      : options.config
        ? workerProviderLimitCredentialKey(agent.agentId, options.config, options.crossRuntime === true)
        : this.credentialKey(agent);
    const pool = options.agentScoped ? undefined : providerLimitPoolForAgent(agent.agentId, config);
    // #proj-runtime:#102: a Claude per-model window holds only that model's agents; any other Claude limit, the whole sign-in.
    // #107: an agent of unknown model records it in its own pool (only it waits).
    const recordPool = options.agentScoped ? undefined : providerLimitRecordPool(agent.agentId, config, limit);
    const now = this.now();
    // `sameAttempt`: a reset found for the failure already recorded (waitForAccountUsageReset), not another hit.
    const attempts = Math.max(1, (this.providerLimits.get(key, now, pool)?.attempts ?? 0) + (options.sameAttempt ? 0 : 1));
    const exponentialDelayMs = runtimeErrorDeliveryBackoffDelayMs(attempts, {
      baseMs: this.providerLimitBackoff.baseMs,
      maxMs: providerLimitExponentialBackoffMaxMs(limit, this.providerLimitBackoff.maxMs, this.providerLimitBackoff.hasExplicitMaxMs),
      jitterRatio: this.providerLimitBackoff.jitterRatio,
      jitterUnit: this.providerLimitBackoff.jitterRandom(),
    });
    const delayMs = providerLimitBackoffDelayMs({ providerLimit: limit, exponentialDelayMs, nowMs: now });
    const account = this.credentialAccountOf(config);
    const record: ProviderLimitBackoffRecord = {
      attempts,
      reason: OAR_PROVIDER_LIMIT_REASON,
      untilMs: now + delayMs,
      providerLimitKind: limit.kind,
      ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}),
      // #proj-runtime:#106: the limiting window, for the stated hold (as the legacy host records it).
      ...(limit.rateLimitType ? { rateLimitType: limit.rateLimitType } : {}),
      ...(recordPool && limit.modelWindow ? { modelWindow: limit.modelWindow } : {}),
      ...(recordPool ? { pool: recordPool } : {}),
      ...(account?.kind === "known" ? { account } : {}),
      recordedAtMs: now,
    };
    // A longer limit still running on the credential (and pool) stays (the ledger keeps its end).
    const stored = this.providerLimits.record(key, record, { host: "oar", agentId: agent.agentId });
    this.deps.recordEvent("daemon.agent.runtime_error_delivery_backoff", {
      agentId: agent.agentId,
      runtime: config.runtime,
      model: config.model,
      launchId: agent.launchId ?? undefined,
      reason: record.reason,
      attempts,
      delay_ms: delayMs,
      until_ms: stored.untilMs,
      ...(stored.untilMs !== record.untilMs ? { kept_longer_limit: true } : {}),
      provider_limit_kind: limit.kind,
      provider_limit_source: limit.source,
      waits_for_reported_reset: delayMs !== Math.min(exponentialDelayMs, QUOTA_RESET_BACKOFF_MAX_MS),
      ...(limit.rateLimitType ? { provider_limit_rate_limit_type: limit.rateLimitType } : {}),
      // #proj-runtime:#106: which pool the limit was recorded in, and the model window it named (a first hit on a model window is visible).
      ...(stored.pool ? { pool: stored.pool } : {}),
      ...(stored.modelWindow ? { modelWindow: stored.modelWindow } : {}),
      credential_key_kind: providerLimitCredentialKeyKind(key),
      failure,
      inbox_count: agent.pending.length,
      host: "oar",
    }, "ok", agent.turnTrace.traceContext);
  }

  /**
   * A limit recorded or released on either host. Recorded: every agent of
   * this host on that credential waits for it (the one that hit it
   * included); a delivery is held until the wait ends (`handOff`). Released
   * (credentials change, model output, explicit stop, on either host): the
   * waits end now, and held deliveries go to the runtime.
   */
  private onProviderLimitChange(change: ProviderLimitChange): void {
    // #107: an expired record puts its sign-in on probation; anything else the ledger learns of it ends that.
    // (#107 review: as on the legacy host, a provider limit on the sign-in leaves it: it says nothing about the credential.)
    if (change.kind === "invalid_released" && change.cause === "expired") this.expiryProbation.set(change.key, change.record);
    else if (change.kind === "invalid_recorded" || change.kind === "invalid_released") this.expiryProbation.delete(change.key);
    this.applyProviderLimitChange(change);
    // #136: a release in the ledger (a sign-in, model output, a usage read with room, a stop) ends the stated holds it ended.
    if (change.kind === "released" || change.kind === "invalid_released") {
      for (const agentId of this.custodyIdsOn(change.key)) {
        const agent = this.agents.get(agentId);
        // An agent between launches cannot be read against the ledger: a release on its sign-in ends its hold.
        // When a credential change is restarting a live session (`credentialAccountChanged`),
        // keep custody held until the old session finishes so held messages wait for the new session.
        if (!agent || (!agent.credentialAccountChanged && !this.ledgerDeliveryHoldDiagnostic(agent))) {
          this.releaseCustody(agentId, `ledger_${change.cause}`, ledgerReleaseCause(change.cause));
        }
      }
    }
    for (const agent of [...this.agents.values()]) {
      this.syncCustodyHold(agent);
      this.restateDeliveryHold(agent);
    }
  }

  private applyProviderLimitChange(change: ProviderLimitChange): void {
    if (change.kind === "invalid_recorded" || change.kind === "invalid_released") {
      this.onCredentialInvalidChange(change);
      return;
    }
    for (const agent of [...this.agents.values()]) {
      const matchesCredential = this.credentialKey(agent) === change.key;
      const matchesOwn = !matchesCredential && ownProviderLimitCredentialKey(agent.agentId) === change.key;
      if (agent.stopping || (!matchesCredential && !matchesOwn)) continue;
      if (matchesCredential && !providerLimitAppliesToPool(change.record, this.providerLimitPool(agent))) continue;
      const { record } = change;
      if (change.kind === "recorded") {
        if (record.providerLimitKind === "quota_exhausted") {
          this.clearZeroProgressTransientRewake(agent, "shared_quota_exhausted");
        }
        const remainingMs = record.untilMs - this.now();
        if (remainingMs <= 0) continue;
        // Never shorten an existing longer wait (e.g. whole-credential vs shorter pool limit).
        if (agent.providerLimitWait && agent.providerLimitWait.untilMs >= record.untilMs) continue;
        this.armProviderLimitWait(agent, record.untilMs);
        if (agent.pending.length > 0) this.scheduleQuotaHoldRecheck(agent);
        if (change.source.agentId === agent.agentId) continue;
        this.deps.recordEvent("daemon.agent.runtime_error_delivery_backoff.restored", {
          agentId: agent.agentId,
          runtime: agent.runtimeId,
          launchId: agent.launchId ?? undefined,
          reason: record.reason,
          attempts: record.attempts,
          provider_limit_kind: record.providerLimitKind,
          resets_at_reported: Boolean(record.resetsAt),
          remaining_ms_bucket: bucketMs(remainingMs),
          restore_point: "shared_credential_limit",
          restored_from_agent_record: true,
          credential_key_kind: providerLimitCredentialKeyKind(change.key),
          source_host: change.source.host,
          host: "oar",
        });
        continue;
      }
      if (change.kind === "shortened") {
        const remaining = this.activeProviderLimit(agent);
        if (remaining) {
          if (agent.providerLimitWait && agent.providerLimitWait.untilMs > remaining.record.untilMs) {
            this.armProviderLimitWait(agent, remaining.record.untilMs);
          }
          if (agent.pending.length > 0) this.scheduleQuotaHoldRecheck(agent);
        }
        continue;
      }
      // If another applicable limit (e.g. whole-credential vs pool) still holds this agent, re-arm to its remaining deadline.
      const remaining = this.activeProviderLimit(agent);
      if (remaining) {
        if (agent.providerLimitWait) this.armProviderLimitWait(agent, remaining.record.untilMs);
        if (agent.pending.length > 0) this.scheduleQuotaHoldRecheck(agent);
        continue;
      }
      // Reconciler step 10b: a restart waiting for this limit to end starts now.
      if (agent.startWait?.untilLimitReleased && agent.startWait.end) {
        this.deps.recordEvent("daemon.agent.oar.restart_wait_ended", { agentId: agent.agentId, launchId: agent.launchId ?? undefined, release_cause: change.cause, host: "oar" });
        agent.startWait.end();
        continue;
      }
      if (change.cause === "credentials_changed" && !agent.credentialAccountChanged && agent.committed && agent.session) {
        const account = this.credentialAccountRestartCheck(agent, { restartAntigravityWhenNotRead: true });
        if (account.restart) {
          if (agent.providerLimitWait) {
            this.deps.recordEvent("daemon.agent.runtime_error_delivery_backoff.reset", {
              agentId: agent.agentId,
              runtime: agent.runtimeId,
              launchId: agent.launchId ?? undefined,
              reason: record.reason,
              attempts: record.attempts,
              reset_source: "provider_limit_released",
              release_cause: change.cause,
              released: "account_restart",
              account_check: account.check,
              credential_key_kind: providerLimitCredentialKeyKind(change.key),
              source_host: change.source.host,
              held_count: agent.pending.length,
              host: "oar",
            });
          }
          this.restartForCredentialAccount(agent, account.check);
          continue;
        }
      }
      if (!agent.providerLimitWait) continue;
      this.deps.recordEvent("daemon.agent.runtime_error_delivery_backoff.reset", {
        agentId: agent.agentId,
        runtime: agent.runtimeId,
        launchId: agent.launchId ?? undefined,
        reason: record.reason,
        attempts: record.attempts,
        reset_source: "provider_limit_released",
        release_cause: change.cause,
        released: "held_deliveries",
        credential_key_kind: providerLimitCredentialKeyKind(change.key),
        source_host: change.source.host,
        held_count: agent.pending.length,
        host: "oar",
      });
      this.endProviderLimitWait(agent);
    }
  }

  /**
   * #triage:#699: whether a live session on a changed credential must restart
   * so it drops its startup account token. For Antigravity on desktop keyring
   * hosts where the account email is not read (`not_read`), or headless Linux
   * where the token file had no readable email at session start
   * (`started_unknown`), an explicit credential change also restarts idle
   * `agy acp --process-per-session` sessions on their existing session id.
   */
  private credentialAccountRestartCheck(
    agent: HostedAgent,
    options: { restartAntigravityWhenNotRead?: boolean } = {},
  ): { check: CredentialAccountCheck; restart: boolean } {
    const result = agent.credentialAccount
      ? credentialAccountCheck(agent.credentialAccount, this.credentialAccountOf(this.agentConfig(agent)))
      : { check: "not_read" as const, restart: false };
    if (
      !result.restart
      && options.restartAntigravityWhenNotRead
      && agent.runtimeId === "antigravity"
      && (result.check === "not_read" || result.check === "started_unknown")
    ) {
      return { check: result.check, restart: true };
    }
    return result;
  }

  /** Reconciler step 15: mark a live session drifted on its credential account and end/restart once idle. */
  private restartForCredentialAccount(agent: HostedAgent, check: CredentialAccountCheck): void {
    this.clearProviderLimitWait(agent);
    agent.credentialAccountChanged = true;
    this.deps.recordEvent("daemon.agent.credential_account.restart", {
      agentId: agent.agentId,
      runtime: agent.runtimeId,
      launchId: agent.launchId ?? undefined,
      release_cause: "credentials_changed",
      account_changed: check === "account_changed",
      account_unknown: check === "account_unknown",
      held_count: agent.pending.length,
      host: "oar",
    });
    this.reconcile(agent, "credentials_changed");
  }

  /**
   * #proj-runtime:#66 + #triage:#699: before holding a delivery on an active
   * provider limit, check whether an outside terminal sign-in switched the
   * credential on disk to another account. If so, release every pool on that
   * credential (`credentials_changed`), which restarts every live session on
   * the credential (via `applyProviderLimitChange`).
   */
  private releaseProviderLimitOnAccountChange(agent: HostedAgent): boolean {
    const active = this.activeProviderLimit(agent);
    if (!active?.record.account) return false;
    const nowAccount = this.credentialAccountOf(this.agentConfig(agent));
    if (credentialAccountCheck(active.record.account, nowAccount).check !== "account_changed") return false;
    const now = this.now();
    this.providerLimits.releaseMatching(active.key, "credentials_changed", { host: "oar", agentId: agent.agentId }, () => true, now);
    return agent.credentialAccountChanged;
  }

  /**
   * #triage:#699: explicit web login / provider connect on a machine-shared
   * credential (`ProviderLimitLedgerService.noteRuntimeCredentialsChanged`).
   * Even for live sessions that were not currently held in the ledger, restart
   * idle sessions whose account changed (or Antigravity sessions whose keyring
   * account cannot be read on desktop hosts) on their existing session id.
   */
  private onSharedCredentialsChanged(event: SharedCredentialsChangedEvent): void {
    const now = this.now();
    for (const agent of [...this.agents.values()]) {
      if (agent.stopping || this.credentialKey(agent) !== event.key) continue;
      // #proj-runtime:#155: also release any agent-scoped fallback backoff on this shared login.
      const ownKey = ownProviderLimitCredentialKey(agent.agentId);
      if (ownKey !== event.key && this.providerLimits.has(ownKey)) {
        this.providerLimits.releaseMatching(ownKey, "credentials_changed", { host: "oar", agentId: agent.agentId }, () => true, now);
      }
      if (agent.credentialAccountChanged || !agent.committed || !agent.session) continue;
      const account = this.credentialAccountRestartCheck(agent, { restartAntigravityWhenNotRead: event.reason === "login" });
      if (!account.restart) continue;
      this.restartForCredentialAccount(agent, account.check);
    }
  }

  /**
   * An invalid record recorded or released on either host. Recorded: every
   * agent of this host it applies to holds its deliveries (derived:
   * `handOff` reads the ledger); the others say so in a trace and show the
   * held notice (`publishCredentialInvalidHeldNotice`). Released (credentials
   * change, model output, explicit stop, model change): every agent it no
   * longer holds stops showing it (`endCredentialInvalidHeldNotice`) and gets
   * its held deliveries, in the same session.
   */
  private onCredentialInvalidChange(change: Extract<ProviderLimitChange, { kind: "invalid_recorded" | "invalid_released" }>): void {
    if (change.kind === "invalid_released") this.reportCredentialRestored(change);
    for (const agent of [...this.agents.values()]) {
      const ownReleasedKey = change.kind === "invalid_released"
        && change.cause === "credentials_changed"
        && change.key === `agent:${agent.agentId}`;
      if (agent.stopping || (this.credentialKey(agent) !== change.key && !ownReleasedKey)) continue;
      if (!credentialInvalidAppliesToModel(change.record, this.agentConfig(agent).model)) continue;
      const attrs = {
        agentId: agent.agentId,
        runtime: agent.runtimeId,
        launchId: agent.launchId ?? undefined,
        credential_invalid_reason: change.record.invalidReason,
        credential_key_kind: providerLimitCredentialKeyKind(change.key),
        source_host: change.source.host,
        held_count: agent.pending.length,
        host: "oar",
      };
      if (change.kind === "invalid_recorded") {
        this.clearZeroProgressTransientRewake(agent, "shared_credential_invalid");
        if (change.source.agentId !== agent.agentId) {
          this.deps.recordEvent("daemon.agent.credential_invalid.held", { ...attrs, restore_point: "shared_credential_invalid" });
          this.publishCredentialInvalidHeldNotice(agent, "recorded");
        }
        continue;
      }
      if (this.activeCredentialInvalid(agent)) continue;
      // An agent-scoped credential change (custom API key / provider edit)
      // requires restarting the live session so it picks up the new env/key;
      // flushing held deliveries into the stale session would fail 401 again
      // and re-lock the new fingerprint (#proj-runtime:#139).
      const account = change.cause === "credentials_changed"
        ? (providerLimitCredentialKeyKind(change.key) === "agent"
          ? { check: "account_changed" as const, restart: true }
          : this.credentialAccountRestartCheck(agent, { restartAntigravityWhenNotRead: true }))
        : null;
      this.deps.recordEvent("daemon.agent.credential_invalid.released", {
        ...attrs,
        release_cause: change.cause,
        released: account?.restart ? "account_restart" : "held_deliveries",
        ...(account ? { account_check: account.check } : {}),
      });
      this.endCredentialInvalidHeldNotice(agent, change.cause);
      if (account?.restart) {
        // As on the legacy host (its restartForCredentialAccount): the live
        // session keeps the account it started with (for Claude verified by
        // a live test, task #48, Otter bfe2d441); it drifts, and ends once
        // idle to start again on the same session with the held deliveries.
        if (this.suppressCredentialRestartReconcileForAgent === agent.agentId) {
          this.clearProviderLimitWait(agent);
          agent.credentialAccountChanged = true;
        } else if (!agent.credentialAccountChanged) {
          this.restartForCredentialAccount(agent, account.check);
        }
        continue;
      }
      if (this.isCurrent(agent) && agent.committed && agent.session) void this.flushPending(agent, agent.session);
    }
  }

  /**
   * Reconciler step 4b, as on the legacy host: the released record no longer
   * holds the agents of this host that showed it (own error or held notice):
   * the server is told, per agent and the reason it showed
   * (`agent:credential:restored`), and lifts only a wake block of that reason.
   */
  private reportCredentialRestored(change: Extract<ProviderLimitChange, { kind: "invalid_released" }>): void {
    for (const shown of change.shown) {
      if (shown.host !== "oar") continue;
      const agent = this.agents.get(shown.agentId);
      this.deps.sendToServer({
        type: "agent:credential:restored",
        agentId: shown.agentId,
        reason: shown.reason,
        releaseCause: change.cause,
        ...(agent?.launchId ? { launchId: agent.launchId } : {}),
      });
      this.deps.recordEvent("daemon.agent.credential_invalid.restored_reported", {
        agentId: shown.agentId,
        runtime: agent?.runtimeId,
        launchId: agent?.launchId ?? undefined,
        credential_invalid_reason: shown.reason,
        released_record_reason: change.record.invalidReason,
        release_cause: change.cause,
        shown_as: shown.shownAs,
        agent_live: Boolean(agent),
        credential_key_kind: providerLimitCredentialKeyKind(change.key),
        source_host: change.source.host,
        host: "oar",
      });
    }
  }

  /**
   * The held notice the agent shows while an invalid record it did not see
   * rejected itself holds it (another agent on its shared sign-in, on either
   * host, reported it): null when nothing holds it or it shows its own
   * error. Shown as its idle status (every "online"/"idle" frame while it is
   * held, `publish`), never as a runtime error: no `runtimeError` carrier, so
   * no `requiredAction` and no `AuthError` class, and not the `runtime_error`
   * detail kind, so the server neither stores it as the agent's runtime error
   * nor blocks its wakes.
   */
  private credentialInvalidHeldNotice(agent: HostedAgent): { text: string; noticeKey: string; record: CredentialInvalidRecord; key: ProviderLimitCredentialKey } | null {
    if (agent.credentialInvalidVisibility?.kind === "own_error") return null;
    const invalid = this.activeCredentialInvalid(agent);
    if (!invalid) return null;
    return {
      text: formatCredentialInvalidHeldNotice(agent.runtimeId, invalid.record, this.agentConfig(agent).model, providerLimitCredentialKeyKind(invalid.key) === "shared"),
      noticeKey: credentialInvalidNoticeKey(invalid.record),
      ...invalid,
    };
  }

  /** The agent now shows the held notice `notice`: remembered, and traced the first time for this record. */
  private noteCredentialInvalidHeldNoticeShown(
    agent: HostedAgent,
    notice: NonNullable<ReturnType<OarAgentHost["credentialInvalidHeldNotice"]>>,
    trigger: string,
  ): void {
    const current = agent.credentialInvalidVisibility;
    if (current?.kind === "notice" && current.noticeKey === notice.noticeKey) return;
    agent.credentialInvalidVisibility = { kind: "notice", noticeKey: notice.noticeKey };
    this.providerLimits.noteInvalidShown(notice.key, notice.record, {
      agentId: agent.agentId,
      host: "oar",
      reason: notice.record.invalidReason,
      shownAs: "notice",
    });
    this.deps.recordEvent("daemon.agent.credential_invalid.notice", {
      agentId: agent.agentId,
      runtime: agent.runtimeId,
      launchId: agent.launchId ?? undefined,
      notice: "shown",
      visible: true,
      trigger,
      credential_invalid_reason: notice.record.invalidReason,
      credential_key_kind: providerLimitCredentialKeyKind(notice.key),
      host: "oar",
    });
  }

  /**
   * Another agent's invalid record now holds this agent: it shows the held
   * notice now, once per record. A busy agent (or one in an error state)
   * shows it with its next idle status instead.
   */
  private publishCredentialInvalidHeldNotice(agent: HostedAgent, trigger: string): void {
    if (!this.isCurrent(agent) || !agent.committed || agent.last.activityKind !== "online") return;
    const notice = this.credentialInvalidHeldNotice(agent);
    if (!notice) return;
    const current = agent.credentialInvalidVisibility;
    if (current?.kind === "notice" && current.noticeKey === notice.noticeKey) return;
    this.noteCredentialInvalidHeldNoticeShown(agent, notice, trigger);
    this.publish(agent, "online", notice.text, "idle");
  }

  /**
   * The invalid record no longer holds the agent (`cause`): it stops showing
   * the held notice; an idle agent shows "Idle" again, a busy one's own frames
   * replace it. Its own error is left as it is: model output clears it.
   */
  private endCredentialInvalidHeldNotice(agent: HostedAgent, cause: string): void {
    const shown = agent.credentialInvalidVisibility;
    agent.credentialInvalidVisibility = null;
    if (shown?.kind !== "notice") return;
    this.deps.recordEvent("daemon.agent.credential_invalid.notice", {
      agentId: agent.agentId,
      runtime: agent.runtimeId,
      launchId: agent.launchId ?? undefined,
      notice: "cleared",
      visible: false,
      release_cause: cause,
      host: "oar",
    });
    if (this.isCurrent(agent) && agent.last.activityKind === "online") this.publish(agent, "online", "Idle", "idle");
  }

  /** Wait for the provider limit until `untilMs` (a later limit moves it); the wait's end flushes held deliveries. */
  private armProviderLimitWait(agent: HostedAgent, untilMs: number): void {
    const current = agent.providerLimitWait;
    if (current?.untilMs === untilMs) return;
    if (current) clearTimeout(current.timer);
    const timer = setTimeout(() => {
      if (agent.providerLimitWait?.timer === timer) this.endProviderLimitWait(agent);
    }, Math.max(1, untilMs - this.now()));
    timer.unref?.();
    agent.providerLimitWait = { untilMs, timer };
  }

  /** The wait is over: held deliveries go to the runtime (held again if a limit still runs). */
  private endProviderLimitWait(agent: HostedAgent): void {
    this.clearProviderLimitWait(agent);
    this.restateDeliveryHold(agent);
    if (this.isCurrent(agent) && agent.committed && agent.session) void this.flushPending(agent, agent.session);
  }

  private clearProviderLimitWait(agent: HostedAgent): void {
    if (agent.providerLimitWait) clearTimeout(agent.providerLimitWait.timer);
    agent.providerLimitWait = null;
    if (agent.providerLimitRecheckTimer) clearTimeout(agent.providerLimitRecheckTimer);
    agent.providerLimitRecheckTimer = null;
  }

  private emitFailedTurnNoticeIfEnabled(
    agent: HostedAgent,
    input: {
      targets: FailedTurnTarget[];
      partialOutput: boolean;
      error: {
        errorClass: string | null;
        rawMessage: string;
        providerLimitKind: FailedTurnProviderLimitKind | null;
        providerLimitUntilMs: number | null;
        credentialInvalid: boolean;
      };
      interrupted?: boolean;
    },
  ): boolean {
    if ((agent.serverFeatures ?? agent.request.config).failedTurnNotice !== true) return false;
    if (input.targets.length === 0) return false;
    const classified = classifyFailedTurnFailure({
      interrupted: input.interrupted,
      errorClass: input.error.errorClass,
      rawMessage: input.error.rawMessage,
      providerLimitKind: input.error.providerLimitKind,
      providerLimitUntilMs: input.error.providerLimitUntilMs,
      credentialInvalid: input.error.credentialInvalid,
      nowMs: this.now(),
    });
    if (!classified) return false;
    this.deps.sendToServer({
      type: "agent:turn_failed",
      agentId: agent.agentId,
      ...(agent.launchId ? { launchId: agent.launchId } : {}),
      turnId: randomUUID(),
      failureClass: classified.failureClass,
      resetsAt: classified.resetsAt,
      partialOutput: input.partialOutput,
      rawDetail: classified.rawDetail,
      targets: input.targets,
      failedAt: new Date(this.now()).toISOString(),
    });
    return true;
  }

  private emitRetryTurnStartedAck(agent: HostedAgent, turnId: string): void {
    this.deps.sendToServer({
      type: "agent:retry_turn_started",
      agentId: agent.agentId,
      ...(agent.launchId ? { launchId: agent.launchId } : {}),
      turnId,
    });
  }

  private clearZeroProgressTransientRewake(agent: HostedAgent, reason?: string): void {
    const deferred = agent.deferredZeroProgressTransientRewake;
    agent.deferredZeroProgressTransientRewake = null;
    const pending = agent.zeroProgressTransientRewake;
    if (pending) {
      clearTimeout(pending.timer);
      agent.zeroProgressTransientRewake = null;
    }
    const heldNotice = pending?.pendingFailedTurnNotice ?? deferred?.pendingFailedTurnNotice ?? null;
    if (pending && reason) {
      this.deps.recordEvent("daemon.agent.zero_progress_transient_rewake.cancelled", {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: agent.runtimeId,
        model: this.agentConfig(agent).model,
        cancel_reason: reason,
        rewake_reason: pending.reason,
        host: "oar",
      });
    }
    if (
      heldNotice
      && reason
      && (
        reason === "flag_disabled"
        || reason === "shared_credential_invalid"
        || reason === "credential_invalid"
        || reason === "quota_exhausted"
        || reason === "shared_quota_exhausted"
      )
    ) {
      this.emitFailedTurnNoticeIfEnabled(agent, heldNotice);
    } else if (
      heldNotice
      && heldNotice.targets.length > 0
      && (reason === "incoming_message" || reason === "new_prompt")
    ) {
      agent.carriedSupersededFailedTurnTargets = mergeFailedTurnTargets(
        agent.carriedSupersededFailedTurnTargets,
        heldNotice.targets,
      );
    }
  }

  private scheduleZeroProgressTransientRewake(
    agent: HostedAgent,
    session: Session,
    reason: ZeroProgressTransientRewakeReason,
    originalInputText: string | null,
    options: {
      backoffExtensionReschedules?: number;
      delayOverrideMs?: number;
      pendingFailedTurnNotice?: {
        targets: FailedTurnTarget[];
        partialOutput: boolean;
        error: {
          errorClass: string | null;
          rawMessage: string;
          providerLimitKind: FailedTurnProviderLimitKind | null;
          providerLimitUntilMs: number | null;
          credentialInvalid: boolean;
        };
      } | null;
    } = {},
  ): boolean {
    if ((agent.serverFeatures ?? agent.request.config).transientFailureAutoRewake !== true) return false;
    if (this.custodyActive(agent) || agent.credentialAccountChanged) return false;
    const holdAtSchedule = this.deliveryHold(agent);
    if (holdAtSchedule?.kind === "credential_invalid") return false;
    if (holdAtSchedule?.kind === "provider_limit" && holdAtSchedule.record.providerLimitKind === "quota_exhausted") return false;

    const pendingFailedTurnNotice = options.pendingFailedTurnNotice ?? null;
    const backoffExtensionReschedules = options.backoffExtensionReschedules ?? 0;
    this.clearZeroProgressTransientRewake(agent, "rescheduled");
    const baseDelayMs = runtimeErrorDeliveryBackoffDelayMs(1, {
      baseMs: this.zeroProgressTransientRewake.baseMs,
      maxMs: this.zeroProgressTransientRewake.maxMs,
      jitterRatio: this.zeroProgressTransientRewake.jitterRatio,
      jitterUnit: this.zeroProgressTransientRewake.jitterRandom(),
    });
    const holdRemainingMs = holdAtSchedule?.kind === "provider_limit"
      ? Math.max(0, holdAtSchedule.record.untilMs - this.now())
      : 0;
    const delayMs = options.delayOverrideMs !== undefined
      ? Math.max(0, options.delayOverrideMs)
      : Math.max(baseDelayMs, holdRemainingMs);
    const dueAtMs = this.now() + delayMs;
    const timer = setTimeout(() => {
      if (agent.zeroProgressTransientRewake?.timer !== timer) return;
      agent.zeroProgressTransientRewake = null;
      if (!this.isCurrent(agent) || agent.session !== session || agent.stopping) return;
      if ((agent.serverFeatures ?? agent.request.config).transientFailureAutoRewake !== true) {
        this.deps.recordEvent("daemon.agent.zero_progress_transient_rewake.fired", {
          agentId: agent.agentId,
          launchId: agent.launchId ?? undefined,
          runtime: agent.runtimeId,
          model: this.agentConfig(agent).model,
          reason,
          outcome: "skipped_flag_disabled",
          host: "oar",
        });
        if (pendingFailedTurnNotice) this.emitFailedTurnNoticeIfEnabled(agent, pendingFailedTurnNotice);
        return;
      }
      if (
        agent.turnOpen
        || agent.nativeRunOpen
        || agent.flushing
        || agent.pending.length > 0
        || session.status().value.kind !== "idle"
        || agent.turnEndCompaction.inFlight !== null
        || agent.steerHold.compacting
        || agent.credentialAccountChanged
        || this.drain.holds(agent.agentId)
        || this.serverDisconnected
        || this.reconnectRevalidatingAgents.has(agent.agentId)
        || this.custodyActive(agent)
        // Its server features end waits in its window: no rewake turn on the old prompt
        // (the end, or the next wake, starts it on the new one).
        || this.serverFeaturesStopWindow.holds(agent.agentId, session)
      ) {
        this.deps.recordEvent("daemon.agent.zero_progress_transient_rewake.fired", {
          agentId: agent.agentId,
          launchId: agent.launchId ?? undefined,
          runtime: agent.runtimeId,
          model: this.agentConfig(agent).model,
          reason,
          outcome: "skipped_not_idle",
          host: "oar",
        });
        return;
      }
      const holdNow = this.deliveryHold(agent);
      if (holdNow?.kind === "credential_invalid") {
        this.deps.recordEvent("daemon.agent.zero_progress_transient_rewake.fired", {
          agentId: agent.agentId,
          launchId: agent.launchId ?? undefined,
          runtime: agent.runtimeId,
          model: this.agentConfig(agent).model,
          reason,
          outcome: "skipped_credential_invalid",
          host: "oar",
        });
        if (pendingFailedTurnNotice) this.emitFailedTurnNoticeIfEnabled(agent, pendingFailedTurnNotice);
        return;
      }
      if (holdNow?.kind === "provider_limit") {
        if (holdNow.record.providerLimitKind === "quota_exhausted") {
          this.deps.recordEvent("daemon.agent.zero_progress_transient_rewake.fired", {
            agentId: agent.agentId,
            launchId: agent.launchId ?? undefined,
            runtime: agent.runtimeId,
            model: this.agentConfig(agent).model,
            reason,
            outcome: "skipped_quota_exhausted",
            host: "oar",
          });
          if (pendingFailedTurnNotice) this.emitFailedTurnNoticeIfEnabled(agent, pendingFailedTurnNotice);
          return;
        }
        const nowMs = this.now();
        if (holdNow.record.untilMs > nowMs + 500) {
          if (backoffExtensionReschedules < 1) {
            const nextDelayMs = Math.max(50, holdNow.record.untilMs - nowMs);
            this.deps.recordEvent("daemon.agent.zero_progress_transient_rewake.rescheduled", {
              agentId: agent.agentId,
              launchId: agent.launchId ?? undefined,
              runtime: agent.runtimeId,
              model: this.agentConfig(agent).model,
              reason,
              delay_ms: nextDelayMs,
              host: "oar",
            });
            this.scheduleZeroProgressTransientRewake(agent, session, reason, originalInputText, {
              backoffExtensionReschedules: backoffExtensionReschedules + 1,
              delayOverrideMs: nextDelayMs,
              pendingFailedTurnNotice,
            });
            return;
          }
          this.deps.recordEvent("daemon.agent.zero_progress_transient_rewake.fired", {
            agentId: agent.agentId,
            launchId: agent.launchId ?? undefined,
            runtime: agent.runtimeId,
            model: this.agentConfig(agent).model,
            reason,
            outcome: "skipped_backoff_extended",
            host: "oar",
          });
          if (pendingFailedTurnNotice) this.emitFailedTurnNoticeIfEnabled(agent, pendingFailedTurnNotice);
          return;
        }
      }
      const prompt = buildZeroProgressTransientRewakePrompt(originalInputText);
      const turnEndsBefore = agent.turnEnds;
      agent.flushing = true;
      agent.currentTurnIsAutoRewake = true;
      agent.currentTurnInputText = null;
      agent.activeTurnFailedTurnTargets = pendingFailedTurnNotice
        ? mergeFailedTurnTargets([], pendingFailedTurnNotice.targets)
        : [];
      agent.lastFailure = null;
      agent.nextTurn = this.turnStartFor("stdin-idle-delivery", [], new Map(), { trigger_kind: "other" });
      void session.prompt(prompt, { origin: DELIVERY_ORIGIN }).then((outcome) => {
        if (!this.isCurrent(agent) || agent.session !== session) return;
        if (outcome.kind !== "accepted") {
          if (agent.turnEnds === turnEndsBefore) {
            agent.currentTurnIsAutoRewake = false;
            agent.activeTurnFailedTurnTargets = [];
            agent.nextTurn = null;
          }
          this.deps.recordEvent("daemon.agent.zero_progress_transient_rewake.fired", {
            agentId: agent.agentId,
            launchId: agent.launchId ?? undefined,
            runtime: agent.runtimeId,
            model: this.agentConfig(agent).model,
            reason,
            outcome: "rejected",
            code: outcome.code,
            host: "oar",
          }, "error");
          if (pendingFailedTurnNotice) this.emitFailedTurnNoticeIfEnabled(agent, pendingFailedTurnNotice);
          return;
        }
        if (agent.turnEnds === turnEndsBefore && !agent.lastFailure) {
          this.publish(agent, "working", "Retrying after transient provider error…", "model_request_started");
        }
        this.deps.recordEvent("daemon.agent.zero_progress_transient_rewake.fired", {
          agentId: agent.agentId,
          launchId: agent.launchId ?? undefined,
          runtime: agent.runtimeId,
          model: this.agentConfig(agent).model,
          reason,
          outcome: "sent",
          host: "oar",
        });
      }).catch((error) => {
        if (this.isCurrent(agent) && agent.session === session && agent.turnEnds === turnEndsBefore) {
          agent.currentTurnIsAutoRewake = false;
          agent.activeTurnFailedTurnTargets = [];
          agent.nextTurn = null;
        }
        this.deps.recordEvent("daemon.agent.zero_progress_transient_rewake.fired", {
          agentId: agent.agentId,
          launchId: agent.launchId ?? undefined,
          runtime: agent.runtimeId,
          model: this.agentConfig(agent).model,
          reason,
          outcome: "error",
          error: errorMessage(error),
          host: "oar",
        }, "error");
        if (pendingFailedTurnNotice && this.isCurrent(agent) && agent.session === session) {
          this.emitFailedTurnNoticeIfEnabled(agent, pendingFailedTurnNotice);
        }
      }).finally(() => {
        agent.flushing = false;
        if (this.isCurrent(agent) && agent.session === session && !agent.stopping && agent.pending.length > 0) {
          void this.flushPending(agent, session);
        }
      });
    }, delayMs);
    agent.zeroProgressTransientRewake = { timer, reason, dueAtMs, pendingFailedTurnNotice };
    if (backoffExtensionReschedules === 0) {
      this.deps.recordEvent("daemon.agent.zero_progress_transient_rewake.scheduled", {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: agent.runtimeId,
        model: this.agentConfig(agent).model,
        reason,
        delay_ms: delayMs,
        host: "oar",
      });
    }
    return true;
  }

  /**
   * #proj-runtime:#139: steer a manual Retry into an already-running OAR turn.
   * Merges `frame.targets` into `activeTurnFailedTurnTargets` and acks `agent:retry_turn_started`
   * only if the steer (or prompt) is actually accepted by the runtime.
   */
  private async steerBusyFailedTurnRetry(
    agent: HostedAgent,
    session: Session,
    frame: AgentRetryTurnFrame,
    prompt: string,
  ): Promise<AgentFailedTurnRetryOutcome> {
    if (planOarBusyFallback(agent.launch, session) !== "steer" || this.steerHeldReason(agent)) {
      return "unsupported";
    }
    const inputId = randomUUID();
    const prevTurnTargets = agent.activeTurnFailedTurnTargets;
    const prevCarriedTargets = agent.carriedSupersededFailedTurnTargets;
    const prevCarriedManualRetry = agent.carriedManualRetryTargets;
    const turnEndsBefore = agent.turnEnds;
    agent.activeTurnFailedTurnTargets = mergeFailedTurnTargets(
      mergeFailedTurnTargets(prevTurnTargets, prevCarriedTargets),
      frame.targets,
    );
    agent.carriedSupersededFailedTurnTargets = [];
    agent.carriedManualRetryTargets = false;
    let delivered:
      | { landed: "prompted" | "steered" | "queued" }
      | { landed: "rejected"; code: RejectionCode; reason: string; failure?: FailureClass };
    try {
      delivered = await session.deliver(prompt, { when: "now", origin: DELIVERY_ORIGIN, inputId });
    } catch {
      if (this.isCurrent(agent) && agent.session === session && agent.turnEnds === turnEndsBefore) {
        agent.activeTurnFailedTurnTargets = prevTurnTargets;
        agent.carriedSupersededFailedTurnTargets = prevCarriedTargets;
        agent.carriedManualRetryTargets = prevCarriedManualRetry;
      }
      return "send_failed";
    }
    if (!this.isCurrent(agent) || agent.session !== session) return "not_running";
    if (delivered.landed === "queued" && session.withdraw) {
      const withdrawn = await session.withdraw(inputId).catch(() => null);
      if (withdrawn?.kind === "accepted") {
        if (this.isCurrent(agent) && agent.session === session && agent.turnEnds === turnEndsBefore) {
          agent.activeTurnFailedTurnTargets = prevTurnTargets;
          agent.carriedSupersededFailedTurnTargets = prevCarriedTargets;
          agent.carriedManualRetryTargets = prevCarriedManualRetry;
        }
        return "send_failed";
      }
      if (!this.isCurrent(agent) || agent.session !== session) return "not_running";
    }
    if (delivered.landed === "rejected" && delivered.code === "error" && interjectionEchoed(session, inputId)) {
      delivered = { landed: "steered" };
    }
    if (delivered.landed === "steered") {
      this.clearZeroProgressTransientRewake(agent, "manual_retry");
      if (agent.turnEnds === turnEndsBefore) agent.currentTurnHasManualRetry = true;
      this.emitRetryTurnStartedAck(agent, frame.turnId);
      return "steered";
    }
    if (delivered.landed === "prompted") {
      this.clearZeroProgressTransientRewake(agent, "manual_retry");
      if (agent.turnEnds === turnEndsBefore) {
        agent.currentTurnIsAutoRewake = false;
        agent.currentTurnHasManualRetry = true;
        agent.currentTurnInputText = null;
        agent.activeTurnFailedTurnTargets = mergeFailedTurnTargets(prevCarriedTargets, frame.targets);
        agent.lastFailure = null;
      }
      this.emitRetryTurnStartedAck(agent, frame.turnId);
      return "started";
    }
    if (delivered.landed === "queued") {
      this.clearZeroProgressTransientRewake(agent, "manual_retry");
      if (agent.turnEnds === turnEndsBefore) {
        agent.activeTurnFailedTurnTargets = prevTurnTargets;
        agent.carriedSupersededFailedTurnTargets = mergeFailedTurnTargets(prevCarriedTargets, frame.targets);
        agent.carriedManualRetryTargets = true;
      }
      this.emitRetryTurnStartedAck(agent, frame.turnId);
      return "steered";
    }
    if (agent.turnEnds === turnEndsBefore) {
      agent.activeTurnFailedTurnTargets = prevTurnTargets;
      agent.carriedSupersededFailedTurnTargets = prevCarriedTargets;
      agent.carriedManualRetryTargets = prevCarriedManualRetry;
    }
    return "send_failed";
  }

  /**
   * #proj-runtime:#139: handle `agent:retry_turn` on an OAR-hosted agent.
   * When busy, merges `frame.targets` and delivers the retry prompt as a busy steer,
   * acking `agent:retry_turn_started` only if accepted. When idle, bypasses error backoff.
   */
  async retryFailedTurn(agentId: string, frame: AgentRetryTurnFrame): Promise<AgentFailedTurnRetryOutcome> {
    const agent = this.agents.get(agentId);
    if (!agent || agent.stopping) return "not_running";
    if (!agent.committed || !agent.session) {
      agent.pendingFailedTurnRetry = frame;
      return "queued_until_ready";
    }
    const session = agent.session;
    if (this.serverFeaturesStopWindow.cancel(agentId, session)) {
      // A Retry inside a server features stop window: never a turn on the old
      // prompt. The idle session ends now (as it would have at the answer) and
      // the agent's next start, on the new features, is the Server's.
      this.reconcile(agent, "delivery_arrived");
      if (agent.stopping || !this.isCurrent(agent)) return "not_running";
    }
    const prompt = buildFailedTurnRetryPrompt(frame);
    if (agent.turnOpen || agent.nativeRunOpen || agent.flushing || session.status().value.kind !== "idle") {
      return await this.steerBusyFailedTurnRetry(agent, session, frame, prompt);
    }
    this.clearZeroProgressTransientRewake(agent, "manual_retry");
    this.clearProviderLimitWait(agent);
    const limitKey = providerLimitCredentialKey(agentId, this.agentConfig(agent));
    if (providerLimitCredentialKeyKind(limitKey) === "agent") {
      this.providerLimits.delete(limitKey);
    }
    const turnEndsBefore = agent.turnEnds;
    const prevTurnTargets = agent.activeTurnFailedTurnTargets;
    const prevCarriedTargets = agent.carriedSupersededFailedTurnTargets;
    const prevCarriedManualRetry = agent.carriedManualRetryTargets;
    agent.flushing = true;
    agent.currentTurnIsAutoRewake = false;
    agent.currentTurnInputText = null;
    agent.activeTurnFailedTurnTargets = mergeFailedTurnTargets(prevCarriedTargets, frame.targets);
    agent.carriedSupersededFailedTurnTargets = [];
    agent.carriedManualRetryTargets = false;
    agent.lastFailure = null;
    agent.nextTurn = this.turnStartFor("stdin-idle-delivery", [], new Map(), { trigger_kind: "other" });
    try {
      const outcome = await session.prompt(prompt, { origin: DELIVERY_ORIGIN });
      if (!this.isCurrent(agent) || agent.session !== session) return "not_running";
      if (outcome.kind === "accepted") {
        if (agent.turnEnds === turnEndsBefore) {
          agent.currentTurnHasManualRetry = true;
          if (!agent.lastFailure) {
            this.publish(agent, "working", "Retrying failed turn…", "model_request_started");
          }
        }
        this.emitRetryTurnStartedAck(agent, frame.turnId);
        return "started";
      }
      if (agent.turnEnds === turnEndsBefore) {
        agent.activeTurnFailedTurnTargets = prevTurnTargets;
        agent.carriedSupersededFailedTurnTargets = prevCarriedTargets;
        agent.carriedManualRetryTargets = prevCarriedManualRetry;
        agent.nextTurn = null;
      }
      if (outcome.code === "busy") {
        return await this.steerBusyFailedTurnRetry(agent, session, frame, prompt);
      }
      return "send_failed";
    } catch {
      if (this.isCurrent(agent) && agent.session === session && agent.turnEnds === turnEndsBefore) {
        agent.activeTurnFailedTurnTargets = prevTurnTargets;
        agent.carriedSupersededFailedTurnTargets = prevCarriedTargets;
        agent.carriedManualRetryTargets = prevCarriedManualRetry;
        agent.nextTurn = null;
      }
      return "send_failed";
    } finally {
      agent.flushing = false;
      if (this.isCurrent(agent) && agent.session === session && !agent.stopping && agent.pending.length > 0) {
        void this.flushPending(agent, session);
      }
    }
  }

  /**
   * Real model output (text, a tool call) from a turn that started at or
   * after the credential's limit was recorded: the account serves again, so
   * the limit ends for every agent on the credential, on both hosts. Output
   * from a turn already running when the limit was recorded proves nothing.
   */
  private releaseProviderLimitOnModelOutput(agent: HostedAgent, eventKind: string): void {
    this.releaseCredentialInvalidOnModelOutput(agent, eventKind);
    const turnStartedAtMs = agent.turnStartedAtMs;
    if (turnStartedAtMs === null || !this.providerLimits.hasAny()) return;
    const key = this.credentialKey(agent);
    const ownKey = ownProviderLimitCredentialKey(agent.agentId);
    const keys = ownKey !== key ? [key, ownKey] : [key];
    const pool = this.providerLimitPool(agent);
    const now = this.now();
    for (const releaseKey of keys) {
      const keyKind = providerLimitCredentialKeyKind(releaseKey);
      const released = this.providerLimits.releaseMatching(
        releaseKey,
        "model_output",
        { host: "oar", agentId: agent.agentId },
        (record) => providerLimitModelOutputReleasesRecord(record, { agentId: agent.agentId, pool: releaseKey === key ? pool : undefined, turnStartedAtMs, keyKind }),
        now,
      );
      for (const record of released) {
        this.deps.recordEvent("daemon.agent.runtime_error_delivery_backoff.reset", {
          agentId: agent.agentId,
          runtime: agent.runtimeId,
          launchId: agent.launchId ?? undefined,
          reason: record.reason,
          attempts: record.attempts,
          reset_source: eventKind,
          credential_key_kind: keyKind,
          provider_limit_cleared: true,
          release_cause: "model_output",
          host: "oar",
        });
      }
    }
  }

  /**
   * Reconciler step 4a: model output from a turn started after the
   * credential was recorded invalid: it evidently works (for this model), so
   * it is valid again for every agent on it, on both hosts.
   */
  private releaseCredentialInvalidOnModelOutput(agent: HostedAgent, eventKind: string): void {
    const turnStartedAtMs = agent.turnStartedAtMs;
    if (turnStartedAtMs === null || !this.providerLimits.hasAnyInvalid()) return;
    const key = this.credentialKey(agent);
    const model = this.agentConfig(agent).model;
    const released = this.providerLimits.releaseInvalid(key, "model_output", { host: "oar", agentId: agent.agentId },
      (record) => credentialInvalidAppliesToModel(record, model) && turnStartedAtMs > record.recordedAtMs, turnStartedAtMs);
    if (released.length === 0) return;
    this.deps.recordEvent("daemon.agent.credential_invalid.cleared", {
      agentId: agent.agentId,
      runtime: agent.runtimeId,
      launchId: agent.launchId ?? undefined,
      reset_source: eventKind,
      release_cause: "model_output",
      credential_invalid_reason: released.map((each) => each.invalidReason).join(","),
      credential_key_kind: providerLimitCredentialKeyKind(key),
      host: "oar",
    });
  }

  /**
   * Reconciler step 4a & #proj-runtime:#139: the agent now runs `config`:
   * - If its own credential config changed (`agentCredentialFingerprint` differs
   *   from the rejected record's fingerprint on `agent:<id>`), release the stale
   *   invalid-credential hold (`credentials_changed`).
   * - A `user_model_access` record about another model on its own credential no
   *   longer applies (`model_changed`).
   */
  private releaseCredentialInvalidForModelChange(agentId: string, config: AgentConfig): void {
    if (!this.providerLimits.hasAnyInvalid()) return;
    const agentKey = ownProviderLimitCredentialKey(agentId);
    if (!this.providerLimits.hasInvalid(agentKey)) return;
    const nextFingerprint = agentCredentialFingerprint(config);
    this.providerLimits.releaseInvalid(
      agentKey,
      "credentials_changed",
      { host: "oar", agentId },
      (record) => record.credentialFingerprint !== undefined && record.credentialFingerprint !== nextFingerprint,
    );
    if (providerLimitCredentialKey(agentId, config) === agentKey) {
      this.providerLimits.releaseInvalid(
        agentKey,
        "model_changed",
        { host: "oar", agentId },
        (record) => record.invalidReason === "user_model_access" && !credentialInvalidAppliesToModel(record, config.model),
      );
    }
  }

  /**
   * #proj-runtime:#139 (Tenny): when a non-transient message cannot start
   * processing because of an active `credential_invalid` hold, emit
   * `agent:turn_failed` immediately without waiting for the trial timer.
   */
  private emitFailedTurnForCredentialInvalidHold(
    agent: HostedAgent,
    invalid: CredentialInvalidRecord,
    messages: readonly AgentMessage[],
  ): void {
    const targets = extractFailedTurnTargets(messages);
    if (targets.length === 0) return;
    const runtimeId = agent.runtimeId;
    const config = this.agentConfig(agent);
    const rawMessage = invalid.code === "verification_required"
      ? CREDENTIAL_PROBLEM_MESSAGES.verification_required
      : invalid.invalidReason === "billing"
        ? formatRuntimeBillingExhaustedMessage(runtimeId)
        : invalid.invalidReason === "user_model_access"
          ? formatRuntimePlanAccessMessage(runtimeId, config.model)
          : formatRuntimeLoginRequiredMessage(runtimeId, config.model);
    this.emitFailedTurnNoticeIfEnabled(agent, {
      targets,
      partialOutput: false,
      error: {
        errorClass: failureClassForCredentialInvalidReason(invalid.invalidReason),
        rawMessage,
        providerLimitKind: null,
        providerLimitUntilMs: null,
        credentialInvalid: invalid.invalidReason === "user_reauth",
      },
      interrupted: false,
    });
  }

  /**
   * task #379, as on the legacy host: an explicit stop (and so a manual
   * restart) is a human "try again". The limit on the agent's credential
   * ends, for every agent on a shared sign-in too, on both hosts; if the
   * account is still limited, the next request records it again.
   */
  private releaseProviderLimitForExplicitStop(agent: HostedAgent, resetSource: "explicit_stop" | "silent_stop" = "explicit_stop"): void {
    // A silent stop (a host move, a spec hand-back) ends only the agent's own credential's hold, never a machine login's.
    // A person's stop also ends what its Workers on other runtimes recorded on keys of their own (Worker v1 step 2,
    // `agent:<id>:worker:<runtime>`): the manual Retry, as for its own; otherwise those records run out on their own.
    const keys = new Set<ProviderLimitCredentialKey>([
      ownProviderLimitCredentialKey(agent.agentId),
      ...(resetSource === "silent_stop" ? [] : [this.credentialKey(agent), ...this.providerLimits.workerKeysOf(agent.agentId)]),
    ]);
    // Reconciler step 4a, Q4: the manual Retry of an invalid credential.
    if (this.providerLimits.hasAnyInvalid()) {
      for (const key of keys) {
        const released = this.providerLimits.releaseInvalid(key, "explicit_stop", { host: "oar", agentId: agent.agentId });
        if (released.length === 0) continue;
        this.deps.recordEvent("daemon.agent.credential_invalid.cleared", {
          agentId: agent.agentId,
          runtime: agent.runtimeId,
          launchId: agent.launchId ?? undefined,
          reset_source: resetSource,
          release_cause: "explicit_stop",
          credential_invalid_reason: released.map((each) => each.invalidReason).join(","),
          credential_key_kind: providerLimitCredentialKeyKind(key),
          host: "oar",
        });
      }
    }
    if (!this.providerLimits.hasAny()) return;
    const pool = this.providerLimitPool(agent);
    for (const key of keys) {
      const released = this.providerLimits.releaseMatching(
        key,
        "explicit_stop",
        { host: "oar", agentId: agent.agentId },
        providerLimitCredentialKeyKind(key) !== "shared" ? () => true : (record) => providerLimitAppliesToPool(record, pool),
        this.now(),
      );
      for (const record of released) {
        this.deps.recordEvent("daemon.agent.runtime_error_delivery_backoff.reset", {
          agentId: agent.agentId,
          runtime: agent.runtimeId,
          launchId: agent.launchId ?? undefined,
          reason: record.reason,
          attempts: record.attempts,
          reset_source: resetSource,
          release_cause: "explicit_stop",
          credential_key_kind: providerLimitCredentialKeyKind(key),
          provider_limit_cleared: true,
          provider_limit_pool: record.pool ?? "default",
          host: "oar",
        });
      }
    }
  }

  /**
   * A server delivery: `true` once the host holds it (custody, as the legacy
   * host acks what it queues). #136: to a server that reads delivery holds
   * (`context.ackOnTake`) it is `custody: false` instead, settled when the
   * runtime takes it (the core acks then), and handed back while the agent's
   * deliveries are held (`heldArrival`).
   */
  deliverMessage(agentId: string, message: AgentMessage, context: AgentDeliveryContext = {}): boolean | Promise<boolean> {
    return this.hold(agentId, message, context, !this.ackOnTakeContext(context));
  }

  /** `custody`: a server delivery, acked on hold; otherwise the result settles when the runtime takes it. */
  private hold(agentId: string, message: AgentMessage, context: AgentDeliveryContext, custody: boolean): boolean | Promise<boolean> {
    const agent = this.agents.get(agentId);
    if (!agent || agent.stopping) {
      context.onRejectedNoProcess?.();
      return false;
    }
    // task #26: held, written ahead of the next input; never a wake.
    if (isServerContextMessage(message)) return this.holdServerContext(agentId, message);
    // A server re-send is one delivery: matched by message id or, for one
    // without (a transient notice), by the server's delivery id.
    const id = message.message_id;
    const { deliveryId } = context;
    const now = this.now();
    const sameDelivery = Boolean(deliveryId && agent.delivered.has(deliveryId, now));
    if (sameDelivery || (id && agent.delivered.has(id, now))) {
      if (context.mentionDelivery && !sameDelivery) {
        // A new mention occurrence of a message the runtime already took: told.
        context.onMentionTransition?.("daemon_received", "accepted");
        context.onMentionTransition?.("daemon_drained", "accepted");
      }
      // The runtime already took it: ack again (the legacy host's
      // `duplicate_drained`), never send it again.
      context.onMentionAck?.();
      return true;
    }
    const held = [...agent.carried, ...agent.pending, ...(agent.trialAwaiting ? [agent.trialAwaiting.delivery] : [])].find((delivery) =>
      (id && delivery.message.message_id === id) || (deliveryId && delivery.contexts.some((each) => each.deliveryId === deliveryId)));
    if (held) {
      if (context.mentionDelivery && !(deliveryId && held.contexts.some((each) => each.deliveryId === deliveryId))) {
        context.onMentionTransition?.("daemon_received", "accepted");
      }
      held.contexts.push(context);
      // The legacy host's `duplicate_pending`: the server stops re-sending.
      if (context.mentionDelivery) context.onMentionTransition?.("daemon_pending", "coalesced");
      // #136: a re-send of one that waits (the server's ack wait ran out): pending again, so it stops re-sending.
      else if (held.pendingSentAtMs !== undefined && this.ackOnTakeContext(context)) context.onPending?.();
      return held.custody ? true : held.settled;
    }
    // #136: the agent's deliveries are held: handed back, or taken as its sign-in's trial.
    if (!custody && this.ackOnTakeContext(context)) {
      this.syncCustodyHold(agent);
      // #107: the first delivery after an expired record is that sign-in's trial.
      if (!this.custodyHolds.has(agentId)) this.beginExpiryProbation(agent);
      if (this.custodyHolds.has(agentId)) return this.heldArrival(agent, message, context);
    }
    if (context.mentionDelivery) context.onMentionTransition?.("daemon_received", "accepted");
    const delivery = this.newDelivery(message, [context], { custody });
    // RFC 070 §6.5: a delivery inside the quiet period keeps the session.
    this.cancelWarmRecycle(agent, { reason: "delivery", senderKind: warmRecycleSenderKind(message.sender_type), triggerKind: String(messageTurnTriggerAttrs([message], now, () => undefined).trigger_kind) });
    this.clearZeroProgressTransientRewake(agent, "incoming_message");
    agent.pending.push(delivery);
    if (!this.isTransient(delivery)) {
      const activeHold = this.deliveryHold(agent);
      if (activeHold?.kind === "credential_invalid") {
        this.emitFailedTurnForCredentialInvalidHold(agent, activeHold.record, [message]);
      }
    }
    if (agent.committed && agent.session) {
      void this.flushPending(agent, agent.session);
      // Reconciler step 9: a delivery held behind a turn makes the session's
      // health a question (stalled with work, `reconcileHealth`); a stall
      // replacement carries it to the next session.
      this.reconcile(agent, "delivery_arrived");
    } else {
      // Held for the launch in progress: the commit hands it over.
      this.reportHeld([delivery]);
    }
    return custody ? true : delivery.settled;
  }

  private newDelivery(message: AgentMessage, contexts: AgentDeliveryContext[], extra: Partial<Pick<Delivery, "custody" | "rawInput" | "firstInput" | "onAccepted" | "turnStart" | "startEventIds" | "focusBodyTooLong" | "trial">> = {}): Delivery {
    let settle!: (accepted: boolean | Promise<boolean>) => void;
    const settled = new Promise<boolean>((resolve) => { settle = resolve; });
    return { message, contexts, custody: false, pendingReported: false, receivedAtMs: this.now(), settled, settle, ...extra };
  }

  /** The last context of a tracked mention: the server's newest re-send, which the transitions answer. */
  private mentionContext(delivery: Delivery): AgentDeliveryContext | undefined {
    return [...delivery.contexts].reverse().find((context) => context.mentionDelivery !== undefined);
  }

  /**
   * Deliveries that wait (for the commit or a turn end): a tracked mention
   * reports `daemon_pending` once, as the legacy host does when it queues
   * one, so the server stops re-sending it while it waits.
   */
  private reportHeld(deliveries: readonly Delivery[]): void {
    this.reportPending(deliveries);
    for (const delivery of deliveries) {
      if (delivery.pendingReported) continue;
      const mention = this.mentionContext(delivery);
      if (!mention) continue;
      delivery.pendingReported = true;
      mention.onMentionTransition?.("daemon_pending", "accepted");
    }
  }

  private pendingServerContext(agentId: string, sessionId: string): { body: string; writtenTo: Set<string> } | null {
    const context = this.heldServerContext.get(agentId);
    return context && !context.writtenTo.has(sessionId) ? context : null;
  }

  private holdServerContext(agentId: string, message: AgentMessage): true {
    const id = message.message_id ?? "server-context";
    const current = this.heldServerContext.get(agentId);
    if (current?.id !== id || current.body !== message.content) this.heldServerContext.set(agentId, { id, body: message.content, writtenTo: new Set() });
    this.deps.recordEvent("daemon.agent.server_context.held", { agentId, context_id: id, host: "oar" });
    return true;
  }

  /** One hand-off at a time; a request during one runs right after it. */
  private async flushPending(agent: HostedAgent, session: Session): Promise<void> {
    if (agent.flushing) {
      agent.flushAgain = true;
      return;
    }
    const held = agent.pending.length > 0;
    agent.flushing = true;
    try {
      do {
        agent.flushAgain = false;
        await this.handOff(agent, session);
      } while (agent.flushAgain && this.isCurrent(agent) && agent.session === session);
    } finally {
      agent.flushing = false;
    }
    // Server features: the held deliveries are gone (taken, or refused for good);
    // or a credential account change detected during handOff now sees flushing=false.
    if (agent.credentialAccountChanged) this.reconcile(agent, "credentials_changed");
    else if (held && agent.pending.length === 0) this.reconcile(agent, "delivery_consumed");
  }

  private isTransient(delivery: Delivery): boolean {
    return delivery.contexts.every((context) => context.transient === true);
  }

  /**
   * Hand held deliveries to the runtime as the legacy host formats them: a
   * transient or pre-rendered input alone; otherwise the run of ordinary
   * messages as rendered thread context and/or an inbox notice. Idle: a new
   * turn; busy: as the launch's `busyDelivery` says (`after_turn`: still
   * held until the turn end).
   */
  private async handOff(agent: HostedAgent, session: Session): Promise<void> {
    if (agent.pending.length === 0 || !this.isCurrent(agent) || agent.session !== session || agent.credentialAccountChanged) return;
    const compaction = agent.turnEndCompaction.inFlight;
    if (compaction) {
      // Held behind the turn-end compaction, as behind a turn; handed over when it settles.
      compaction.heldSinceMs ??= this.now();
      return;
    }
    // #proj-runtime:#66 + #triage:#699: an outside terminal login to another
    // account releases a held provider limit and restarts the stale session.
    if (this.releaseProviderLimitOnAccountChange(agent)) return;
    // #136: a stated hold keeps the host's own inputs (a held first input, a
    // notice) and lets only the sign-in's trial delivery through, alone.
    this.syncCustodyHold(agent);
    let trialOnly = false;
    if (this.custodyActive(agent)) {
      let at = agent.pending.findIndex((delivery) => delivery.trial === agent.agentId);
      // The breaker is due and the start's held first input waits (a server
      // start the gate let through): that input is the trial.
      if (at < 0) at = this.firstInputAsTrial(agent);
      if (at < 0) {
        this.deps.recordEvent("daemon.agent.oar.delivery", {
          agentId: agent.agentId,
          launchId: agent.launchId ?? undefined,
          runtime: agent.runtimeId,
          count: agent.pending.length,
          outcome: "held_for_delivery_hold",
          delivery_hold_reason: this.custodyOf(agent)!.diagnostic.reason,
          credential_key_kind: providerLimitCredentialKeyKind(this.custodyOf(agent)!.key),
        });
        this.reportHeld(agent.pending);
        return;
      }
      if (at > 0) agent.pending.unshift(...agent.pending.splice(at, 1));
      trialOnly = true;
    }
    const hold = trialOnly ? null : this.deliveryHold(agent);
    if (hold) {
      // #proj-raft-computer:#46: held (custody kept) until the credential's
      // limit ends or is released (the wait flushes them), or until its
      // invalid record is released (`onProviderLimitChange`).
      this.deps.recordEvent("daemon.agent.oar.delivery", {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: agent.runtimeId,
        count: agent.pending.length,
        ...this.holdTraceAttrs(hold),
      });
      this.reportHeld(agent.pending);
      if (hold.kind === "provider_limit") {
        this.armProviderLimitWait(agent, hold.record.untilMs);
        this.scheduleQuotaHoldRecheck(agent, { immediateOnDelivery: true });
      }
      return;
    }
    if (this.serverDisconnected || this.reconnectRevalidatingAgents.has(agent.agentId)) {
      this.deps.recordEvent("daemon.agent.oar.delivery", {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: agent.runtimeId,
        count: agent.pending.length,
        outcome: this.serverDisconnected ? "held_disconnected" : "held_reconnect_revalidating",
      });
      this.reportHeld(agent.pending);
      return;
    }
    if (this.drain.holds(agent.agentId)) {
      // Reconciler step 13: held (custody kept) until the drain ends (`releaseDrainHeld`).
      this.deps.recordEvent("daemon.agent.oar.delivery", {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: agent.runtimeId,
        count: agent.pending.length,
        outcome: "held_for_drain",
      });
      this.reportHeld(agent.pending);
      return;
    }
    // A delivery inside a server features stop window: the agent starts
    // again on the new features with it, never a turn on the old prompt.
    if (this.serverFeaturesStopWindow.holds(agent.agentId, session) && this.restartForServerFeatures(agent, session)) return;
    // Complete any deprecated runtime-profile migration deliveries up front as no-ops.
    while (agent.pending.length > 0 && agent.pending[0]!.rawInput === undefined && runtimeProfileNotificationFromMessage(agent.pending[0]!.message)?.kind === "migration") {
      const migrationDelivery = agent.pending.shift()!;
      const notification = runtimeProfileNotificationFromMessage(migrationDelivery.message)!;
      this.completeDeprecatedRuntimeProfileMigration(agent.agentId, notification.key, agent.launchId, migrationDelivery.message.traceparent, "runtime_profile_message");
      this.accept(agent, migrationDelivery);
    }
    if (agent.pending.length === 0) return;
    const first = agent.pending[0]!;
    const isSingle = (delivery: Delivery) =>
      delivery.rawInput !== undefined
      || this.isTransient(delivery)
      || runtimeProfileNotificationFromMessage(delivery.message) !== null;
    const single = isSingle(first);
    const boundary = agent.pending.findIndex(isSingle);
    const deliveries = single || trialOnly || agent.deliverSingly > 0 ? [first] : agent.pending.slice(0, boundary === -1 ? agent.pending.length : boundary);
    const messages = deliveries.map((delivery) => delivery.message);
    let input: AxSurfaceText | string;
    const previewMessageIds = new Set<string>();
    let rendered: AgentMessage[] = [];
    let focused: AgentMessage[] = [];
    let focusedRows: FocusedBodySelection<AgentMessage>["rows"] = [];
    let bodies: AgentMessage[] = [];
    let noticeMessages: AgentMessage[] = [];
    if (first.rawInput !== undefined) {
      input = first.rawInput;
    } else if (single) {
      const controlPrompt = !this.isTransient(first) && runtimeProfileNotificationFromMessage(first.message)
        ? formatRuntimeProfileControlPrompt([first.message])
        : null;
      input = controlPrompt ?? formatSystemNoticeRuntimeInput(first.message, agent.driver);
    } else {
      const projection = this.projector(agent.agentId)(messages);
      rendered = projection.renderedContextMessages;
      // Focus: the messages the Server tagged `focused` are written in full
      // too. With none (always, unless the agent's features have `agentFocus`)
      // the bodies are the thread-context ones and the input is as before.
      // The focused messages a size limit lists as rows instead are handled as unfocused ones.
      const selection = this.focusSelection(agent, deliveries, rendered);
      focused = selection.bodies;
      focusedRows = selection.rows;
      const bodySet = new Set([...rendered, ...focused]);
      /** The messages written in full, in delivery order. */
      bodies = focused.length > 0 ? messages.filter((message) => bodySet.has(message)) : rendered;
      /** What is printed for them: a thread context only where the projection chose to show it. */
      const bodyInputs = focused.length > 0
        ? messages.flatMap((message, index) => (bodySet.has(message) ? [projection.messages[index]!] : []))
        : rendered;
      // Left out by message, not by conversation: an unfocused message of a focused conversation is still listed.
      noticeMessages = messages.filter((message) => !bodySet.has(message));
      // The Server's latest `server:features` answer, else the start's config.
      const inboxOptions = { ...inboxUpdateRenderOptions(agent.serverFeatures ?? agent.request.config, this.now()), previewMessageIds };
      input = bodies.length > 0
        ? formatConcreteMessagesRuntimeInput(
          bodyInputs,
          agent.driver,
          noticeMessages.length > 0 ? formatInboxUpdateRuntimeInput(noticeMessages, agent.driver, noticeMessages.length, inboxOptions) : undefined,
          focused.length > 0 ? { focus: true } : undefined,
        )
        : formatInboxUpdateRuntimeInput(messages, agent.driver, messages.length, inboxOptions);
    }
    // Task #triage:#399: an inbox notice with no body (no rendered thread context, no focused message).
    const pureNotice = first.rawInput === undefined && !single && bodies.length === 0;
    // Set when it goes past an outstanding notice: how many notices that one held.
    let breakthroughHeld: number | null = null;
    const serverContext = this.pendingServerContext(agent.agentId, session.id);
    // Worker v1 step 2: a change to the runtimes its Workers may use, said once, ahead of this input.
    const workerRuntimesNotice = this.workerRuntimesNotices.get(agent.agentId) ?? null;
    // Sage: in the bracketed form Raft's own notes take (`[Raft …: …]`), through the held server context's prefix.
    const text = `${workerRuntimesNotice ? formatServerContextPrefix(`[Raft Worker runtimes: ${workerRuntimesNotice.text}]`) : ""}${serverContext ? `${formatServerContextPrefix(serverContext.body)}${input}` : String(input)}`;
    const deliveryPlan = planOarDelivery(agent.launch, session);
    const { idle, steers, promptFirst } = deliveryPlan;
    // #proj-raft-computer:#183 step 3: a new turn's prompt leads with the open-tool-cap line; a steer into a running turn does not.
    const openToolCapNotice = (idle || promptFirst) ? (this.openToolCapNotices.get(agent.agentId) ?? null) : null;
    const promptText = openToolCapNotice ? `${openToolCapNotice}${text}` : text;
    const trace = (outcome: string, code?: RejectionCode, reason?: string | null, failure?: FailureClass) => this.deps.recordEvent("daemon.agent.oar.delivery", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      count: deliveries.length,
      outcome,
      rendered_thread_context: rendered.length,
      // The rows a size limit made are counted once, on the outcome where the
      // runtime took the write: a held or refused batch is offered again.
      ...focusedBodyTraceAttrs(focused, outcome === "prompted" || outcome === "steered" || outcome === "queued" ? focusedRows : []),
      ...(code ? { code } : {}),
      // The runtime's refusal as its class, fingerprint, and scrubbed/bounded excerpt (same redaction as daemon.runtime.error).
      ...(code ? refusalEventAttrs(reason) : {}),
      // OAR's class of a refusal (`input_too_large`), where it gives one.
      ...(failure ? { oar_failure: failure } : {}),
      ...(breakthroughHeld !== null ? { notice_hold_breakthrough: true, held_count: breakthroughHeld } : {}),
    }, code ? "error" : "ok");
    if (deliveryPlan.action === "busy_hold") {
      // `after_turn`: held here until the turn end flushes it as a new turn.
      // Never OAR's queue: grok's is held in this process only
      // (`queue.durable: false`), where the host can neither see nor
      // deduplicate it.
      trace("held_until_turn_end");
      this.reportHeld(agent.pending);
      return;
    }
    const steerHeld = deliveryPlan.action === "busy_steer" ? this.steerHeldReason(agent) : null;
    if (steerHeld) {
      // Not into a compacting (or reviewing) turn, nor again after it refused
      // this turn's steers: the next tool start, compaction end or the turn
      // end hands it over.
      trace(steerHeld);
      this.reportHeld(agent.pending);
      return;
    }
    if (deliveryPlan.action === "busy_steer" && pureNotice) {
      if (this.holdNotice(agent, session, deliveries)) return;
      breakthroughHeld = this.breakthroughHeldCount(agent, session);
    }
    // Focus: a batch with a focused body does not wait behind an outstanding
    // notice, whatever kind of message it is; it tells what was held with it.
    if (deliveryPlan.action === "busy_steer" && focused.length > 0) breakthroughHeld = this.breakthroughHeldCount(agent, session);
    // The span of the turn this input starts (its `turn_started`): only an
    // idle session's; a steer into the running turn starts none.
    if (idle || promptFirst) agent.nextTurn = first.turnStart ?? this.turnStartFor("stdin-idle-delivery", messages, new Map(deliveries.map((delivery) => [delivery.message, delivery])));
    // Idle: a prompt, rejected `busy` if a turn started meanwhile (then held
    // like a busy delivery), never a steer into it.
    const inputId = randomUUID();
    // Focus: what the turn showed before the write (`InputTaken`).
    const turnEndsBefore = agent.turnEnds;
    const turnOutputBefore = this.turnOutputCount(agent);
    const turnOpenBefore = !idle || agent.turnOpen;
    const turnStartsBefore = agent.turnStarts;
    // Capture turn input state before awaiting session.prompt so a fast-failing
    // adapter emitting turn_ended before prompt settles sees the right input
    // and never has its newly scheduled rewake overwritten or cancelled.
    const prevTurnIsAutoRewake = agent.currentTurnIsAutoRewake;
    const prevTurnHasManualRetry = agent.currentTurnHasManualRetry;
    const prevTurnInputText = agent.currentTurnInputText;
    const prevTurnTargets = agent.activeTurnFailedTurnTargets;
    const incomingTargets = first.rawInput === undefined ? extractFailedTurnTargets(messages) : [];
    let prevCarriedTargets = agent.carriedSupersededFailedTurnTargets;
    const prevCarriedManualRetry = agent.carriedManualRetryTargets;
    if (idle || promptFirst) {
      this.clearZeroProgressTransientRewake(agent, "new_prompt");
      prevCarriedTargets = agent.carriedSupersededFailedTurnTargets;
      agent.currentTurnIsAutoRewake = false;
      agent.currentTurnHasManualRetry = prevCarriedManualRetry;
      agent.currentTurnInputText = first.firstInput || first.rawInput !== undefined ? null : String(input);
      const mergedTargets = mergeFailedTurnTargets(prevCarriedTargets, incomingTargets);
      agent.carriedSupersededFailedTurnTargets = [];
      agent.carriedManualRetryTargets = false;
      if (mergedTargets.length > 0) {
        agent.activeTurnFailedTurnTargets = mergedTargets;
      }
    }
    // Whether this input went through OAR's `deliver` (a steer, or a prompt it chose), never a plain prompt.
    let viaDeliver = steers && !promptFirst;
    // Focus: set when the prompt was rejected as busy and the input went as a busy delivery (`InputTaken`).
    let afterBusyPrompt = false;
    const statusBeforeDeliver = session.status().value;
    let progressBeforeSteer = statusBeforeDeliver.kind === "running"
      ? this.turnProgressAtMs(agent, statusBeforeDeliver)
      : null;
    let delivered: { landed: "prompted" | "steered" | "queued" } | { landed: "rejected"; code: RejectionCode; reason: string; failure?: FailureClass } = viaDeliver
      ? await session.deliver(text, { when: "now", origin: DELIVERY_ORIGIN, inputId })
      : await session.prompt(promptText, { origin: DELIVERY_ORIGIN }).then((outcome) => (outcome.kind === "accepted"
        ? { landed: "prompted" as const }
        : { landed: "rejected" as const, code: outcome.code, reason: outcome.reason, ...(outcome.failure ? { failure: outcome.failure } : {}) }));
    // Ended meanwhile: the release already dropped these deliveries (still
    // pending while the input was in flight) and reported their app events,
    // though the runtime may have taken it. Accepted: one duplicate "late"
    // wake at the next start, never a lost event.
    if (!this.isCurrent(agent) || agent.session !== session) return;
    if (promptFirst && delivered.landed === "rejected" && delivered.code === "busy") {
      // A turn runs: a busy delivery, steered where the session can steer
      // (the same path, the #15041 withdraw of a `queued` landing included),
      // else held for the turn end.
      agent.nextTurn = null;
      if (agent.turnEnds === turnEndsBefore) {
        agent.currentTurnIsAutoRewake = prevTurnIsAutoRewake;
        agent.currentTurnHasManualRetry = prevTurnHasManualRetry;
        agent.currentTurnInputText = prevTurnInputText;
        agent.activeTurnFailedTurnTargets = prevTurnTargets;
        agent.carriedSupersededFailedTurnTargets = prevCarriedTargets;
        agent.carriedManualRetryTargets = prevCarriedManualRetry;
      }
      const held = planOarBusyFallback(agent.launch, session) === "steer" ? this.steerHeldReason(agent) : "held_until_turn_end";
      if (held) {
        trace(held);
        this.reportHeld(agent.pending);
        return;
      }
      if (pureNotice) {
        if (this.holdNotice(agent, session, deliveries)) return;
        breakthroughHeld = this.breakthroughHeldCount(agent, session);
      }
      if (focused.length > 0) breakthroughHeld = this.breakthroughHeldCount(agent, session);
      if (this.serverDisconnected || this.reconnectRevalidatingAgents.has(agent.agentId)) {
        this.reportHeld(deliveries);
        return;
      }
      const statusBeforeFallbackSteer = session.status().value;
      progressBeforeSteer = statusBeforeFallbackSteer.kind === "running"
        ? this.turnProgressAtMs(agent, statusBeforeFallbackSteer)
        : progressBeforeSteer;
      viaDeliver = true;
      afterBusyPrompt = true;
      delivered = await session.deliver(text, { when: "now", origin: DELIVERY_ORIGIN, inputId });
      if (!this.isCurrent(agent) || agent.session !== session) return;
    }
    // OAR 0.105+ queues a steer that finds no turn to join while the status
    // still shows that turn running (a turn whose abort is pending, a reply the
    // runtime started on its own) instead of refusing it `no_active_turn`. That
    // queue is in memory and out of this host's sight: the input would run as a
    // turn Raft never prompted, or be lost with the process after its ack. Take
    // it back and hold it as before; only an input OAR will not give back stays
    // with OAR as delivered.
    if (viaDeliver && delivered.landed === "queued" && session.withdraw) {
      const withdrawn = await session.withdraw(inputId).catch(() => null);
      if (withdrawn?.kind === "accepted") delivered = { landed: "rejected", code: "no_active_turn", reason: "queued by OAR; withdrawn and held" };
      if (!this.isCurrent(agent) || agent.session !== session) return;
    }
    // An `error` steer (e.g. OAR's 15 s deadline on grok's `_x.ai/interject`)
    // may have landed anyway: grok echoes an accepted interjection at once as
    // `_x.ai/session/interjection` carrying our inputId (Cindy, #oar-raft:#4).
    // With that echo it is delivered; resending would show it to the model twice.
    if (delivered.landed === "rejected" && delivered.code === "error" && viaDeliver && interjectionEchoed(session, inputId)) {
      delivered = { landed: "steered" };
    }
    // A refusal (or a steer after all) started no turn of its own.
    if ((idle || promptFirst) && delivered.landed !== "prompted") {
      agent.nextTurn = null;
      if (agent.turnEnds === turnEndsBefore) {
        agent.currentTurnIsAutoRewake = prevTurnIsAutoRewake;
        agent.currentTurnHasManualRetry = prevTurnHasManualRetry;
        agent.currentTurnInputText = prevTurnInputText;
        agent.activeTurnFailedTurnTargets = prevTurnTargets;
        agent.carriedSupersededFailedTurnTargets = prevCarriedTargets;
        agent.carriedManualRetryTargets = prevCarriedManualRetry;
      }
    }
    const code: RejectionCode | null = delivered.landed === "rejected" ? delivered.code : null;
    const refusalReason = delivered.landed === "rejected" ? delivered.reason : null;
    trace(delivered.landed, code ?? undefined, refusalReason, delivered.landed === "rejected" ? delivered.failure : undefined);
    if (code === "busy" || code === "no_active_turn") {
      // Still held; the next turn end flushes it.
      this.reportHeld(deliveries);
      return;
    }
    if (code === "runtime_exited" || code === "disposed") {
      // Reconciler step 10b: the runtime is gone; its exit (`onExited`)
      // decides what becomes of them (the restart takes them, or the release
      // drops them), never this refusal.
      this.reportHeld(deliveries);
      return;
    }
    // Busy when it went in, or a turn opened while it did (a codex goal
    // continuation): a refusal then came from a steer.
    // An `error` steer with no echo (above): not delivered as far as the
    // runtime shows, so it is held like a refused steer and tried again, not
    // refused (handed back to be delivered again on the next start).
    if ((code === "runtime_refused" || code === "error") && viaDeliver && (!idle || session.status().value.kind !== "idle")) {
      // A steer the runtime refused (codex: "not steerable", e.g. mid-review)
      // is not a refusal of the message: it waits for the next tool start,
      // then for the turn end (the legacy host's
      // restoreRuntimeDeliveryAfterAsyncRejection).
      agent.steerHold.refusals += 1;
      this.reportHeld(deliveries);
      return;
    }
    if (code === "session_not_found") {
      // OAR 0.97 (#726): the runtime process no longer has this session
      // (codex `thread not found`); no later control on it can succeed. Its
      // native conversation may still resume, so this takes the idle-refusal
      // path: the deliveries stay held, the session ends and the agent starts
      // again on it once; a second time hands the agent to the Server.
      this.recoverIdleRefusal(agent, session, refusalReason ?? "session_not_found");
      return;
    }
    if (code === "runtime_refused") {
      // An idle session refused a prompt (codex: `turn/start` failed). Not a
      // refusal of the message: handing it back only has it offered again and
      // refused again, every few seconds, for as long as the session lives.
      this.recoverIdleRefusal(agent, session, refusalReason ?? "");
      return;
    }
    // OAR refused the input before sending it: longer than the runtime takes
    // at once (Antigravity's bound). Decided by OAR's `failure`, never its
    // code (`unsupported`) or its reason.
    const tooLong = delivered.landed === "rejected" && delivered.failure === "input_too_large";
    if (tooLong && deliveries.length > 1) {
      // Several held messages made it too long: still held, one at a time.
      agent.deliverSingly = deliveries.length;
      agent.flushAgain = true;
      return;
    }
    if (tooLong && focused.includes(first.message) && !rendered.includes(first.message)) {
      // Focus: one message, in full only because of its tag, is too long for
      // one input. Without the tag it would have been a notice row, which
      // fits: offered once more as that, never refused for the tag.
      first.focusBodyTooLong = true;
      agent.flushAgain = true;
      return;
    }
    agent.pending = agent.pending.filter((delivery) => !deliveries.includes(delivery));
    if (agent.deliverSingly > 0) agent.deliverSingly -= 1;
    if (code) {
      for (const delivery of deliveries) this.refuse(delivery, code);
      // Their app events have no catch-up. Unless the input itself is one the
      // runtime can never take (too long, or `unsupported`), the refusal may
      // be passing (a transport `error`, `aborted`, `session_released`,
      // `not_queued`): the next start sends them again.
      if (!tooLong && code !== "unsupported") {
        this.reportDroppedAppEvents(agent.agentId, agent.launchId, `refused_${code}`, deliveries.flatMap((delivery) => this.droppedAppEventIds(delivery)));
      }
      if (tooLong) {
        this.publishMessageTooLarge(agent);
        // The messages after it were never offered.
        if (agent.pending.length > 0) agent.flushAgain = true;
      }
      return;
    }
    // Only a prompt an idle session took as a new turn shows the runtime takes
    // input again; a steer into a running turn does not (a session that keeps
    // refusing new turns could otherwise restart once per burst of messages).
    if (delivered.landed === "prompted" || delivered.landed === "steered") {
      reportInboxPreviews(agent.agentId, previewMessageIds, frame => this.deps.sendToServer(frame));
      this.recordWholeNoticePreviewsSeen(agent, noticeMessages);
    }
    if (delivered.landed === "prompted") {
      this.idleRefusalReopens.delete(agent.agentId);
      if (openToolCapNotice && this.openToolCapNotices.get(agent.agentId) === openToolCapNotice) {
        this.openToolCapNotices.delete(agent.agentId);
      }
    }
    // Task #triage:#399: this notice is now the outstanding one (only one the
    // runtime took; Codex only, so no other runtime ever holds one).
    if (pureNotice && isNoticeHoldEnabled() && noticeHoldAppliesTo(agent.runtimeId)) agent.noticeHold.arm(session.id);
    // Focus: a write with a focused body arms no hold, and what an outstanding
    // notice held went with it (the same batch), so that count is settled.
    if (breakthroughHeld !== null && focused.length > 0) agent.noticeHold.settleSuppressed();
    serverContext?.writtenTo.add(session.id);
    // Told: gone, unless it changed again while this input was on its way (then the new one goes next).
    if (workerRuntimesNotice && this.workerRuntimesNotices.get(agent.agentId) === workerRuntimesNotice) this.workerRuntimesNotices.delete(agent.agentId);
    this.noteRendered(agent.agentId, rendered);
    this.recordRenderedThreadJoinContextReceipts(agent, rendered);
    const nonFocusedBodies = bodies.filter((message) => !focused.includes(message));
    if (nonFocusedBodies.length > 0) {
      agent.visibleDelivery.recordConsumed(agent.agentId, {
        messages: nonFocusedBodies,
        source: "stdin_thread_context_delivery",
        contextId: this.freshnessContext(agent)?.contextId,
      });
    }
    const thirdPartyEventIds = thirdPartyEventIdsFromEvents(bodies);
    if (thirdPartyEventIds.length > 0) reportThirdPartyEventsDelivered(agent.agentId, thirdPartyEventIds);
    // Every refusal returned above (`code`).
    if (delivered.landed === "rejected") return;
    const taken: InputTaken = { landed: delivered.landed, turnEndsBefore, turnOutputBefore, turnOpenBefore, turnStartsBefore, afterBusyPrompt };
    if (delivered.landed === "steered") {
      // Only into the turn it was steered into: one that ended meanwhile (and any turn after it) did not take it.
      if (agent.turnStarts === turnStartsBefore) {
        agent.turnTrace.noteSteered(messages);
        // #proj-runtime:#162: an accepted steer bumps OAR's `status.lastEventAt`
        // without real model/tool progress; freeze the stall clock at the
        // pre-steer progress time until real output arrives.
        if (!agent.nonProgressEventSinceProgress && progressBeforeSteer !== null) {
          agent.lastTurnProgressAtMs = progressBeforeSteer;
        }
        agent.nonProgressEventSinceProgress = true;
      }
      const steerTargets = mergeFailedTurnTargets(agent.carriedSupersededFailedTurnTargets, incomingTargets);
      agent.carriedSupersededFailedTurnTargets = [];
      if (agent.carriedManualRetryTargets) {
        agent.currentTurnHasManualRetry = true;
        agent.carriedManualRetryTargets = false;
      }
      if (steerTargets.length > 0) {
        agent.activeTurnFailedTurnTargets = mergeFailedTurnTargets(agent.activeTurnFailedTurnTargets, steerTargets);
      }
    }
    for (const delivery of deliveries) this.accept(agent, delivery, taken);
    this.noteFocusedBodiesTaken(agent, session, focused, deliveries, inputId, taken);
    if (bodies.length > 0) this.deps.onMessagesShownWhole?.(agent.agentId, bodies);
    if (first.rawInput === undefined) this.ackInjectedRuntimeProfileMessages(agent, messages);
    const ordinary = first.rawInput === undefined ? messages.filter((message) => !runtimeProfileNotificationFromMessage(message)) : [];
    if (ordinary.length > 0) this.publishMessageReceived(agent, ordinary, delivered.landed === "prompted");
    // More may have arrived while this input was in flight.
    if (agent.pending.length > 0) {
      const deferredNotice = agent.deferredZeroProgressTransientRewake?.pendingFailedTurnNotice;
      if (deferredNotice && deferredNotice.targets.length > 0) {
        agent.carriedSupersededFailedTurnTargets = mergeFailedTurnTargets(
          agent.carriedSupersededFailedTurnTargets,
          deferredNotice.targets,
        );
      }
      agent.deferredZeroProgressTransientRewake = null;
      agent.flushAgain = true;
    } else if (agent.deferredZeroProgressTransientRewake) {
      const deferred = agent.deferredZeroProgressTransientRewake;
      agent.deferredZeroProgressTransientRewake = null;
      let scheduled = false;
      if (
        (agent.serverFeatures ?? agent.request.config).transientFailureAutoRewake === true
        && delivered.landed === "prompted"
        && !agent.turnOpen
        && !agent.nativeRunOpen
        && !agent.stopping
        && !this.drain.holds(agent.agentId)
        && agent.turnEndCompaction.inFlight === null
        && !agent.credentialAccountChanged
        && !this.custodyActive(agent)
      ) {
        scheduled = this.scheduleZeroProgressTransientRewake(agent, session, deferred.reason, deferred.inputText, {
          pendingFailedTurnNotice: deferred.pendingFailedTurnNotice ?? null,
        });
      }
      if (!scheduled && deferred.pendingFailedTurnNotice && !agent.stopping) {
        this.emitFailedTurnNoticeIfEnabled(agent, deferred.pendingFailedTurnNotice);
      }
    }
  }

  /**
   * An idle session refused a prompt with `runtime_refused`. The deliveries
   * stay held (custody kept). The first time, the session is ended and the
   * agent started again on it with them (as a stall replacement is); a
   * refusal again before any input is taken hands the agent to the server
   * (`runtime_repeated_failure`, reconciler step 12), whose start-failure
   * breaker pauses its wakes, so nothing offers the same input in a loop.
   */
  private recoverIdleRefusal(agent: HostedAgent, session: Session, reason: string): void {
    const { agentId } = agent;
    const label = runtimeDisplayName(agent.runtimeId);
    const again = this.idleRefusalReopens.has(agentId);
    this.deps.recordEvent("daemon.agent.oar.prompt_refused_recovery", {
      agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      action: again ? "hand_to_server" : "reopen",
      held_count: agent.pending.length,
      host: "oar",
      ...refusalTraceAttrs(reason),
    }, "error");
    if (!again) {
      if (agent.recycledFromSessionId) {
        this.recordFailedWakeRecycleStart(agent, "prompt_refused");
      }
      logger.warn(`[Agent ${agentId}] ${label} refused a prompt on an idle OAR session; ending it and starting again on it`);
      this.idleRefusalReopens.add(agentId);
      this.publish(agent, "working", `${label} refused a new message; restarting its session…`, "stalled_recovery");
      const { plan } = this.planEnd(agent, session, "stalled_recovery", null);
      this.restartAfterEnd(agent, plan, "prompt_refused", 0, () => { void this.endSession(agent, "spec_restart"); });
      return;
    }
    this.idleRefusalReopens.delete(agentId);
    logger.warn(`[Agent ${agentId}] ${label} refused a prompt again after its session was started again; handing the agent to the Server`);
    const detail = formatPromptRefusedAgainMessage(label, reason);
    const diagnostic = buildRuntimeErrorActivityDiagnostic(reason || detail);
    this.handStickyFailureToServer(agent, "runtime_repeated_failure", detail, "unknown", diagnostic, {
      emitFailedTurn: true,
      rawMessage: reason || detail,
    });
  }

  /**
   * A message refused as too long for the runtime's one input: the agent's
   * people see what to do (shorten or split it), in Raft's words; the
   * session keeps running and takes the next message.
   */
  private publishMessageTooLarge(agent: HostedAgent): void {
    const detail = formatRuntimeMessageTooLargeMessage(agent.runtimeId);
    this.publish(agent, "error", detail, "runtime_error", [], buildRuntimeErrorActivityDiagnostic(detail, { errorClass: "MessageTooLargeError" }));
  }

  /**
   * Task #triage:#399: whether an outstanding notice holds a busy notice for
   * these deliveries: none mentions the agent, is a DM or a runtime-profile
   * message, and no input that is never batched (a system notice, an app
   * notice) waits behind them in `pending`, which a held run would otherwise
   * keep back.
   * Ordinary messages that joined `pending` after `deliveries` were taken
   * (while a prompt-first `prompt` was in flight) are held with them; they
   * do not break through.
   *
   * Only one hand-off runs at a time (`flushPending`), so a notice in flight
   * holds the next one already: the next hand-off starts after it landed
   * (armed) or failed (never armed, nothing held).
   */
  private noticeHoldCovers(agent: HostedAgent, session: Session, deliveries: readonly Delivery[]): boolean {
    if (!agent.noticeHold.holds(session.id)) return false;
    const unbatched = (delivery: Delivery) => delivery.rawInput !== undefined || this.isTransient(delivery);
    if (deliveries.some((delivery) => unbatched(delivery) || breaksNoticeHold(delivery.message))) return false;
    // Focus: a focused message is written in full, never as a pure notice, so no notice hold covers its batch.
    if (this.focusSelection(agent, deliveries).bodies.length > 0) return false;
    // A mention that joined meanwhile is in the next hand-off's run, which breaks through then, once.
    return !agent.pending.some((delivery) => !deliveries.includes(delivery) && unbatched(delivery));
  }

  /** Holds a busy notice behind the outstanding one (they stay in `pending`); false when it goes. */
  private holdNotice(agent: HostedAgent, session: Session, deliveries: readonly Delivery[]): boolean {
    if (!this.noticeHoldCovers(agent, session, deliveries)) return false;
    const heldCount = agent.noticeHold.noteSuppressed();
    this.deps.recordEvent("daemon.agent.oar.delivery", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      count: deliveries.length,
      outcome: "held_notice_outstanding",
      notice_held: true,
      held_count: heldCount,
    });
    this.reportHeld(agent.pending);
    return true;
  }

  /** A busy notice that goes while one is outstanding (a break-through): how many that one held. */
  private breakthroughHeldCount(agent: HostedAgent, session: Session): number | null {
    return agent.noticeHold.holds(session.id) ? agent.noticeHold.suppressedCount : null;
  }

  /** Task #triage:#399: the outstanding notice no longer holds; traced when it held any. */
  private releaseNoticeHold(agent: HostedAgent, reason: NoticeHoldReleaseReason): number {
    const released = agent.noticeHold.release();
    if (!released) return 0;
    if (released.suppressed > 0) {
      this.deps.recordEvent("daemon.agent.notice_hold.released", {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: agent.runtimeId,
        host: "oar",
        release_reason: reason,
        held_count: released.suppressed,
        pending_count: agent.pending.length,
      });
    }
    return released.suppressed;
  }

  /**
   * Task #triage:#399: the agent read its inbox through the proxy. What was
   * held waits in `pending` (this host cannot tell which of it the read
   * covered): told once now, as one busy notice, not as a new turn later.
   */
  private onAgentInboxRead(agent: HostedAgent): void {
    const held = this.releaseNoticeHold(agent, "inbox_read");
    const session = agent.session;
    if (held === 0 || !session || !this.isCurrent(agent) || agent.pending.length === 0) return;
    void this.flushPending(agent, session);
  }

  /**
   * Focus: which messages of `deliveries` one write shows in full because the
   * Server tagged them `focused`, and which focused ones a size limit lists
   * as rows instead (`selectFocusedBodies`); nothing unless the agent's
   * current features have `agentFocus`. One refused as too long on its own is
   * a notice row from then on. `rendered`: the batch's thread-context bodies
   * (in full anyway, so the limits leave them alone); read from the
   * projection when the caller has none.
   */
  private focusSelection(agent: HostedAgent, deliveries: readonly Delivery[], rendered?: readonly AgentMessage[]): FocusedBodySelection<AgentMessage> {
    // The Server's latest `server:features` answer, else the start's config.
    const enabled = (agent.serverFeatures ?? agent.request.config).agentFocus === true;
    if (!enabled) return selectFocusedBodies<AgentMessage>([], false);
    const messages = deliveries.filter((delivery) => !delivery.focusBodyTooLong).map((delivery) => delivery.message);
    const shownAnyway = new Set(rendered ?? this.projector(agent.agentId)(messages).renderedContextMessages);
    return selectFocusedBodies(messages, true, shownAnyway);
  }

  /** Model output of the open turn so far (text, tool calls, reasoning); zero between turns. */
  private turnOutputCount(agent: HostedAgent): number {
    return agent.turn.textEvents + agent.turn.toolCalls + agent.turn.thinkingEvents;
  }

  /**
   * Focus: the runtime took a write that showed these focused bodies in
   * full. Only focused bodies are reported from this host; a refused write
   * never gets here (its deliveries stay held and are written again).
   *
   * A steer it accepted is in the running turn's buffer, no more: reported
   * when that turn ends `completed` (`settleSteeredFocusBodies`), unless the
   * runtime reports the input dropped first (`onInputDropped`). A prompt
   * opened a turn: reported at that turn's first model output
   * (`notePromptedFocusBodies`). An input OAR queued and would not give back
   * runs as a turn this host does not see start: not reported.
   */
  private noteFocusedBodiesTaken(agent: HostedAgent, session: Session, focused: readonly AgentMessage[], deliveries: readonly Delivery[], inputId: string, taken: InputTaken): void {
    if (focused.length === 0) return;
    if (taken.landed === "steered") {
      // A turn end while the steer was in flight: that turn's end shows nothing about it.
      const turnEnded = agent.turnEnds !== taken.turnEndsBefore;
      if (turnEnded) this.recordModelSeenDropped(agent, "turn_not_completed", modelSeenReportable(focused).length);
      agent.steeredFocusBodies.push({ inputId, sessionId: session.id, bodies: [...focused], deliveries: [...deliveries], turnEnded, stepPassed: false });
    } else if (taken.landed === "prompted") {
      this.notePromptedFocusBodies(agent, session, focused, taken);
    } else {
      this.recordModelSeenDropped(agent, "queued", modelSeenReportable(focused).length);
    }
  }

  /**
   * Focus: a prompt the runtime took carried these focused bodies. They are
   * shown by model output of the turn that prompt opened: registered only
   * while that turn is still open (the write settles after the turn can have
   * started, spoken, even ended); reported now when it has spoken already.
   * An input that landed otherwise opened no turn of its own: not reported.
   */
  private notePromptedFocusBodies(agent: HostedAgent, session: Session, focused: readonly AgentMessage[], taken: InputTaken): void {
    const reportable = modelSeenReportable(focused);
    if (reportable.length === 0) return;
    if (taken.landed !== "prompted") {
      this.recordModelSeenDropped(agent, taken.landed === "queued" ? "queued" : "not_prompted", reportable.length);
    } else if (taken.afterBusyPrompt) {
      // The rejected prompt already counted as a turn start, so a turn
      // "started after the write" may be the old one still running: its
      // output must not report these bodies. Not attributed to any turn.
      this.recordModelSeenDropped(agent, "promoted_after_busy_prompt", reportable.length);
    } else if (taken.turnOpenBefore) {
      // A steer OAR turned into a prompt: the turn it was written into ended
      // while the write was in flight, and this prompt opened the next one.
      // That earlier turn's end and output say nothing about it; what counts
      // is the first turn started after the write.
      const started = agent.turnStarts > taken.turnStartsBefore;
      // A turn end since the write reset the count, so any output is the new
      // turn's; without one, only output past what the count held before the write.
      const output = this.turnOutputCount(agent);
      const spoke = agent.turnEnds !== taken.turnEndsBefore ? output > 0 : output > taken.turnOutputBefore;
      if (started && !agent.turnOpen) this.recordModelSeenDropped(agent, "turn_ended_without_output", reportable.length);
      else if (started && spoke) this.reportModelSeen(agent, reportable, "model_output");
      else this.noteModelSeenPending(agent, session, reportable, taken.turnStartsBefore);
    } else if (agent.turnEnds !== taken.turnEndsBefore) {
      this.recordModelSeenDropped(agent, "turn_ended_without_output", reportable.length);
    } else if (this.turnOutputCount(agent) > taken.turnOutputBefore) {
      this.reportModelSeen(agent, reportable, "model_output");
    } else {
      this.noteModelSeenPending(agent, session, reportable);
    }
  }

  /** `afterTurnStart`: the bodies belong to the first turn started after that many turn starts (a promoted steer); null: to the turn open now or opened next. */
  private noteModelSeenPending(agent: HostedAgent, session: Session, messages: readonly AgentMessage[], afterTurnStart: number | null = null): void {
    for (const message of modelSeenReportable(messages)) agent.pendingModelSeen.push({ sessionId: session.id, message, afterTurnStart });
  }

  /** The pending entries the turn now open (or just ended) speaks for; the rest wait for a turn that has not started. */
  private takePendingModelSeenOfTurn(agent: HostedAgent): HostedAgent["pendingModelSeen"] {
    const ofTurn = agent.pendingModelSeen.filter((entry) => entry.afterTurnStart === null || agent.turnStarts > entry.afterTurnStart);
    if (ofTurn.length > 0) agent.pendingModelSeen = agent.pendingModelSeen.filter((entry) => !ofTurn.includes(entry));
    return ofTurn;
  }

  /** Model output in `session`: the bodies of the write that opened its turn were taken. One written to another session is dropped. */
  private flushPendingModelSeen(agent: HostedAgent, session: Session): void {
    if (agent.pendingModelSeen.length === 0) return;
    const pending = this.takePendingModelSeenOfTurn(agent);
    const taken = pending.filter((entry) => entry.sessionId === session.id);
    this.recordModelSeenDropped(agent, "session_changed", pending.length - taken.length);
    this.reportModelSeen(agent, taken.map((entry) => entry.message), "model_output");
  }

  /**
   * Focus: model output after the tool calls a steer arrived during ended
   * comes from a request that carried the steer, so its bodies were read: a
   * send the agent makes from here on in this turn is not held for them. A
   * steer accepted while a tool call was running is not read by that call:
   * a send it makes is still held. A steer of another session is left for its
   * turn end.
   */
  private reportSteeredFocusBodiesRead(agent: HostedAgent, session: Session): void {
    const read = agent.steeredFocusBodies.filter((entry) => entry.stepPassed && !entry.turnEnded && entry.sessionId === session.id);
    if (read.length === 0) return;
    agent.steeredFocusBodies = agent.steeredFocusBodies.filter((entry) => !read.includes(entry));
    this.reportModelSeen(agent, modelSeenReportable(read.flatMap((entry) => entry.bodies)), "steer_next_request");
  }

  /**
   * Focus: a turn ended. The steers it accepted are reported when it ended
   * `completed`; after an aborted or failed turn they are not (the runtime
   * may have discarded them) and are kept one more turn for a late
   * `input_dropped`. Entries a turn end already passed are forgotten.
   */
  private settleSteeredFocusBodies(agent: HostedAgent, session: Session, completed: boolean): void {
    if (agent.steeredFocusBodies.length === 0) return;
    const open = agent.steeredFocusBodies.filter((entry) => !entry.turnEnded);
    const bodies = modelSeenReportable(open.filter((entry) => entry.sessionId === session.id).flatMap((entry) => entry.bodies));
    if (completed) {
      agent.steeredFocusBodies = [];
      this.reportModelSeen(agent, bodies, "steer_turn_completed");
      return;
    }
    for (const entry of open) entry.turnEnded = true;
    agent.steeredFocusBodies = open;
    this.recordModelSeenDropped(agent, "turn_not_completed", bodies.length);
  }

  /**
   * Focus: the runtime discarded an input it had accepted (`input_dropped`:
   * the turn was interrupted, or it refused the input after all), which hands
   * the input back. A steer that carried focused bodies was taken here at its
   * accept (remembered for dedup, its mention acked, its custody settled), so
   * its messages are held again as new deliveries with no mention to answer:
   * written again, the focused ones in full, nothing acked a second time.
   * Nothing is reported for the dropped input. Other accepted inputs are not
   * tracked and stay as they were before Focus.
   */
  private onInputDropped(agent: HostedAgent, session: Session, inputId: string): void {
    const entry = agent.steeredFocusBodies.find((each) => each.inputId === inputId);
    if (!entry) return;
    agent.steeredFocusBodies = agent.steeredFocusBodies.filter((each) => each !== entry);
    if (!entry.turnEnded) this.recordModelSeenDropped(agent, "input_dropped", modelSeenReportable(entry.bodies).length);
    const again = entry.deliveries.map((delivery) => this.newDelivery(delivery.message, [{}], { custody: true }));
    agent.pending.unshift(...again);
    this.deps.recordEvent("daemon.agent.focus_body.requeued", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      host: "oar",
      reason: "input_dropped",
      messages_count: again.length,
      focused_bodies: entry.bodies.length,
    });
    // Inside the turn that dropped it, its end hands them over; after it, now.
    if (!agent.turnOpen && agent.committed) void this.flushPending(agent, session);
  }

  /** Bodies that can no longer be shown to have reached the model are not reported; they stay unread on the Server. */
  private dropPendingModelSeen(agent: HostedAgent, reason: "session_changed" | "turn_ended_without_output"): void {
    // A turn end speaks only for the bodies of the write that opened that turn.
    const pending = reason === "session_changed" ? agent.pendingModelSeen.splice(0) : this.takePendingModelSeenOfTurn(agent);
    this.recordModelSeenDropped(agent, reason, pending.length);
    if (reason === "session_changed") {
      const steered = agent.steeredFocusBodies.splice(0).filter((entry) => !entry.turnEnded);
      this.recordModelSeenDropped(agent, reason, modelSeenReportable(steered.flatMap((entry) => entry.bodies)).length);
    }
  }

  private recordModelSeenDropped(agent: HostedAgent, reason: "session_changed" | "turn_ended_without_output" | "turn_not_completed" | "input_dropped" | "queued" | "not_prompted" | "promoted_after_busy_prompt", count: number): void {
    if (count === 0) return;
    this.deps.recordEvent("daemon.agent.model_seen.dropped", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      host: "oar",
      reason,
      messages_count: count,
    });
  }

  /** Send `agent:model-seen` for these messages (each has a seq and a channel), and book them for the agent's sends (`seenSeqsByTarget`). */
  private reportModelSeen(agent: HostedAgent, messages: readonly AgentMessage[], trigger: "steer_turn_completed" | "steer_next_request" | "model_output"): void {
    if (messages.length === 0) return;
    const reports = modelSeenReportItems(messages);
    for (const items of reports) {
      this.deps.sendToServer({ type: "agent:model-seen", agentId: agent.agentId, ...(agent.launchId ? { launchId: agent.launchId } : {}), items });
    }
    for (const message of messages) {
      const key = canonicalVisibleTarget(formatAgentMessageVisibleTarget(message));
      let seqs = agent.seenSeqsByTarget.get(key);
      if (!seqs) agent.seenSeqsByTarget.set(key, seqs = new Set());
      seqs.add(message.seq!);
      // The newest are the ones a send can still be held for.
      if (seqs.size > SEEN_SEQS_PER_TARGET_MAX) seqs.delete(Math.min(...seqs));
    }
    agent.visibleDelivery?.recordConsumed(agent.agentId, {
      messages: [...messages],
      source: "stdin_focus_body_delivery",
      contextId: this.freshnessContext(agent)?.contextId,
    });
    this.deps.recordEvent("daemon.agent.model_seen.reported", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      host: "oar",
      trigger,
      conversations_count: reports.reduce((count, items) => count + items.length, 0),
      messages_count: messages.length,
    });
  }

  /** Why a steer into the running turn waits, or null to steer now. */
  private steerHeldReason(agent: HostedAgent): string | null {
    if (agent.steerHold.compacting) return "held_while_compacting";
    if (agent.codexActivity?.inReview) return "held_while_reviewing";
    if (agent.steerHold.refusals >= STEER_REFUSALS_PER_TURN) return "held_after_steer_refusals";
    if (agent.steerHold.reconnecting) return "held_while_reconnecting";
    if (this.turnSilentPastStall(agent)) return "held_while_silent";
    return null;
  }

  /**
   * Last real turn progress timestamp (`event.receivedAt`, same clock as OAR's
   * `status.lastEventAt`). Ignores `status.lastEventAt` bumps caused only by
   * `retry` (provider reconnect) or accepted steers (#proj-runtime:#162).
   */
  private turnProgressAtMs(agent: HostedAgent, status: { readonly lastEventAt: number }): number {
    if (agent.nonProgressEventSinceProgress && agent.lastTurnProgressAtMs !== null) {
      return Math.max(agent.lastTurnProgressAtMs, agent.turnStartedAtMs ?? 0);
    }
    return Math.max(status.lastEventAt, agent.lastTurnProgressAtMs ?? 0, agent.turnStartedAtMs ?? 0);
  }

  /**
   * Task #triage:#496: a running turn with no record for the stall threshold
   * and no tool open (the "No runtime output" report's condition, on the clock
   * `stalledWithWorkFacts` reads). A steer into it would be taken by a turn
   * that may never speak again, leave nothing held, and so never let
   * reconciler step 9 replace the session; held, it does (`stalledWithWork`,
   * resumed with the delivery). An open tool is a long command: still steered.
   */
  private turnSilentPastStall(agent: HostedAgent): boolean {
    const session = agent.session;
    if (!session || agent.openToolCalls.size > 0) return false;
    const status = session.status().value;
    if (status.kind !== "running") return false;
    const lastProgressAt = this.turnProgressAtMs(agent, status);
    return this.now() - lastProgressAt >= this.stallThresholds.stallMs;
  }

  /**
   * The runtime took it: remember it for dedup; a tracked mention is
   * `daemon_drained` and acked once (the legacy host's
   * `completeTrackedMentionDelivery`).
   */
  private accept(agent: HostedAgent, delivery: Delivery, taken: InputTaken | null = null): void {
    // #136: a trial delivery is acked only once the trial passed (`completeAccept`).
    // Its `onAccepted` too: a first input's names the deliveries it carries, acked with it.
    if (delivery.trial && this.trialTaken(agent, delivery, taken)) return;
    this.completeAccept(agent, delivery, taken);
  }

  /** What the runtime taking a delivery means for the server: remembered for dedup, a mention drained and acked, settled. */
  private completeAccept(agent: HostedAgent, delivery: Delivery, taken: InputTaken | null = null): void {
    const now = this.now();
    if (delivery.message.message_id) agent.delivered.remember(delivery.message.message_id, now);
    for (const context of delivery.contexts) if (context.deliveryId) agent.delivered.remember(context.deliveryId, now);
    const mention = this.mentionContext(delivery);
    if (mention) {
      mention.onMentionTransition?.("daemon_drained", "accepted");
      mention.onMentionAck?.();
    }
    if (taken) delivery.onAccepted?.(taken);
    delivery.settle(true);
  }

  /**
   * The runtime refused it for good (not busy), or it goes with the runtime.
   * A plain server delivery was acked on custody: as chat it stays unread on
   * the server for the next start, with nothing to send; its app event is
   * reported by the caller (`reportDroppedAppEvents`). A tracked mention is
   * answered once (no process, or rejected), unless `answerMention` is false
   * (a stop: as on the legacy host, the server's held cycle settles it); the
   * host's own inputs settle false.
   */
  private refuse(delivery: Delivery, code: RejectionCode, { answerMention = true }: { answerMention?: boolean } = {}): void {
    // #136: a trial delivery not taken is a failed trial: back to the server, held.
    if (delivery.trial) {
      this.trialDeliveryRefused(delivery, code);
      return;
    }
    const gone = code === "runtime_exited" || code === "disposed";
    const mention = this.mentionContext(delivery);
    if (mention && answerMention) {
      // An exit planned for the next wake: the rejection lets the server
      // wake the agent again (step 10b keeps this fallback; a restart of the
      // host's own took the delivery out before).
      if (gone) mention.onRejectedNoProcess?.();
      else mention.onMentionTerminalError?.("DELIVERY_REJECTED");
    }
    // #136: an ack-on-take delivery ends as a custody one did: acked, chat
    // left unread on the server for the next start, its app event reported
    // dropped (`droppedAppEventIds`, which the server queues for the next
    // start), a message too large answered once (`publishMessageTooLarge`).
    // Only an exit planned for the next wake hands it back as `no_process`,
    // so the server wakes the agent with it; a stop never does (the start it
    // would ask for is refused and an app event would stay `delivering`).
    if (this.ackOnTakeDelivery(delivery) && !(gone && answerMention)) {
      delivery.ackedUntaken = true;
      delivery.settle(true);
      return;
    }
    if (!delivery.custody && gone) {
      for (const context of delivery.contexts) if (!context.mentionDelivery) context.onRejectedNoProcess?.();
    }
    delivery.settle(false);
  }

  /** A daemon release notice, delivered as a system notice and acked once the runtime takes it. */
  deliverRuntimeProfileNotification(
    agentId: string,
    key: string,
    kind: "migration" | "daemon_release_notice",
    content: string,
    traceparent?: string,
    launchId?: string | null,
  ): boolean | Promise<boolean> {
    if (kind === "migration") {
      this.completeDeprecatedRuntimeProfileMigration(agentId, key, launchId ?? this.agents.get(agentId)?.launchId ?? null, traceparent, "runtime_profile_message");
      return true;
    }
    const messageId = `${RUNTIME_PROFILE_DAEMON_NOTICE_MESSAGE_PREFIX}${key}`;
    const existingAgent = this.agents.get(agentId);
    if (existingAgent && !existingAgent.stopping && existingAgent.delivered.has(messageId, this.now())) {
      this.deps.sendToServer({
        type: "agent:runtime_profile:daemon_release_notice:ack",
        agentId,
        noticeKey: key,
        ...(launchId ? { launchId } : existingAgent.launchId ? { launchId: existingAgent.launchId } : {}),
        ...(traceparent ? { traceparent } : {}),
      });
      return true;
    }
    const message: AgentMessage = {
      channel_id: "system",
      channel_name: "system",
      channel_type: "dm",
      sender_id: "system",
      sender_name: "system",
      sender_type: "system",
      content,
      timestamp: new Date(this.now()).toISOString(),
      message_id: messageId,
      ...(traceparent ? { traceparent } : {}),
    };
    // Acked (and published as a Runtime Profile notice activity row) by handOff /
    // firstInputTaken only once the OAR runtime actually takes it, so an
    // uncommitted OAR start that falls back to legacy never double-acks.
    return this.hold(agentId, message, { transient: true }, false);
  }

  private completeDeprecatedRuntimeProfileMigration(
    agentId: string,
    migrationKey: string,
    launchId: string | null,
    traceparent: string | undefined,
    source: "agent_config" | "wake_message" | "runtime_profile_message",
  ): void {
    this.deps.sendToServer({
      type: "agent:runtime_profile:migration:ack",
      agentId,
      migrationKey,
      ...(launchId ? { launchId } : {}),
      ...(traceparent ? { traceparent } : {}),
    });
    this.deps.sendToServer({
      type: "agent:runtime_profile:migration_done",
      agentId,
      migrationKey,
      ...(launchId ? { launchId } : {}),
      ...(traceparent ? { traceparent } : {}),
    });
    this.deps.recordEvent("daemon.runtime_profile.migration.deprecated_noop", {
      agentId,
      key_present: Boolean(migrationKey),
      key_hash: hashRuntimeProfileKey(migrationKey),
      launchId: launchId || undefined,
      source,
      host: "oar",
    });
    logger.info(`[Agent ${agentId}] Completed deprecated Runtime Profile migration ${migrationKey} as reset-session no-op on OAR`);
  }

  private ackInjectedRuntimeProfileControl(
    agent: HostedAgent,
    control: NonNullable<AgentConfig["runtimeProfileControl"]>,
  ): void {
    const { agentId, launchId } = agent;
    const span = this.tracer?.startSpan("daemon.runtime_profile.control.inject", {
      parent: getActiveTraceContext(),
      surface: "daemon",
      kind: "internal",
      attrs: {
        agentId,
        control_kind: control.kind,
        key_present: Boolean(control.key),
        key_hash: hashRuntimeProfileKey(control.key),
        launchId: launchId || undefined,
        source: "agent_config",
        host: "oar",
      },
    });
    const traceparent = span ? formatTraceparent(span.context) : undefined;
    if (control.kind === "migration") {
      this.completeDeprecatedRuntimeProfileMigration(agentId, control.key, launchId, traceparent, "agent_config");
      span?.end("ok", { attrs: { outcome: "deprecated_noop_completed" } });
      return;
    }
    const title = "Runtime Profile notice";
    this.sink.publishFact(
      {
        agentId,
        activityKind: "working",
        detail: title,
        detailKind: "system_message",
        entries: [{ kind: "system", title, text: control.message }],
        launchId: launchId ?? undefined,
      },
      this.producer(agent),
    );
    this.deps.sendToServer({
      type: "agent:runtime_profile:daemon_release_notice:ack",
      agentId,
      noticeKey: control.key,
      ...(launchId ? { launchId } : {}),
      ...(traceparent ? { traceparent } : {}),
    });
    span?.end("ok", { attrs: { outcome: "agent_config_ack_sent" } });
  }

  private ackInjectedRuntimeProfileMessages(agent: HostedAgent, messages: readonly AgentMessage[]): void {
    const { agentId, launchId } = agent;
    for (const message of messages) {
      const notification = runtimeProfileNotificationFromMessage(message);
      if (!notification) continue;
      if (notification.kind === "migration") {
        this.completeDeprecatedRuntimeProfileMigration(agentId, notification.key, launchId, message.traceparent, "runtime_profile_message");
        continue;
      }
      const title = "Runtime Profile notice";
      this.sink.publishFact(
        {
          agentId,
          activityKind: "working",
          detail: title,
          detailKind: "system_message",
          entries: [{ kind: "system", title, text: message.content }],
          launchId: launchId ?? undefined,
        },
        this.producer(agent),
      );
      this.deps.sendToServer({
        type: "agent:runtime_profile:daemon_release_notice:ack",
        agentId,
        noticeKey: notification.key,
        ...(launchId ? { launchId } : {}),
        ...(message.traceparent ? { traceparent: message.traceparent } : {}),
      });
    }
  }

  /** The app Inbox gained an item: tell the running session once per item, as the legacy host does. */
  async notifyAgentAppInbox(agentId: string, _item: AgentInboxAppItem, noticeOptions?: AgentAppInboxNoticeOptions): Promise<boolean> {
    const agent = this.agents.get(agentId);
    if (!agent || agent.stopping) return false;
    const items = this.deps.appInboxForAgent?.(agentId).list() ?? [];
    this.pruneAppNoticeMemo(agentId, items);
    if (items.length === 0) return false;
    const undelivered = items.filter((item) => !this.appItemNoticed(agentId, item));
    if (undelivered.length === 0) return true;
    if (noticeOptions?.requireIdle && agent.session?.status().value.kind === "running") return true;
    const message: AgentMessage = {
      channel_id: "app-inbox",
      channel_name: "app-inbox",
      channel_type: "dm",
      sender_id: "system",
      sender_name: "system",
      sender_type: "system",
      content: "",
      timestamp: new Date(this.now()).toISOString(),
    };
    const delivery = this.newDelivery(message, [{}], {
      rawInput: appInboxNoticeText({
        items,
        undelivered,
        // The messages this host holds for the agent: what its message wake-ups count.
        pendingMessages: agent.pending.filter((pending) => pending.rawInput === undefined && !this.isTransient(pending)).length,
        driver: agent.driver,
        options: inboxUpdateRenderOptions(agent.serverFeatures ?? agent.request.config),
        inboxItemsLaunchAtMs: inboxItemsLaunchAtMs(agent.serverFeatures ?? agent.request.config),
        nowMs: this.now(),
      }),
      onAccepted: () => { this.markAppItemsNoticed(agentId, items); },
      turnStart: { reason: "app-inbox-notice", attrs: appInboxTurnTriggerAttrs(undelivered, this.now()) },
    });
    this.cancelWarmRecycle(agent, { reason: "delivery", senderKind: "app", triggerKind: String(appInboxTurnTriggerAttrs(undelivered, this.now()).trigger_kind) });
    this.clearZeroProgressTransientRewake(agent, "incoming_message");
    agent.pending.push(delivery);
    if (agent.committed && agent.session) void this.flushPending(agent, agent.session);
    return delivery.settled;
  }

  /**
   * Worker v1: one of its Workers' `worker:<name>` items (a report, an end),
   * pre-rendered as `raft inbox read` shows it, handed to the parent as its
   * own input in `pending`, behind what already waits, as any delivery (a
   * busy session gets it as other deliveries come). Settles true when the
   * runtime takes it; false when the agent is not here to take it (its next
   * session asks again).
   */
  deliverWorkerItem(agentId: string, text: string): Promise<boolean> {
    const agent = this.agents.get(agentId);
    if (!agent || agent.stopping) return Promise.resolve(false);
    const message: AgentMessage = {
      channel_id: "worker-item",
      channel_name: "worker-item",
      channel_type: "dm",
      sender_id: "system",
      sender_name: "system",
      sender_type: "system",
      content: "",
      timestamp: new Date(this.now()).toISOString(),
    };
    const delivery = this.newDelivery(message, [{}], { rawInput: text, turnStart: { reason: "worker-item", attrs: { trigger_kind: "worker_item" } } });
    this.cancelWarmRecycle(agent, { reason: "delivery", senderKind: "daemon", triggerKind: "worker_item" });
    this.clearZeroProgressTransientRewake(agent, "incoming_message");
    agent.pending.push(delivery);
    if (agent.committed && agent.session) void this.flushPending(agent, agent.session);
    return delivery.settled;
  }

  /** #proj-runtime:#87: post-turn open tool calls still within the silent cap (prunes expired entries so dropped tool_call_ended never leaks). */
  private activePostTurnToolCount(agent: HostedAgent, silentMs: number = BACKGROUND_TASK_SILENT_MS): number {
    const nowMs = this.now();
    let count = 0;
    for (const [callId, open] of agent.postTurnOpenTools) {
      if (nowMs - open.handedOffAtMs < silentMs) count += 1;
      else agent.postTurnOpenTools.delete(callId);
    }
    return count;
  }

  /** Idle task reminder: the committed session, or null. Its running tasks and open post-turn tools are its background tasks; blocked while the credential is at a provider limit. */
  idleNoticeFacts(agentId: string): AgentIdleNoticeFacts | null {
    const agent = this.agents.get(agentId);
    if (!agent || agent.stopping || !agent.committed || !agent.session) return null;
    const sessionId = agent.session.id;
    const resumeSessionId = (agent.runtimeConfig ?? agent.request.config).sessionId ?? null;
    return {
      sessionId,
      launchId: agent.launchId,
      resumed: Boolean(resumeSessionId) && sessionId === resumeSessionId,
      backgroundTasks: agent.taskRows.runningCount() + this.activePostTurnToolCount(agent),
      runningWorkers: this.deps.holdingWorkers?.(agentId) ?? [],
      blocked: this.deliveryHold(agent) !== null,
      deliveriesPending: agent.pending.length > 0 || agent.flushing,
      idle: agent.session.status().value.kind === "idle",
    };
  }

  /**
   * Idle task reminder: handed over as a pre-rendered input only while the
   * session is idle with nothing held (held deliveries go first); otherwise
   * nothing is kept. Settles when the runtime takes it.
   */
  async deliverIdleNotice(agentId: string, text: string): Promise<AgentIdleNoticeDelivery> {
    const agent = this.agents.get(agentId);
    if (!agent || agent.stopping || !agent.committed || !agent.session) return "not_running";
    if (agent.session.status().value.kind !== "idle") return "busy";
    // Its server features end waits in its window: no reminder turn on the old prompt.
    if (this.serverFeaturesStopWindow.holds(agentId, agent.session)) return "busy";
    if (this.serverDisconnected || this.reconnectRevalidatingAgents.has(agentId)) {
      return "busy";
    }
    // Reconciler step 13: a drain starts no turn for a reminder; the end of the drain asks for it again.
    if (this.drain.holds(agentId)) {
      this.drainRefusedIdleNotices.add(agentId);
      return "busy";
    }
    if (agent.pending.length > 0 || agent.flushing) return "messages_pending";
    return (await this.deliverHostInput(agent, agent.session, "idle-task-reminder", text)) ? "written" : "write_failed";
  }

  /**
   * A pre-rendered input the host writes itself (an idle task reminder, the
   * sub-agents-finished wake), handed over alone as a delivery of its own.
   * Settles true when the runtime takes it.
   */
  private deliverHostInput(agent: HostedAgent, session: Session, channel: string, text: string): Promise<boolean> {
    const message: AgentMessage = {
      channel_id: channel,
      channel_name: channel,
      channel_type: "dm",
      sender_id: "system",
      sender_name: "system",
      sender_type: "system",
      content: "",
      timestamp: new Date(this.now()).toISOString(),
    };
    const delivery = this.newDelivery(message, [{}], { rawInput: text, turnStart: { reason: channel, attrs: { trigger_kind: "wake_hint" } } });
    this.cancelWarmRecycle(agent, { reason: "delivery", senderKind: "daemon", triggerKind: "wake_hint" });
    this.clearZeroProgressTransientRewake(agent, "incoming_message");
    agent.pending.push(delivery);
    void this.flushPending(agent, session);
    return delivery.settled;
  }

  purgeInboxMessagesForChannels(agentId: string, channelIds: readonly string[], reason?: string): { removedCount: number } {
    const { removedCount } = this.purgeInboxMessages(agentId, { channelIds, reason });
    return { removedCount };
  }

  purgeInboxMessages(
    agentId: string,
    request: AgentInboxPurgeRequest,
  ): { removedCount: number; updatedCount: number } {
    const agent = this.agents.get(agentId);
    if (!agent) return { removedCount: 0, updatedCount: 0 };
    const filter = normalizeAgentInboxPurgeFilter(request);
    if (filter.isEmpty) return { removedCount: 0, updatedCount: 0 };

    const purged: Delivery[] = [];
    let updatedCount = 0;
    let carriedMutated = false;
    const mutateQueue = (deliveries: Delivery[], isCarried: boolean): Delivery[] => {
      const retained: Delivery[] = [];
      for (const delivery of deliveries) {
        if (delivery.rawInput !== undefined) {
          retained.push(delivery);
          continue;
        }
        const outcome = applyInboxMessageMutation(delivery.message, filter);
        if (outcome.kind === "drop") {
          purged.push(delivery);
          if (isCarried) carriedMutated = true;
          continue;
        }
        if (outcome.kind === "update") {
          delivery.message = outcome.message;
          updatedCount += 1;
          if (isCarried) carriedMutated = true;
        }
        retained.push(delivery);
      }
      return retained;
    };
    const carriedBefore = new Set<AgentMessage>(agent.carried.map((delivery) => delivery.message));
    agent.pending = mutateQueue(agent.pending, false);
    agent.carried = mutateQueue(agent.carried, true);
    let heldFirstRemoved = 0;
    let heldFirstUpdated = 0;
    const survivingStandaloneFirstMessages: AgentMessage[] = [];
    if (agent.heldFirstInputMessages.length > 0) {
      const nextHeldFirst: AgentMessage[] = [];
      for (const message of agent.heldFirstInputMessages) {
        const outcome = applyInboxMessageMutation(message, filter);
        if (outcome.kind === "drop") {
          if (!carriedBefore.has(message)) heldFirstRemoved += 1;
          carriedMutated = true;
          continue;
        }
        if (outcome.kind === "update") {
          if (!carriedBefore.has(message)) heldFirstUpdated += 1;
          carriedMutated = true;
          nextHeldFirst.push(outcome.message);
          if (!carriedBefore.has(message)) survivingStandaloneFirstMessages.push(outcome.message);
          continue;
        }
        nextHeldFirst.push(message);
        if (!carriedBefore.has(message)) survivingStandaloneFirstMessages.push(message);
      }
      agent.heldFirstInputMessages = nextHeldFirst;
    }
    if (carriedMutated) {
      // A pre-rendered heldFirstInput still bakes the pre-purge carried/wake/resume
      // text: discard that wrapper and move surviving carried + standalone first-input
      // messages into pending so they render fresh when the hold lifts.
      const heldFirstInputs = agent.pending.filter((delivery) => delivery.firstInput);
      if (heldFirstInputs.length > 0) {
        agent.pending = agent.pending.filter((delivery) => !delivery.firstInput);
        const survivingCarried = agent.carried.splice(0);
        agent.heldFirstInputMessages = [];
        const rebuilt = [
          ...survivingStandaloneFirstMessages.map((msg) => this.newDelivery(msg, [{}], { custody: true })),
          ...survivingCarried,
        ];
        if (rebuilt.length > 0) agent.pending.unshift(...rebuilt);
        for (const staleFirst of heldFirstInputs) staleFirst.settle(false);
      }
    }
    // The server asked for these to go: settle them so it stops redelivering.
    for (const delivery of purged) {
      for (const context of delivery.contexts) {
        if (context.mentionDelivery) context.onMentionTerminalError?.("DELIVERY_REJECTED");
      }
      delivery.settle(true);
    }
    // Server features: held deliveries went away untold.
    const totalRemoved = purged.length + heldFirstRemoved;
    if (totalRemoved > 0) this.reconcileSpec(agent, "delivery_consumed");
    return { removedCount: totalRemoved, updatedCount: updatedCount + heldFirstUpdated };
  }

  setServerDisconnected(disconnected: boolean): void {
    if (this.serverDisconnected === disconnected) return;
    this.serverDisconnected = disconnected;
    if (disconnected) return;
    for (const agent of [...this.agents.values()]) {
      if (this.reconnectRevalidatingAgents.has(agent.agentId)) continue;
      if (!this.isCurrent(agent) || !agent.committed || !agent.session || agent.pending.length === 0) continue;
      void this.flushPending(agent, agent.session);
    }
  }

  setReconnectRevalidating(agentId: string, active: boolean): void {
    if (active) {
      this.reconnectRevalidatingAgents.add(agentId);
      return;
    }
    this.reconnectRevalidatingAgents.delete(agentId);
    if (this.serverDisconnected) return;
    const agent = this.agents.get(agentId);
    if (!agent || !this.isCurrent(agent) || !agent.committed || !agent.session || agent.pending.length === 0) return;
    void this.flushPending(agent, agent.session);
  }

  listHeldInboxMessages(agentId: string): readonly AgentMessage[] {
    const agent = this.agents.get(agentId);
    if (!agent) return [];
    const held: AgentMessage[] = [];
    const seen = new Set<AgentMessage>();
    for (const message of agent.heldFirstInputMessages) {
      if (!seen.has(message)) {
        seen.add(message);
        held.push(message);
      }
    }
    for (const delivery of agent.carried) {
      if (delivery.rawInput === undefined && !seen.has(delivery.message)) {
        seen.add(delivery.message);
        held.push(delivery.message);
      }
    }
    for (const delivery of agent.pending) {
      if (delivery.rawInput === undefined && !seen.has(delivery.message)) {
        seen.add(delivery.message);
        held.push(delivery.message);
      }
    }
    return held;
  }

  getAgentsWithHeldInboxMessages(): string[] {
    const ids: string[] = [];
    for (const [agentId, agent] of this.agents) {
      if (
        agent.heldFirstInputMessages.length > 0
        || agent.carried.some((delivery) => delivery.rawInput === undefined)
        || agent.pending.some((delivery) => delivery.rawInput === undefined)
      ) {
        ids.push(agentId);
      }
    }
    return ids;
  }

  /**
   * Reconciler step 6, row A2: the Server's current server features (the
   * router hands every answer to both hosts). Each agent here should now run
   * with them; a session that started on other values is ended once it is
   * idle (`reconcileSpec`). Nothing else changes here: this host never
   * restarts an agent itself, and the Server's next start carries its current
   * values (that start tells the agent nothing of the change; the legacy
   * host's notice is not wired here).
   */
  applyServerFeatures(features: AgentServerFeatures): void {
    for (const agent of [...this.agents.values()]) {
      this.noteWorkerRuntimesChange(agent, this.withWorkerRuntimesFallback(agent.serverFeatures ?? pickAgentServerFeatures(agent.request.config)), features);
      agent.serverFeatures = features;
      if (features.transientFailureAutoRewake !== true) {
        this.clearZeroProgressTransientRewake(agent, "flag_disabled");
      }
      this.openServerFeaturesStopWindow(agent);
      this.reconcile(agent, "signal");
    }
    this.lastServerFeatures = features;
  }

  /**
   * As the legacy host's: a session this answer would end now (committed,
   * idle, drifted on server features alone) is ended a random 0..10 minutes
   * later instead (SERVER_FEATURES_IDLE_STOP_MAX_DELAY_MS); reconcileSpec
   * holds the end while its window runs, and the window's end decides again.
   * A session that is not idle ends when it is, as before. A delivery inside
   * the window ends it (handOff, restartForServerFeatures): the session is
   * ended and the agent started again at once on the new features with that
   * delivery, never a turn on the old prompt. A window already running for
   * this session is kept (a later answer joins it).
   */
  private openServerFeaturesStopWindow(agent: HostedAgent): void {
    const session = agent.session;
    if (!session || !agent.committed || agent.stopping || !this.isCurrent(agent)) return;
    if (this.serverFeaturesStopWindow.holds(agent.agentId, session)) return;
    if (!this.featuresOnlyDrift(agent)) return;
    // reconcileSpec's idle question for a features-only drift (no hold ignored).
    if (this.agentNotIdle(agent, session) !== null) return;
    // Deliveries held for a credential: its sign-in trial must reach a session of its own
    // launch (a restart would count it failed), so this session ends at once, as before.
    if (this.custodyActive(agent)) return;
    const delayMs = this.serverFeaturesStopWindow.open(agent.agentId, session, () => {
      if (!this.isCurrent(agent) || agent.session !== session || agent.stopping) return;
      this.reconcile(agent, "server_features_window");
    }, this.now());
    if (delayMs === null) return;
    logger.info(`[Agent ${agent.agentId}] Server features drifted an idle OAR session; ending it in ${Math.round(delayMs / 1000)}s, or at its next delivery`);
  }

  /** The session has drifted on server features and on nothing else (reconcileSpec's kinds). */
  private featuresOnlyDrift(agent: HostedAgent): boolean {
    if (!agent.serverFeatures || !agent.runtimeConfig) return false;
    if (serverFeaturesDrift(pickAgentServerFeatures(agent.runtimeConfig), agent.serverFeatures).length === 0) return false;
    if (agent.credentialAccountChanged) return false;
    return !agent.startedSpec || runtimeSpecDrift(agent.startedSpec, runtimeSpecOf(agent.request.config)).length === 0;
  }

  /**
   * handOff, a delivery inside a server features stop window: the window
   * ends, and the idle session is ended and the agent started again at once
   * on the same session with the new features, its held deliveries in the
   * new start's first input (restartAfterEnd, as a credential account
   * change's restart). Returns whether it did; false leaves the deliveries to
   * this session (its turn end then ends it, as a busy session's).
   */
  private restartForServerFeatures(agent: HostedAgent, session: Session): boolean {
    if (!this.serverFeaturesStopWindow.cancel(agent.agentId, session)) return false;
    if (!this.featuresOnlyDrift(agent) || this.custodyActive(agent)) return false;
    if (agent.turnOpen || agent.nativeRunOpen || session.status().value.kind !== "idle") return false;
    const featureKeys = serverFeaturesDrift(pickAgentServerFeatures(agent.runtimeConfig!), agent.serverFeatures!);
    const { plan } = this.planEnd(agent, session, "cold_idle_recycle", null);
    // A clean end with deliveries held plans `now`; with transient ones only, the
    // next wake: either way they are this start's (restartAfterEnd carries every
    // held delivery). A hold on the start (a limit) leaves them to this session.
    if (plan.hold || (plan.start !== "now" && plan.start !== "next_wake")) return false;
    this.deps.recordEvent("daemon.agent.spec_restart_stop", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      session_id: session.id,
      drift: "features",
      changed_keys: featureKeys.join(","),
      trigger: "delivery_arrived",
      host: "oar",
    });
    logger.info(`[Agent ${agent.agentId}] Delivery inside its server features stop window; ending OAR session ${session.id} and starting again on the new features with it`);
    this.restartAfterEnd(agent, plan, "server_features", 0, () => { void this.endSession(agent, "spec_restart"); });
    return true;
  }

  /**
   * Worker v1 step 2: the runtimes this agent's Workers may use changed (the
   * owner turned one on or off, or the Server's rules): one line rides with
   * its next input, said against what it knew before the first change it has
   * not been told of, so a change undone before then says nothing.
   */
  private noteWorkerRuntimesChange(agent: HostedAgent, before: AgentServerFeatures, after: AgentServerFeatures): void {
    if (after.workerV1 !== true) {
      this.workerRuntimesNotices.delete(agent.agentId);
      return;
    }
    const pending = this.workerRuntimesNotices.get(agent.agentId);
    // Nothing known before (an agent whose start had no value, and no answer yet): this is its first, not a change.
    if (!pending && before.workerRuntimes === undefined) return;
    const base = pending ? pending.base : before.workerRuntimes;
    const text = formatWorkerRuntimesNotice(base, after.workerRuntimes, agent.runtimeId);
    if (text) this.workerRuntimesNotices.set(agent.agentId, { base, text });
    else this.workerRuntimesNotices.delete(agent.agentId);
  }

  /**
   * Reconciler steps 6 and 7 (rules 6 and 7), as the legacy host decides it
   * (its reconcileSpec): a committed session that started on a runtime spec
   * other than its request's config (runtimeSpecDrift), or on server
   * features its runtime would render differently than the ones it should
   * run with now (serverFeaturesDrift), is ended on purpose once it is idle
   * (agentIdle.ts), session kept on the server for the next start to resume
   * (unless it started on another runtime or Codex model: that start drops
   * it, SessionSpecMemory); not idle, it is left alone and the fact that
   * makes it idle calls this again (a turn end, held deliveries gone), with a
   * sweep while any is held as the backstop. Nothing is stored between
   * calls; `trigger` is only traced. Returns whether the session has drifted.
   */
  private reconcileSpec(agent: HostedAgent, trigger: RuntimeSpecReconcileTrigger): boolean {
    const featureKeys = agent.serverFeatures && agent.runtimeConfig
      ? serverFeaturesDrift(pickAgentServerFeatures(agent.runtimeConfig), agent.serverFeatures)
      : [];
    const drift: RuntimeSpecDriftKind[] = agent.startedSpec ? runtimeSpecDrift(agent.startedSpec, runtimeSpecOf(agent.request.config)) : [];
    if (featureKeys.length > 0) drift.push("features");
    if (agent.credentialAccountChanged) drift.push("credential_account");
    if (drift.length === 0) {
      this.idleHolds.forget(agent.agentId, "spec_restart");
      agent.specRestartPendingSinceMs = null;
      // A change undone inside its stop window: nothing to end.
      if (agent.session) this.serverFeaturesStopWindow.cancel(agent.agentId, agent.session);
      return false;
    }
    const session = agent.session;
    // Not started yet (its commit decides nothing: the first turn end does), or already ending.
    if (!this.isCurrent(agent) || !agent.committed || !session) return true;
    // A server features end spread over its window (openServerFeaturesStopWindow):
    // held until the window ends or a delivery ends it. Any other drift ends it as before.
    if (drift.every((kind) => kind === "features") && this.serverFeaturesStopWindow.holds(agent.agentId, session)) return true;
    // Reconciler step 15: deliveries held for the old account wait for the next session, not this one;
    // so do those of a drift that drops the session (another runtime, or a model switch), else a
    // delivery held for the old runtime's usage limit holds the switch until that limit resets (#triage:#263).
    const nextSessionTakesInbox = drift.includes("credential_account")
      || drift.includes("provider")
      || (agent.startedSpec !== null && agent.startedSpec !== undefined && sessionDropReason(agent.startedSpec, runtimeSpecOf(agent.request.config)) !== null);
    // #proj-runtime:#80: non-interrupting pushes (rebind, reconnect resend,
    // older servers) stay idle-safe for the foreground turn while ignoring
    // background tasks for explicit agent config drift. Immediate mid-turn
    // interrupts arrive via `agent:config` `{ interrupt: true }` paired with
    // server `resetAgent` (`applyConfig`).
    const hasAgentConfigDrift = drift.some((kind) => kind !== "features" && kind !== "credential_account");
    const idleOptions: AgentIdleOptions = {
      ...(hasAgentConfigDrift ? { ignoreBackgroundTasks: true } : {}),
      ...(nextSessionTakesInbox ? { ignoreUntoldInbox: true } : {}),
    };
    agent.specRestartPendingSinceMs = hasAgentConfigDrift ? agent.specRestartPendingSinceMs ?? this.now() : null;
    let notIdle = this.agentNotIdle(agent, session, idleOptions);
    // Worker v1: a config change waits for the parent's live Workers (a
    // restart takes them back), up to its cap; past it, only Workers no
    // longer hold it, and the restart takes them back.
    if (notIdle === "workers_running" && agent.specRestartPendingSinceMs !== null) {
      const waitedMs = this.now() - agent.specRestartPendingSinceMs;
      if (waitedMs >= (this.deps.specRestartWorkersCapMs ?? SPEC_RESTART_WORKERS_CAP_MS)) {
        notIdle = this.agentNotIdle(agent, session, { ...idleOptions, ignoreWorkers: true });
        if (notIdle === null) {
          this.deps.recordEvent("daemon.agent.spec_restart_workers_cap", {
            agentId: agent.agentId,
            launchId: agent.launchId ?? undefined,
            session_id: session.id,
            drift: drift.join(","),
            workers: this.deps.liveWorkerCount?.(agent.agentId) ?? 0,
            waited_ms: waitedMs,
            host: "oar",
          });
        }
      }
    }
    const long = this.idleHolds.observe(agent.agentId, agent.processInstanceId, "spec_restart", notIdle, this.now());
    if (long) {
      this.deps.recordEvent("daemon.agent.idle_hold_long", {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: agent.runtimeId,
        gate: long.gate,
        reason: long.reason,
        held_ms: long.heldMs,
        stage: long.stage,
        host: "oar",
      });
    }
    if (notIdle !== null) {
      // #proj-runtime:#108: no restart at the cap here. This host's
      // `delivery_in_flight` is held deliveries (`pending`/`carried`), each
      // under its own hold with its own end, and ending the session would
      // drop them until the next message; a running turn tells the owner
      // through `waitNotice` like the legacy host.
      this.armReconcileSweep();
      return true;
    }
    // Kinds only: never an env var's (or any other) key or value.
    this.deps.recordEvent("daemon.agent.spec_restart_stop", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      session_id: session.id,
      drift: drift.join(","),
      ...(featureKeys.length > 0 ? { changed_keys: featureKeys.join(",") } : {}),
      trigger,
      host: "oar",
    });
    logger.info(`[Agent ${agent.agentId}] Ending idle OAR session for a new runtime spec (${drift.join(", ")}; session ${session.id}, ${trigger}); the next start runs on it`);
    // Reconciler step 10b: planned as the legacy host's spec (cold-idle) stop:
    // clean, and idle with nothing held, the next wake.
    const { plan } = this.planEnd(agent, session, "cold_idle_recycle", null);
    if (drift.includes("credential_account") && plan.start === "now" && (agent.pending.length > 0 || agent.carried.length > 0)) {
      // Reconciler step 15: held deliveries the old account could not run
      // start the agent again at once on the same session (the stall
      // replacement's restart), as the legacy host's close does.
      this.restartAfterEnd(agent, plan, "credential_account", 0, () => { void this.endSession(agent, "spec_restart"); });
      return true;
    }
    // As a stop that keeps the session: no status or activity; the next
    // delivery finds no process and the Server starts the agent again. That
    // refusal (the legacy host's) reports a start, not a runtime that needs
    // a restart (reconciler step 11c).
    this.specHandbacks.mark(agent.agentId);
    void this.endSession(agent, "spec_restart");
    return true;
  }

  /**
   * Reconciler step 8a (`chooseSession`): `config` without its session when
   * it started on another runtime, or is a Codex session that started on
   * another model (step 7, SessionSpecMemory, either host's): this start
   * opens a new one. For runtimes where compaction failure sticks to the
   * session (`compactionFailure === "sticks_to_session"`, e.g. Pi), refuses to
   * resume once the compaction failure threshold is reached (`session_needs_reset`).
   */
  private withoutSessionStartedOnOtherSpec(agent: HostedAgent, config: AgentConfig): AgentConfig {
    if (!config.sessionId) return config;
    const stuckFailures = agent.driver.session.compactionFailure === "sticks_to_session"
      ? this.compactionFailureLedger.needsReset(agent.agentId, config.sessionId, config.model ?? null)
      : null;
    const choice = chooseSession({
      sessionId: config.sessionId,
      // #oar-raft:#10: a Cursor CLI session cannot be resumed by the Cursor SDK.
      specDrop: this.sessionSpecs.sessionToDrop(agent.agentId, config.sessionId, runtimeSpecOf(config))
        ?? runtimeHostSessionDrop(config.runtime, config.sessionId, "oar"),
      stuckFailures,
    });
    if (choice.kind === "refuse") {
      this.deps.recordEvent("daemon.agent.start.session_needs_reset", {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: config.runtime,
        model: config.model,
        consecutive_failures: choice.failures,
        host: "oar",
      }, "error");
      const err = new RuntimeSessionNeedsResetError({ runtimeId: config.runtime, failures: choice.failures });
      const failHere = `${err.message}. ${formatRuntimeResetSessionGuidance()}`;
      throw new HandBack("session_needs_reset", undefined, { cause: err, failHere, failHereReason: "session_needs_reset" });
    }
    if (choice.kind !== "new" || choice.reason !== "spec_drop") return config;
    const priorRuntime = this.sessionSpecs.sessionOf(agent.agentId)?.runtime ?? config.runtime ?? "claude";
    this.lastSessions.write(agent.agentId, priorRuntime, config.sessionId);
    const reason = choice.dropReason;
    logger.info(`[Agent ${agent.agentId}] Not resuming session ${config.sessionId}: it started on ${sessionDropReasonText(reason)}; a new session starts`);
    this.deps.recordEvent("daemon.agent.session_dropped_for_spec", { agentId: agent.agentId, launchId: agent.launchId ?? undefined, reason, host: "oar" });
    if (reason === "runtime_host_changed") this.noteCursorSessionMigrated(agent, config.sessionId);
    return { ...config, sessionId: null };
  }

  /**
   * Task #113: `config` without its Codex thread when the thread was created
   * under another Codex access mode (or, in Auto or Inherit, one the record
   * can't prove): Codex resumes a thread with its saved sandbox, whatever the
   * app-server's `-c sandbox_mode` says. Fails closed (codexThreadAccess.ts).
   * Stays when OAR sends per-thread overrides on resume: Raft owns this layer.
   */
  private withoutCodexThreadOfOtherAccess(agent: HostedAgent, config: AgentConfig, workingDirectory: string): AgentConfig {
    if ((config.runtime || "claude") !== "codex") {
      agent.codexLaunchMode = undefined;
      return config;
    }
    const access = runtimeConfigCodexAccess(hydrateRuntimeConfig(config));
    const launch: CodexLaunchMode = access === "inherit"
      ? { mode: "inherit", configHash: codexInheritConfigHash(config, workingDirectory) }
      : { mode: access ?? "full" };
    agent.codexLaunchMode = launch;
    if (!config.sessionId) return config;
    const decision = codexResumeDecision(agent.agentId, config.sessionId, launch, this.codexThreadAccess);
    if (decision.resume) return config;
    this.lastSessions.write(agent.agentId, "codex", config.sessionId);
    logger.info(`[Agent ${agent.agentId}] Not resuming Codex thread ${config.sessionId} (${decision.reason}): it may run under another Codex access mode; a new thread starts`);
    this.deps.recordEvent("daemon.agent.session_dropped_for_codex_access", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      reason: decision.reason,
      codex_access: launch.mode,
      host: "oar",
    });
    return { ...config, sessionId: null };
  }

  /**
   * #oar-raft:#10: the agent's Cursor CLI session is left behind because
   * Cursor now runs through the SDK. Reported at the commit
   * (`reportCursorSessionMigrated`).
   */
  private noteCursorSessionMigrated(agent: HostedAgent, sessionId: string): void {
    agent.migratedFromSessionId = sessionId;
  }

  /**
   * #oar-raft:#10, at the commit of a session that replaced a Cursor CLI
   * session: not an error. The server forgets the old session, and the
   * agent's Activity Log says a new session started because of the move.
   * Once per old session in this daemon (a restart of the same start plans
   * it again); after that the server holds the SDK's session.
   */
  private reportCursorSessionMigrated(agent: HostedAgent): void {
    const notice = agent.sessionNotice;
    if (notice) {
      agent.sessionNotice = undefined;
      this.publish(agent, "working", "Starting a new session…", "starting", [notice]);
    }
    const sessionId = agent.migratedFromSessionId;
    if (!sessionId) return;
    agent.migratedFromSessionId = undefined;
    const key = `${agent.agentId}\u0000${sessionId}`;
    if (this.cursorMigrationsNoted.has(key)) return;
    this.cursorMigrationsNoted.add(key);
    if (this.cursorMigrationsNoted.size > CURSOR_MIGRATIONS_NOTED_MAX) {
      const oldest = this.cursorMigrationsNoted.values().next().value;
      if (oldest !== undefined) this.cursorMigrationsNoted.delete(oldest);
    }
    this.deps.recordEvent("daemon.agent.oar.cursor_session_migrated", { agentId: agent.agentId, launchId: agent.launchId ?? undefined, runtime: "cursor" });
    this.deps.sendToServer({ type: "agent:session:invalidate", agentId: agent.agentId, sessionId, ...(agent.launchId ? { launchId: agent.launchId } : {}), reason: "runtime_host_migration" });
    this.publish(agent, "working", "Starting a new Cursor session…", "starting", [{
      kind: "system",
      title: "New Cursor session",
      text: CURSOR_SESSION_MIGRATED_TEXT,
    }]);
  }

  /** The agentIdle.ts facts of a committed session: its running subagents are background tasks; a handover in flight is a delivery in flight. */
  private agentNotIdle(agent: HostedAgent, session: Session, options: AgentIdleOptions = {}): AgentNotIdleReason | null {
    const idle = this.agentIdleFacts(agent, session, options);
    return agentNotIdleReason(idle.facts, idle.options);
  }

  /** A stop-wait's predicate (agentStopWaitReason, a drain's quiet): idle, or not runnable with no turn in flight. */
  private agentStopWait(agent: HostedAgent, session: Session, options: AgentIdleOptions = {}): AgentStopWait {
    const idle = this.agentIdleFacts(agent, session, options);
    return agentStopWaitReason(idle.facts, this.agentRunnableFacts(agent, true), idle.options);
  }

  /**
   * agentNotRunnableReason's facts: an invalid record or an exhausted quota
   * on the agent's credential (the ledger both hosts share). This host has
   * no runtime binding fence: a runtime change ends its session (reconcileSpec).
   */
  private agentRunnableFacts(agent: HostedAgent, processAlive: boolean): AgentRunnableFacts {
    const limit = this.activeProviderLimit(agent);
    return {
      processAlive,
      credentialInvalid: this.activeCredentialInvalid(agent) !== null,
      // Hopeless only if it outlasts any drain; a short wait is merely slow.
      quotaExhausted: limit?.record.providerLimitKind === "quota_exhausted" && limit.record.untilMs - this.now() >= AGENT_DRAIN_MAX_DEADLINE_MS,
      runtimeMismatch: false,
    };
  }

  /** The agentIdle.ts facts of a committed session, and the options they are read with. */
  private agentIdleFacts(agent: HostedAgent, session: Session, options: AgentIdleOptions): { facts: AgentIdleFacts; options: AgentIdleOptions } {
    // A delivery held for the agent's credential (a provider limit's wait, an
    // invalid credential) is no work this session is doing or about to do;
    // counting it held every idle-gated step until the limit reset (#triage:#263).
    if (this.deliveryHold(agent) !== null) options = { ...options, ignoreUntoldInbox: true };
    return {
      facts: {
        turnEnded: session.status().value.kind === "idle",
        backgroundTasks: agent.taskRows.runningCount() + this.activePostTurnToolCount(agent),
        liveWorkers: this.deps.liveWorkerCount?.(agent.agentId) ?? 0,
        crossRuntimeWorkers: this.deps.liveCrossRuntimeWorkerCount?.(agent.agentId),
        unconsumedStdin: agent.flushing ? 1 : 0,
        // Never written into a running turn behind OAR's back: an after_turn
        // launch holds it here, a steer goes into the turn OAR reports running.
        queuedInputPending: false,
        untoldInbox: agent.pending.length > 0 || agent.carried.length > 0,
        // A tracked mention is settled when the runtime takes it; one not taken is still held.
        trackedMentionOpen: false,
      },
      options,
    };
  }

  /**
   * Reconciler step 13 (agentDrain.ts): hold deliveries, reminders, notices
   * and spawns, and resolve once every committed session is quiet or the
   * deadline passed. Stops nothing.
   */
  beginDrain(options: AgentDrainOptions): Promise<AgentDrainSummary> {
    return this.drain.begin(options);
  }

  /** Reconciler step 13: stop holding; held deliveries are handed over, held starts spawn. Step 14: `agentId` ends that agent's drain only. */
  endDrain(agentId?: string): void {
    this.drain.end(agentId);
  }

  /** Reconciler step 13: the drain's progress now (the machine-wide one, or `agentId`'s); null when that drain does not hold. */
  drainProgress(agentId?: string): AgentDrainProgress | null {
    return this.drain.progress(agentId);
  }

  /** #140: every agent's quiet now, as a drain judges it, without a drain (read-only). */
  quietNow(): AgentDrainProgress {
    return this.computeDrainProgress(null);
  }

  /**
   * Committed sessions that are not quiet (idle without the held deliveries;
   * one that cannot run with no turn in flight is quiet, agentStopWaitReason),
   * and launches past the drain's hold (spawning: their first turn comes,
   * unless the agent cannot run). A start held before its spawn, or one
   * being stopped, is not waited for.
   */
  private computeDrainProgress(only: string | null): AgentDrainProgress {
    const notQuiet: AgentDrainNotQuiet[] = [];
    const notRunnable: AgentDrainNotRunnable[] = [];
    let live = 0;
    for (const agent of this.agents.values()) {
      if (only !== null && agent.agentId !== only) continue;
      if (agent.stopping) continue;
      if (agent.committed && agent.session) {
        live += 1;
        const wait = this.agentStopWait(agent, agent.session, { ignoreUntoldInbox: true });
        if (wait.notIdle) notQuiet.push({ agentId: agent.agentId, reason: wait.notIdle });
        else if (wait.notRunnable && wait.settled) notRunnable.push({ agentId: agent.agentId, reason: wait.notRunnable, settled: wait.settled });
      } else if (agent.pastDrainHold) {
        live += 1;
        // No turn runs yet: a first turn that cannot run is not waited for.
        const reason = agentNotRunnableReason(this.agentRunnableFacts(agent, true));
        if (reason) notRunnable.push({ agentId: agent.agentId, reason, settled: "agent_busy" });
        else notQuiet.push({ agentId: agent.agentId, reason: "agent_busy" });
      }
    }
    return { live, notQuiet, notRunnable };
  }

  /**
   * The drain ended without a shutdown: the held deliveries are handed over
   * as at a turn end (the dedup by message id drops one the runtime already
   * took); the held starts go on by themselves (`startsReleased`).
   * Step 14 (`only`, a /migrate source): that agent's only; one the
   * migration stopped first has nothing left here to hand over.
   */
  private releaseDrainHeld(only: string | null): void {
    let flushed = 0;
    for (const agent of [...this.agents.values()]) {
      if (only !== null && agent.agentId !== only) continue;
      if (!this.isCurrent(agent) || !agent.committed || !agent.session || agent.pending.length === 0) continue;
      flushed += 1;
      void this.flushPending(agent, agent.session);
    }
    // An idle agent whose reminder the drain refused: one more idle edge
    // (notifyWorkingToIdle skips one that is no longer idle with nothing held).
    const refusedReminders = [...this.drainRefusedIdleNotices].filter((agentId) => only === null || agentId === only);
    for (const agentId of refusedReminders) this.drainRefusedIdleNotices.delete(agentId);
    let remindersAskedAgain = 0;
    for (const agentId of refusedReminders) {
      const agent = this.agents.get(agentId);
      if (!agent || !this.isCurrent(agent) || !agent.committed || !agent.session) continue;
      if (agent.pending.length > 0 || agent.flushing || agent.session.status().value.kind !== "idle") continue;
      remindersAskedAgain += 1;
      this.notifyWorkingToIdle(agent, agent.session);
    }
    this.deps.recordEvent("daemon.agent.drain.released", { host: "oar", flushed_agents: flushed, reminders_asked_again: remindersAskedAgain, ...(only === null ? {} : { agentId: only }) });
  }

  /**
   * The backstop for a held session whose idle edge was missed, for a
   * session with deliveries waiting whose stall deadline was missed, and for
   * a session that may turn cold idle (`coldIdleCandidate`: a session turns
   * cold with no event); runs only while one is.
   */
  private armReconcileSweep(): void {
    if (this.reconcileSweep) return;
    this.reconcileSweep = setInterval(() => {
      let held = false;
      for (const agent of [...this.agents.values()]) {
        const specHeld = this.reconcile(agent, "sweep");
        if (this.isCurrent(agent) && (specHeld || (agent.committed && agent.pending.length > 0) || this.coldIdleCandidate(agent) || this.idleStopCandidate(agent))) held = true;
      }
      if (!held) this.clearReconcileSweep();
    }, Math.max(1, this.deps.featuresSweepMs ?? COLD_IDLE_SWEEP_MS));
    this.reconcileSweep.unref?.();
  }

  private clearReconcileSweep(): void {
    if (this.reconcileSweep) clearInterval(this.reconcileSweep);
    this.reconcileSweep = null;
  }

  /**
   * The one reconcile entry of a committed session (reconciler steps 6, 7
   * and 9): health first, then the runtime spec. A session stalled with
   * deliveries waiting is ended at once and started again for them
   * (`reconcileHealth`); one that drifted from its spec is ended once idle
   * (`reconcileSpec`). `trigger` is only traced. Returns whether the session
   * has drifted from its spec (the sweep keeps running for it).
   */
  private reconcile(agent: HostedAgent, trigger: RuntimeSpecReconcileTrigger): boolean {
    if (agent.last.activityKind === "working" && agent.last.detailKind === "subagent_activity" && this.mainTurnIsQuiet(agent)) {
      this.syncQuietTurnStatus(agent);
    }
    // Reconciler step 13: every edge that can make a session idle can make it quiet.
    this.drain.check();
    if (this.reconcileHealth(agent, trigger)) return false;
    const specHeld = this.reconcileSpec(agent, trigger);
    // RFC 070 step 8b on this host (#proj-runtime:#54): a spec stop goes first.
    if (!specHeld) this.reconcileColdIdle(agent, trigger);
    return specHeld;
  }

  /**
   * Wake recycle reaches a long-lived session only through a start, so a
   * cold session is ended (RFC 070 step 8b, the legacy host's cold-idle
   * stop): idle past the cold gap, context past the threshold, by the
   * session summary's facts, and idle as the legacy host reads it (no turn,
   * background task or sub-agent, delivery held or being written), never
   * while compacting. The session is kept: the next delivery finds no
   * process, the Server starts the agent, and the start's recycle decision
   * (planWakeSessionRecycle, from the same summary) starts it fresh with a
   * briefing, for a session whose summary supplies the facts
   * (`summarySuppliesResumeFacts`: OAR declares the context size for its
   * installation).
   */
  private reconcileColdIdle(agent: HostedAgent, trigger: RuntimeSpecReconcileTrigger): void {
    const session = agent.session;
    const recycle = Boolean(session) && this.coldIdleCandidate(agent);
    const idleStop = Boolean(session) && this.idleStopCandidate(agent);
    if (!session || (!recycle && !idleStop)) {
      this.idleHolds.forget(agent.agentId, "cold_idle");
      return;
    }
    // A session turns cold with no event: the sweep looks again while it may.
    this.armReconcileSweep();
    if (agent.steerHold.compacting) return;
    const config = this.agentConfig(agent);
    const facts = sessionSummaryResumeFacts(agent.summary?.current() ?? null, session.id);
    // Unknown facts (no context reported yet, a turn running) are never cold.
    if (!facts || facts.lastActivityAtMs === null) return;
    const status = session.status().value;
    // #proj-runtime:#87: outside-turn output (OAR #953 idle `status.activity`)
    // refreshes the idle clock even when no new OAR turn opened.
    const lastActivityAtMs = Math.max(facts.lastActivityAtMs, status.kind === "idle" ? (status.activity?.lastEventAt ?? 0) : 0);
    const nowMs = this.now();
    if (recycle) {
      const gate = coldIdleGate({
        config,
        liveSessionId: session.id,
        lastEventAtMs: lastActivityAtMs,
        runtimeCliVersion: COLD_IDLE_RUNTIME_VERSION_FLOORS[agent.runtimeId]
          ? this.deps.detectedRuntimeCliVersion?.(agent.runtimeId)
          : undefined,
        priorRecycleFailed: this.wakeRecycleFailures.hasFailed(agent.agentId, session.id),
        nowMs,
      });
      if (!gate.pass && gate.reason === "prior_recycle_start_failed" && this.wakeRecycleFailures.noteYield(agent.agentId, session.id, "cold_idle")) {
        this.deps.recordEvent("daemon.agent.wake_recycle.yielded", {
          agentId: agent.agentId,
          runtime: agent.runtimeId,
          gate: "cold_idle",
          reason: "prior_recycle_start_failed",
          host: "oar",
        });
      }
      const verdict = gate.pass ? decideColdIdle(facts, { config: gate.config, lastEventAtMs: lastActivityAtMs, nowMs }) : null;
      if (verdict?.cold && this.mayEndIdleSession(agent, session)) {
        this.deps.recordEvent("daemon.agent.cold_idle_stop", {
          agentId: agent.agentId,
          launchId: agent.launchId ?? undefined,
          session_id: session.id,
          idle_ms: verdict.idleMs,
          prior_context_tokens: verdict.priorContextTokens,
          ...recycleThresholdTraceAttrs(verdict.thresholds),
          notified_unread_count: 0,
          trigger,
          host: "oar",
        });
        logger.info(`[Agent ${agent.agentId}] Ending cold idle OAR session (idle ${Math.round(verdict.idleMs / 60_000)}m, ~${Math.round(verdict.priorContextTokens / 1000)}k context, session ${session.id}, ${trigger}); the next wake decides resume vs fresh briefing`);
        this.endIdleSession(agent, session, "cold_idle_recycle");
        return;
      }
    }
    // #proj-runtime:#63: an idle process past IDLE_PROCESS_STOP_MS is stopped
    // whatever its context; the next wake resumes the same thread (below the
    // recycle threshold the start's recycle decision resumes).
    if (!idleStop) return;
    const idleMs = nowMs - Math.max(lastActivityAtMs, agent.lastEventAtMs ?? agent.openedAtMs ?? nowMs);
    if (idleMs < idleProcessStopMs(this.agentConfig(agent).envVars) || !this.mayEndIdleSession(agent, session)) return;
    // Nothing held: a delivery waiting out a usage limit or a sign-in is
    // handed over when it ends, and a stop now would drop that hand-over
    // (it would wait for the next message instead).
    if (agent.pending.length > 0 || agent.carried.length > 0) return;
    this.deps.recordEvent("daemon.agent.idle_process_stop", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      session_id: session.id,
      idle_ms: idleMs,
      prior_context_tokens: facts.lastContextTokens ?? undefined,
      trigger,
      host: "oar",
    });
    logger.info(`[Agent ${agent.agentId}] Stopping idle ${agent.runtimeId} process (idle ${Math.round(idleMs / 60_000)}m, session ${session.id}, ${trigger}); the next wake resumes it`);
    this.endIdleSession(agent, session, "idle_process_stop");
  }

  /**
   * Idle as the legacy host reads it (no turn, background task or sub-agent,
   * open outside-turn tool call, delivery held or being written). Ending the
   * session kills its running tasks, so a task with no end holds it however
   * long it has been silent (this host has no process-tree check to confirm it ended).
   */
  private mayEndIdleSession(agent: HostedAgent, session: Session): boolean {
    if (this.codexRealtime.isActive(agent.agentId)) return false;
    if (this.agentNotIdle(agent, session) !== null) return false;
    if (agent.openToolCalls.size > 0) return false;
    return agent.taskRows.runningCount(Number.POSITIVE_INFINITY) === 0 && this.activePostTurnToolCount(agent) === 0;
  }

  /**
   * Planned as the spec stop is: clean, the session kept, and the next
   * delivery's start is the Server's (no status, no activity); that start's
   * recycle decision (planWakeSessionRecycle) resumes or starts fresh. The
   * handback is parked: that delivery may be hours away, and its refusal
   * reports the agent waking, not an unavailable runtime (`park`).
   */
  private endIdleSession(agent: HostedAgent, session: Session, reason: "cold_idle_recycle" | "idle_process_stop"): void {
    this.planEnd(agent, session, "cold_idle_recycle", null);
    this.specHandbacks.park(agent.agentId);
    void this.endSession(agent, reason);
  }

  /** Whether the sweep should keep looking at this session for the idle process stop (#63). */
  private idleStopCandidate(agent: HostedAgent): boolean {
    if (!this.isCurrent(agent) || !agent.committed || !agent.session || agent.stopping) return false;
    if (!IDLE_PROCESS_STOP_RUNTIMES.has(agent.runtimeId)) return false;
    return idleProcessStopMs(this.agentConfig(agent).envVars) > 0;
  }

  /** Whether the sweep should keep looking at this session for cold idle (reconcileColdIdle's cheap half). */
  private coldIdleCandidate(agent: HostedAgent): boolean {
    if (!this.isCurrent(agent) || !agent.committed || !agent.session || agent.stopping) return false;
    const config = this.agentConfig(agent);
    if (!summarySuppliesResumeFacts(agent.runtimeId, agent.sessionCapabilities?.contextUsage)) return false;
    return resolveWakeRecycleConfig(config.envVars).enabled;
  }

  /**
   * Reconciler step 9 (rule 3, E2; rows C14 and D6): the session's health,
   * decided by the legacy host's own rule (stalledWithWork.ts) from OAR's
   * facts (`stalledWithWorkFacts`). Broken (stalled with deliveries waiting)
   * ends the session at once, whatever its turn, and starts the agent again
   * on it with those deliveries (`replaceStalledSession`). Not broken with
   * only time missing arms the one stall deadline; deliveries waiting keep
   * the sweep running. Returns whether a stall replacement began.
   */
  private reconcileHealth(agent: HostedAgent, trigger: RuntimeSpecReconcileTrigger): boolean {
    const session = agent.session;
    if (!this.isCurrent(agent) || !agent.committed || !session) {
      this.clearStallDeadline(agent);
      return false;
    }
    const facts = this.stalledWithWorkFacts(agent, session);
    const verdict = stalledWithWork(facts, this.stallThresholds);
    if (!verdict.broken) {
      if (verdict.reason === "runtime_not_restartable") {
        const cap = this.checkOpenToolCap(agent, session, facts, trigger);
        if (cap.kind === "stopping") {
          this.clearStallDeadline(agent);
          return true;
        }
        if (cap.kind === "deadline") {
          this.armStallDeadline(agent, session, cap.inMs);
          if (facts.inboxLength > 0) this.armReconcileSweep();
          return false;
        }
      }
      if (verdict.deadlineInMs !== undefined) this.armStallDeadline(agent, session, verdict.deadlineInMs);
      else this.clearStallDeadline(agent);
      if (facts.inboxLength > 0) this.armReconcileSweep();
      return false;
    }
    this.clearStallDeadline(agent);
    const streak = this.stalledReplacements.get(agent.agentId);
    if (streak.count >= STALLED_REPLACEMENT_MAX_STREAK) {
      this.giveUpStalledReplacement(agent, trigger, streak, facts.staleForMs);
      return false;
    }
    this.replaceStalledSession(agent, session, trigger, facts.staleForMs, this.stalledReplacements.note(agent.agentId));
    return true;
  }

  /**
   * stalledWithWork's facts, read from OAR. A fact OAR cannot give counts as
   * not stalled (prefer holding a session longer over killing a long tool):
   * - inbox: the deliveries this host holds for the session (`pending`);
   *   nothing is ever written behind OAR's back (`after_turn` holds busy
   *   deliveries here, a steer that lands is taken). An app Inbox notice is
   *   one of them (notifyAgentAppInbox), so none waits outside `pending`.
   * - turn: OAR's status is `running`; a stop underway: this host ends the
   *   session, or a turn abort is in flight (OAR's `stop.pendingAbortIds`).
   * - holds: the credential's provider limit (and its wait) or invalid record.
   * - delivery mode: a launch that steers (`busyDelivery: "now"`) takes input
   *   into a running turn as a stdin runtime does (`direct`); `after_turn`
   *   holds it for the next turn, as a non-stdin runtime (alive: no exit seen,
   *   which would have released the agent), so the longer alive threshold
   *   applies and any open tool holds it.
   * - open tools: the root's tool calls started and not ended. No diagnostic
   *   snapshots and no stdin-broken evidence on OAR: an open tool is never
   *   proven idle.
   * - silence: since OAR status's `lastEventAt` (the receipt of the session's
   *   latest record, child agents' included, the same clock as the
   *   "No runtime output" report), never before the turn's start.
   */
  private stalledWithWorkFacts(agent: HostedAgent, session: Session): StalledWithWorkFacts {
    const status = session.status().value;
    const running = status.kind === "running";
    const steers = launchSteers(agent.launch, session);
    const lastProgressAt = running ? this.turnProgressAtMs(agent, status) : null;
    return {
      inboxLength: agent.pending.length,
      appInboxNoticeWaiting: false,
      turnInProgress: running,
      recoveryUnderway: agent.stopping || agent.openToolCapAbortGrace !== null || (running && (status.stop?.pendingAbortIds.length ?? 0) > 0),
      deliveryHold: this.stalledWithWorkDeliveryHold(agent),
      supportsStdinNotification: steers,
      busyDeliveryMode: steers ? "direct" : "none",
      hasSession: Boolean(session.id),
      outstandingToolUses: agent.openToolCalls.size,
      hasDirectStdinRecoveryEvidence: false,
      openToolHoldsNoLiveWork: false,
      processAlive: true,
      runtimeProgressIsStale: false,
      staleForMs: lastProgressAt === null ? 0 : Math.max(0, this.now() - lastProgressAt),
    };
  }

  /** Why the session's deliveries wait on purpose (stalledWithWork's `deliveryHold`): the holds `handOff` holds them for. */
  private stalledWithWorkDeliveryHold(agent: HostedAgent): StalledWithWorkDeliveryHold | null {
    const hold = this.deliveryHold(agent);
    if (hold) return hold.kind;
    if (this.drain.holds(agent.agentId) || this.serverDisconnected || this.reconnectRevalidatingAgents.has(agent.agentId)) return "drain";
    return agent.providerLimitWait ? "provider_limit" : null;
  }

  /**
   * One timer per launch, at the moment its held deliveries would cross the
   * stall threshold (stalledWithWork's `deadlineInMs`). It only decides the
   * agent again (`stall_deadline`): after progress that decision finds it
   * recent and arms the next deadline; with nothing held it arms none.
   * Cleared at the release.
   */
  private armStallDeadline(agent: HostedAgent, session: Session, delayMs: number): void {
    this.clearStallDeadline(agent);
    const timer = setTimeout(() => {
      if (agent.stallDeadline !== timer) return;
      agent.stallDeadline = null;
      if (!this.isCurrent(agent) || agent.session !== session) return;
      this.reconcile(agent, "stall_deadline");
    }, Math.max(0, delayMs));
    timer.unref?.();
    agent.stallDeadline = timer;
  }

  private clearStallDeadline(agent: HostedAgent): void {
    if (agent.stallDeadline) clearTimeout(agent.stallDeadline);
    agent.stallDeadline = null;
  }

  private clearOpenToolCapAbortGrace(agent: HostedAgent): void {
    if (agent.openToolCapAbortGrace) clearTimeout(agent.openToolCapAbortGrace.timer);
    agent.openToolCapAbortGrace = null;
  }

  private recordOpenToolCapInterrupt(
    agent: HostedAgent,
    ctx: { toolName: string; silentMs: number; queuedCount: number },
    method: "abort" | "replace",
  ): void {
    this.deps.recordEvent("daemon.runtime.stall.cap_interrupt", {
      ...this.stallTraceAttrs(agent),
      tool_kind: ctx.toolName,
      silent_ms_bucket: bucketMs(ctx.silentMs),
      queued_count: ctx.queuedCount,
      method,
    });
  }

  private finishOpenToolCapAbortOnTurnEnd(agent: HostedAgent): void {
    const grace = agent.openToolCapAbortGrace;
    if (!grace) return;
    this.clearOpenToolCapAbortGrace(agent);
    this.recordOpenToolCapInterrupt(agent, grace, "abort");
  }

  /**
   * #proj-raft-computer:#183 step 3: the open tool cap on OAR. Reads the live
   * server feature `openToolCap` (`open_tool_cap_v1`) and feeds OAR's stall
   * facts to the shared `openToolCapVerdict`. Once per turn, interrupts the
   * turn via `session.abort()` (keeping the session alive), falling back to
   * session replacement (resuming the session id) if `abort()` is refused or
   * the turn does not end within `openToolCapAbortGraceMs` (2 min).
   */
  private checkOpenToolCap(
    agent: HostedAgent,
    session: Session,
    facts: StalledWithWorkFacts,
    trigger: RuntimeSpecReconcileTrigger,
  ): { kind: "none" } | { kind: "deadline"; inMs: number } | { kind: "stopping" } {
    if ((agent.serverFeatures ?? agent.request.config).openToolCap !== true) return { kind: "none" };
    if (agent.openToolCapStoppedTurn === agent.turnStarts) return { kind: "none" };
    const verdict = openToolCapVerdict(facts, this.openToolCapMs);
    if (!verdict.fire) {
      return verdict.deadlineInMs !== undefined ? { kind: "deadline", inMs: verdict.deadlineInMs } : { kind: "none" };
    }
    agent.openToolCapStoppedTurn = agent.turnStarts;
    const oldestEntry = agent.openToolCalls.entries().next().value as [string, { name: string; startedAtMs: number }] | undefined;
    const callId = oldestEntry?.[0] ?? null;
    const toolName = oldestEntry?.[1].name ?? "unknown";
    const queuedCount = facts.inboxLength + (facts.appInboxNoticeWaiting ? 1 : 0);
    const notice = formatOpenToolCapNotice(toolName, callId, verdict.capMs, queuedCount);
    this.openToolCapNotices.set(agent.agentId, notice);
    logger.warn(
      `[Agent ${agent.agentId}] ${runtimeDisplayName(agent.runtimeId)} OAR tool call ${toolName} silent for ${Math.round(verdict.silentMs / 60_000)} min with ${queuedCount} queued; stopping the turn (open tool cap, ${trigger})`,
    );
    void this.capInterruptTurn(agent, session, { trigger, toolName, silentMs: verdict.silentMs, queuedCount, notice });
    return { kind: "stopping" };
  }

  private async capInterruptTurn(
    agent: HostedAgent,
    session: Session,
    ctx: { trigger: RuntimeSpecReconcileTrigger; toolName: string; silentMs: number; queuedCount: number; notice: AxSurfaceText },
  ): Promise<void> {
    const turnStartsAtCall = agent.turnStarts;
    const turnEndsAtCall = agent.turnEnds;
    agent.abortRequested = true;
    const aborted = await session.abort().catch(() => ({ kind: "rejected" as const, code: "error" as const }));
    if (!this.isCurrent(agent) || agent.session !== session || agent.stopping) return;

    if (aborted.kind === "accepted") {
      // Turn already ended while abort() was resolving.
      if (agent.turnEnds !== turnEndsAtCall || agent.turnStarts !== turnStartsAtCall || session.status().value.kind !== "running") {
        this.recordOpenToolCapInterrupt(agent, ctx, "abort");
        return;
      }
      this.clearOpenToolCapAbortGrace(agent);
      const timer = setTimeout(() => {
        if (agent.openToolCapAbortGrace?.timer !== timer) return;
        agent.openToolCapAbortGrace = null;
        if (!this.isCurrent(agent) || agent.session !== session || agent.stopping) return;
        if (session.status().value.kind !== "running") return;
        this.replaceOpenToolCapSession(agent, session, ctx, "abort_grace_expired");
      }, Math.max(0, this.openToolCapAbortGraceMs));
      timer.unref?.();
      agent.openToolCapAbortGrace = {
        timer,
        toolName: ctx.toolName,
        silentMs: ctx.silentMs,
        queuedCount: ctx.queuedCount,
        notice: ctx.notice,
      };
      return;
    }

    agent.abortRequested = false;
    // If the turn ended on its own before abort() ran, drop the unused notice without replacing the session.
    if (session.status().value.kind !== "running" || agent.turnEnds !== turnEndsAtCall) {
      if (this.openToolCapNotices.get(agent.agentId) === ctx.notice) this.openToolCapNotices.delete(agent.agentId);
      return;
    }
    this.replaceOpenToolCapSession(agent, session, ctx, "abort_rejected");
  }

  private replaceOpenToolCapSession(
    agent: HostedAgent,
    session: Session,
    ctx: { trigger: RuntimeSpecReconcileTrigger; toolName: string; silentMs: number; queuedCount: number },
    fallbackReason: "abort_grace_expired" | "abort_rejected",
  ): void {
    const runtimeLabel = runtimeDisplayName(agent.runtimeId);
    logger.warn(
      `[Agent ${agent.agentId}] ${runtimeLabel} OAR open-tool-cap abort fallback (${fallbackReason}); replacing session and resuming ${session.id}`,
    );
    this.recordOpenToolCapInterrupt(agent, ctx, "replace");
    this.publish(agent, "working", `Restarting ${runtimeLabel} runtime after open tool cap`, "stalled_recovery");
    const { plan } = this.planEnd(agent, session, "stalled_recovery", null);
    this.restartAfterEnd(agent, plan, "stalled_recovery", 0, () => { void this.endSession(agent, "stalled_recovery"); });
  }

  /** The legacy host's process identity attrs, so one query finds both hosts' rows. */
  private stallTraceAttrs(agent: HostedAgent): Record<string, unknown> {
    const runtimeContext = this.agentConfig(agent).runtimeContext;
    return {
      agent_id: agent.agentId,
      server_id: runtimeContext?.serverId,
      machine_id: runtimeContext?.machineId,
      launch_id: agent.launchId ?? undefined,
      process_instance_id: agent.processInstanceId,
      session_id: agent.session?.id,
      session_id_present: Boolean(agent.session?.id),
      runtime: agent.runtimeId,
      host: "oar",
    };
  }

  /**
   * E2 for a stall: the session is ended now (the stop that keeps it on the
   * server, as a spec restart ends it) and the agent started again on it with
   * the held deliveries (the legacy host's `restart_stall`). The deliveries
   * never leave the daemon: a plain one was acked on custody, so the server
   * has nothing left to send again, and it starts no agent on an exit; the
   * next start takes them in its first input, once.
   */
  private replaceStalledSession(agent: HostedAgent, session: Session, trigger: RuntimeSpecReconcileTrigger, staleForMs: number, streak: number): void {
    const { agentId } = agent;
    const runtimeLabel = runtimeDisplayName(agent.runtimeId);
    const queued = agent.pending.length;
    logger.warn(
      `[Agent ${agentId}] ${runtimeLabel} OAR session stalled for ${Math.max(1, Math.floor(staleForMs / 60_000))}m with ${queued} held deliver${queued === 1 ? "y" : "ies"}; ending it and starting again on it (${trigger})`,
    );
    this.deps.recordEvent("daemon.runtime.stall.recovery_action", {
      ...this.stallTraceAttrs(agent),
      action: "terminate_for_restart",
      outcome: "initiated",
      delay_ms_bucket: bucketMs(staleForMs),
      queued_messages_count: queued,
      trigger,
      streak,
    });
    this.publish(agent, "working", `Restarting stalled ${runtimeLabel} runtime for queued message`, "stalled_recovery");
    if (agent.recycledFromSessionId) {
      this.recordFailedWakeRecycleStart(agent, "stalled_before_ready");
    }
    // Reconciler step 10b: the daemon's own stop is planned as the legacy
    // host plans it (`stalled_recovery`: clean, start now with the held
    // work, on the same session). A stall replacement starts again even when
    // it held only transient notices (step 9).
    const { plan } = this.planEnd(agent, session, "stalled_recovery", null);
    this.restartAfterEnd(agent, plan, "stalled_recovery", 0, () => { void this.endSession(agent, "stalled_recovery"); });
  }

  /**
   * The start after a stall replacement or an exit (step 10b) could not run
   * on OAR (its resume was refused, the gate refused it, ...). Nothing runs
   * the agent: it is shown stopped, a held tracked mention is handed back so
   * the server wakes it (the router then picks the host), and the plain
   * deliveries stay unread on the server for that start, as after an exit
   * (chat; their app events are reported, `reportDroppedAppEvents`).
   */
  private restartFailed(agent: HostedAgent, outcome: Extract<OarStartOutcome, { kind: "fallback" }>, cause: OarRestartCause): void {
    const stall = cause === "stalled_recovery";
    const agentMissing = isRunnerCredentialAgentMissing(outcome.cause);
    this.deps.recordEvent(stall ? "daemon.agent.oar.stall_restart_failed" : "daemon.agent.oar.exit_restart_failed", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      reason: outcome.reason,
      held: outcome.held.length,
      cause,
      host: "oar",
      ...(agentMissing ? { agent_missing: true } : {}),
    }, "error");
    for (const held of outcome.held) {
      if (held.context.mentionDelivery) held.context.onRejectedNoProcess?.();
      held.settle(false);
    }
    // And the start inputs the restart was to rebuild (a wake its ended
    // session held in its first input, `restartAfterEnd`): no session takes them now.
    const { request } = outcome;
    const startInputs = [...(request.wakeMessage ? [request.wakeMessage] : []), ...(request.resumeMessages ?? [])];
    this.reportDroppedAppEvents(agent.agentId, request.launchId ?? null, "restart_failed", [
      ...outcome.held.flatMap((held) => held.droppedAppEventIds ?? []),
      ...this.startInputEventIds(request, startInputs),
    ]);
    if (this.agents.has(agent.agentId)) return;
    this.sendStatus(agent, "inactive");
    // The agent was deleted or moved off this Computer (404 agent_missing):
    // retire the stale local launch quietly without publishing a bogus error.
    if (agentMissing) return;
    const label = runtimeDisplayName(agent.runtimeId);
    this.publish(
      agent,
      "error",
      stall
        ? `${label} stalled with queued messages and could not be started again (${outcome.reason}); restart it to retry`
        : cause === "prompt_refused"
          ? `${label} refused new messages and could not be started again; restart it (Restart / Reset in the agent menu) to try again`
          : `${label} exited and could not be started again (${outcome.reason}); restart it to retry`,
      "runtime_error",
    );
  }

  /**
   * After STALLED_REPLACEMENT_MAX_STREAK replacements in a row with no model
   * output or turn end in between, a session judged stalled again is left as
   * it is: traced and shown once per streak. Model output, a turn end or a
   * person's stop ends the streak.
   */
  private giveUpStalledReplacement(agent: HostedAgent, trigger: RuntimeSpecReconcileTrigger, streak: { count: number; gaveUp: boolean }, staleForMs: number): void {
    if (streak.gaveUp) return;
    this.stalledReplacements.noteGaveUp(agent.agentId);
    const runtimeLabel = runtimeDisplayName(agent.runtimeId);
    logger.warn(`[Agent ${agent.agentId}] ${runtimeLabel} OAR session stalled again with ${agent.pending.length} held deliveries after ${streak.count} replacements in a row; not replacing it again`);
    this.deps.recordEvent("daemon.agent.stalled_recovery.gave_up", {
      ...this.stallTraceAttrs(agent),
      streak: streak.count,
      trigger,
      queued_messages_count: agent.pending.length,
      stale_for_ms_bucket: bucketMs(staleForMs),
    }, "error");
    this.publish(agent, "error", `${runtimeLabel} stalled repeatedly with queued messages; restart it to retry`, "runtime_error");
  }

  respondToActivityProbe(agentId: string, probeId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    // The probe reply carries no runtime-error diagnostic here (unchanged by
    // #proj-runtime:#66, which adds one only to the legacy host's held-limit reply).
    const { runtimeError: _runtimeError, observedAtMs, ...last } = agent.last;
    const isTransient = last.activityKind === "working" || last.activityKind === "thinking";
    this.sink.respondToProbe({
      agentId,
      ...last,
      ...(isTransient && observedAtMs !== undefined ? { observedAtMs } : {}),
      launchId: agent.launchId ?? undefined,
    }, probeId, this.producer(agent));
  }

  /**
   * #proj-runtime:#41, #42: stop one sub-agent. `interrupted` means only that the
   * runtime took the request: its row ends on `task_ended`, or on Codex the child's
   * interrupted turn. Grok and Qwen have no `stopTask`.
   */
  async interruptSubagent(agentId: string, subagentTaskId: string): Promise<AgentSubagentInterruptOutcome> {
    const trace = (outcome: string) => this.deps.recordEvent("daemon.agent.subagent_interrupt", { agentId, outcome, host: "oar" });
    const agent = this.agents.get(agentId);
    const session = agent?.session;
    if (!agent || !session) {
      trace("not_running");
      return "not_running";
    }
    if (!session.stopTask) {
      trace("unsupported");
      return "unsupported";
    }
    if (!agent.taskRows.isRunning(subagentTaskId)) {
      trace("not_running");
      return "not_running";
    }
    agent.taskRows.noteStopRequested(subagentTaskId, true);
    try {
      const result = await session.stopTask(subagentTaskId);
      trace(result.kind === "rejected" ? `rejected_${result.code}` : result.kind);
      if (result.kind === "accepted") return "interrupted";
      agent.taskRows.noteStopRequested(subagentTaskId, false);
      return result.kind === "rejected" && result.code === "unsupported" ? "unsupported" : "not_running";
    } catch (error) {
      agent.taskRows.noteStopRequested(subagentTaskId, false);
      trace("threw");
      throw error;
    }
  }

  /** The Sub-agents view's row for a task event: it says nothing about the main turn. */
  private publishTaskRow(agent: HostedAgent, event: Event | { kind: "task_updated"; taskId: string; status: "running" }): void {
    let row: OarTaskRow | null = null;
    // A sub-agent's end was a person's stop only if it ended stopped: a stop
    // refused because it had just finished on its own still leaves a result.
    let stoppedByUser = false;
    const backgroundBefore = this.backgroundTaskCount(agent);
    const runningBefore = agent.taskRows.runningCount();
    if (event.kind === "task_started" || event.kind === "task_updated" || event.kind === "task_ended") {
      stoppedByUser = event.kind === "task_ended" && event.status === "stopped" && agent.taskRows.isStopRequested(event.taskId);
      row = agent.taskRows.onTaskEvent(event);
      if (event.kind === "task_started" || (event.kind === "task_updated" && agent.taskRows.runningCount() > runningBefore)) {
        this.cancelWarmRecycle(agent, { reason: "not_idle" });
      }
    } else if (event.kind === "turn_ended" && event.outcome.kind === "aborted" && event.sessionId !== agent.session?.id) {
      // Only a child a person asked to stop ends here.
      stoppedByUser = true;
      row = agent.taskRows.onChildTurnAborted(event.sessionId);
    }
    const backgroundAfter = this.backgroundTaskCount(agent);
    const quietRestate = this.mainTurnIsQuiet(agent) && this.isShowingQuietTurnStatus(agent);
    // The last background task (sub-agent or non-agent task) ended: idle may hold now (as the legacy host's background_tasks_done).
    if (runningBefore > 0 && agent.taskRows.runningCount() === 0) queueMicrotask(() => {
      if (this.agents.get(agent.agentId) === agent && !agent.stopping) this.reconcile(agent, "background_tasks_done");
    });
    if (!row) {
      if (quietRestate && backgroundAfter !== backgroundBefore) this.syncQuietTurnStatus(agent);
      return;
    }
    // If a sub-agent started or reopened while quiet, switch `agent.last` to
    // `working` before publishing the row so its frame never carries stale `online`.
    const restateBeforeRow = quietRestate && backgroundAfter > backgroundBefore;
    if (restateBeforeRow) this.syncQuietTurnStatus(agent);
    // A system row, not a status one: a status row would disagree with the frame's own status, which it restates.
    this.sink.publishFact({
      agentId: agent.agentId,
      ...agent.last,
      entries: [{ kind: "system", title: row.detail, text: "", subagent: row.subagent }],
      launchId: agent.launchId ?? undefined,
    }, this.producer(agent));
    this.deps.recordEvent("daemon.runtime.subagent.progress", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      phase: row.subagent.phase,
      // #oar-raft:#18: which sub-agent, so one agent's sub-agent timeline can be read (a runtime thread id, no content).
      ...(row.subagent.taskId ? { task_id: row.subagent.taskId } : {}),
      // As the legacy host's event: the background tasks still running after
      // this event, so how long an agent had work out can be read from traces
      // (#proj-o11y:#43; the sink drops `task_id`'s value).
      background_tasks_outstanding: agent.taskRows.runningCount(),
      host: "oar",
    });
    // Re-state the remaining count (or transition back to Idle when 0) after
    // the notification row and before any Codex post-subagent wake.
    if (quietRestate && !restateBeforeRow) this.syncQuietTurnStatus(agent);
    if (row.subagent.phase === "notification") this.onSubagentEnded(agent, stoppedByUser);
  }

  /** #oar-raft:#61: publish a subagent's reported model onto its Sub-agents row without affecting the root session's model. */
  private publishSubagentModel(agent: HostedAgent, event: Extract<Event, { kind: "model" }>): void {
    const backgroundBefore = this.backgroundTaskCount(agent);
    const row = agent.taskRows.onChildModel(event);
    if (!row) return;
    if (this.mainTurnIsQuiet(agent) && this.isShowingQuietTurnStatus(agent) && this.backgroundTaskCount(agent) > backgroundBefore) {
      this.syncQuietTurnStatus(agent);
    }
    this.sink.publishFact({
      agentId: agent.agentId,
      ...agent.last,
      entries: [{ kind: "system", title: row.detail, text: "", subagent: row.subagent }],
      launchId: agent.launchId ?? undefined,
    }, this.producer(agent));
  }

  /**
   * #oar-raft:#18: a running subagent's tool call, a step of its row in the
   * Sub-agents view: its `tool_start` row carrying the subagent's lineage (as
   * the legacy host reports a Codex child thread's calls). Like the subagent's
   * lifecycle rows (publishTaskRow), it rides a frame that restates the
   * agent's own status: a subagent's step says nothing about the main turn
   * (the web reads no status from a row with lineage). Its ends only keep the
   * projector's call timings tidy.
   */
  private publishSubagentStep(agent: HostedAgent, event: Event): void {
    if (event.kind !== "tool_call_started" && event.kind !== "tool_call_ended") return;
    // An ended sub-agent at work again: reopened as its late (or lost) task_updated would.
    const reopened = event.kind === "tool_call_started" ? agent.taskRows.endedTaskAtWork(event) : null;
    if (reopened) this.publishTaskRow(agent, { kind: "task_updated", taskId: reopened, status: "running" });
    const backgroundBefore = this.backgroundTaskCount(agent);
    const lineage = agent.taskRows.childStepLineage(event);
    if (!lineage || !agent.activity) return;
    if (this.mainTurnIsQuiet(agent) && this.isShowingQuietTurnStatus(agent) && this.backgroundTaskCount(agent) > backgroundBefore) {
      this.syncQuietTurnStatus(agent);
    }
    // Read as a root call: the projector reads no attributed (agentPath) event.
    const entries = agent.activity.facts({ ...event, agentPath: [] }).flatMap((fact) => fact.entries)
      .filter((entry) => entry.kind === "tool_start")
      .map((entry) => ({ ...entry, subagent: lineage }));
    if (entries.length === 0) return;
    this.sink.publishFact({ agentId: agent.agentId, ...agent.last, entries, launchId: agent.launchId ?? undefined }, this.producer(agent));
  }

  /**
   * #proj-runtime:#41, as the legacy host's sub-agent notification: on a
   * runtime that only queues sub-agent results for its next turn (Codex), the
   * last sub-agent's end while the main turn is over wakes the agent, if any
   * sub-agent ended on its own since the turn ended (stopping A after B
   * finished still leaves B's result). Only person-stopped ones: no wake.
   */
  private onSubagentEnded(agent: HostedAgent, stoppedByUser: boolean): void {
    if (!agent.driver.needsWakeAfterSubagents) return;
    const session = agent.session;
    // The main turn has ended and none has opened since; a delivery in flight
    // is still in `pending` until the runtime takes it (`messages_pending`).
    const quiet = agent.committed && session !== null && !agent.turnOpen && session.status().value.kind === "idle";
    if (!quiet) return;
    if (!stoppedByUser) agent.subagentWake.resultUnread = true;
    if (agent.taskRows.runningSubagentCount() > 0) return;
    const unread = agent.subagentWake.resultUnread;
    agent.subagentWake.resultUnread = false;
    if (!unread) {
      this.recordSubagentsFinishedWake(agent, "stopped_by_user");
      return;
    }
    this.wakeAfterSubagentsFinished(agent, session);
  }

  /**
   * The legacy host's wakeAfterSubagentsFinished: start the turn Claude Code
   * starts by itself, so the agent acts on the results instead of holding
   * them until its next message. Only into an idle session with nothing else
   * waiting: a held message starts the turn anyway and carries the results.
   */
  private wakeAfterSubagentsFinished(agent: HostedAgent, session: Session): void {
    const skip = ((): string | null => {
      // Being stopped on purpose (a Stop, a spec restart, a stall replacement).
      if (agent.stopping) return "stopping";
      if (!this.isCurrent(agent) || agent.session !== session) return "not_deliverable";
      // Someone stopped the agent's turn: finishing sub-agents do not undo that.
      if (agent.subagentWake.lastTurnAborted) return "turn_stopped";
      if (agent.pending.length > 0 || agent.carried.length > 0) return "messages_pending";
      // A failed last turn, or a credential hold: only a person or a message starts it.
      if (agent.lastFailure !== null || this.deliveryHold(agent) !== null) return "blocked";
      return null;
    })();
    if (skip) {
      this.recordSubagentsFinishedWake(agent, skip);
      return;
    }
    const endedAtMs = this.now();
    void this.deliverHostInput(agent, session, "subagents-finished", formatSubagentsFinishedRuntimeInput()).then((accepted) => {
      const outcome = accepted ? "written" : agent.stopping ? "stopping" : "write_failed";
      this.recordSubagentsFinishedWake(agent, outcome, { wake_delay_ms: Math.max(0, this.now() - endedAtMs) });
    });
  }

  private recordSubagentsFinishedWake(agent: HostedAgent, outcome: string, extra: Record<string, unknown> = {}): void {
    this.deps.recordEvent("daemon.runtime.subagent.finished_wake", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      host: "oar",
      outcome,
      ...extra,
    }, outcome === "write_failed" ? "error" : "ok");
  }

  /** task #25 step 2: end the running turn through OAR's typed abort; the session keeps running. */
  async interruptTurn(agentId: string): Promise<AgentTurnInterruptReport> {
    const agent = this.agents.get(agentId);
    if (agent) this.clearZeroProgressTransientRewake(agent, "interrupted");
    const session = agent?.committed && !agent.stopping ? agent.session : null;
    if (!agent || !session || session.status().value.kind !== "running") {
      this.deps.recordEvent("daemon.agent.turn_interrupt", {
        agentId,
        ...(agent ? { runtime: agent.runtimeId } : {}),
        outcome: "not_running",
        host: "oar",
      });
      return { outcome: "not_running" };
    }
    agent.abortRequested = true;
    const aborted = await session.abort();
    if (aborted.kind !== "accepted") agent.abortRequested = false;
    const outcome = aborted.kind === "accepted" ? "interrupted" : "not_running";
    this.deps.recordEvent("daemon.agent.turn_interrupt", {
      agentId,
      runtime: agent.runtimeId,
      outcome,
      host: "oar",
      ...(aborted.kind === "rejected" ? { code: aborted.code } : {}),
    });
    return { outcome };
  }

  /** Kill the agent's side-question fork (its stop, delete or migration). */
  stopSideAsk(agentId: string): void {
    this.sideQuestions.stopForAgent(agentId);
  }

  sideAskRunning(agentId: string): boolean {
    return this.sideQuestions.inUse(agentId);
  }

  /**
   * #oar-raft:#97: start an experimental Codex Realtime WebRTC sideband on this
   * agent's live OAR Codex session (v0 active-session-only: returns
   * `agent_not_running` when stopped or absent). Allowed while a turn is
   * already running (never interrupts/aborts the active turn).
   */
  async startCodexRealtime(request: AgentCodexRealtimeStartRequest): Promise<CodexRealtimeStartResponse> {
    const agent = this.agents.get(request.agentId);
    const target = agent && !agent.stopping && agent.committed && agent.session
      ? { session: agent.session, runtimeId: agent.runtimeId }
      : null;
    return this.codexRealtime.start(request, target);
  }

  stopCodexRealtime(request: AgentCodexRealtimeStopRequest): void {
    this.codexRealtime.stop(request);
  }

  stopCodexRealtimeForAgent(agentId: string, reason?: string): void {
    this.codexRealtime.stopForAgent(agentId, reason);
  }

  stopAllCodexRealtime(reason?: string): void {
    this.codexRealtime.stopAll(reason);
  }

  codexRealtimeRunning(agentId: string): boolean {
    return this.codexRealtime.isActive(agentId);
  }

  /**
   * #proj-raft-computer:#180: the agent's account is at its usage limit now
   * (as `sideAsk` checks it): a voice call's Worker would spend from it.
   */
  voiceUsageLimited(agentId: string): boolean {
    const agent = this.agents.get(agentId);
    if (!agent) return false;
    return Boolean(this.providerLimits.get(this.credentialKey(agent), this.now(), this.providerLimitPool(agent)));
  }

  /** The home `sideAsk` plans and settles voice sessions with. */
  voiceSessionHomeDirs(): string[] {
    return [this.deps.runtimeSessionHomeDir || os.homedir()];
  }

  /**
   * #wg-runtime-form:#22 / #oar-raft:#48: status now for any running OAR agent,
   * or one read-only question answered by a fork of its live Claude session.
   * Who may ask is the server's decision; here only whether it can be answered.
   */
  async sideAsk(request: AgentSideAskRequest): Promise<{ outcome: AgentSideAskOutcome; text?: string }> {
    const { agentId } = request;
    const agent = this.agents.get(agentId);
    const startedAtMs = this.now();
    let voice: VoiceSessionPlan | null = null;
    // #proj-raft-computer:#180: held from the plan on, so the idle sweep never drops the voice session it resumes.
    const result = await this.sideQuestions.holding(agentId, async (): Promise<{ outcome: AgentSideAskOutcome; text?: string }> => {
      if (!agent || agent.stopping || !agent.committed || !agent.session) return { outcome: "agent_not_running" };
      const config = agent.launchConfig ?? this.agentConfig(agent);
      const sessionId = agent.session.id;
      const summary = agent.summary?.current() ?? null;
      const transcriptRef = agent.runtimeId === "claude" && sessionId
        ? resolveRuntimeSessionRef("claude", sessionId, this.deps.runtimeSessionHomeDir)
        : null;
      const transcriptPath = transcriptRef?.reachable ? (transcriptRef.path ?? null) : null;
      if (request.kind === "status") {
        const working = transcriptPath ? await collectClaudeWorkingState(transcriptPath) : { notes: [], todos: null };
        if (this.agents.get(agentId) !== agent || agent.stopping || !agent.session || agent.session.id !== sessionId) {
          return { outcome: "agent_not_running" };
        }
        const summaryTodos = summary?.todos && summary.todos.sessionId === sessionId
          ? todosFromItems(summary.todos.items, summary.todos.at)
          : null;
        const summaryNoteEntry = summary?.notes?.filter((entry) => entry.sessionId === sessionId).at(-1)
          ?? (summary?.lastNote?.sessionId === sessionId ? { at: summary.lastNote.at, text: maskSecrets(summary.lastNote.text) } : null);
        const summaryNote = summaryNoteEntry ? { at: summaryNoteEntry.at, text: summaryNoteEntry.text } : null;
        const openTool = agent.openToolCalls.values().next().value;
        return {
          outcome: "answered",
          text: sideAskStatusText({
            activityKind: agent.last.activityKind || "idle",
            detail: agent.last.detail || "",
            ...(openTool ? { openTool } : {}),
            todos: working.todos ?? summaryTodos,
            lastNote: working.notes.at(-1) ?? summaryNote,
            nowMs: this.now(),
          }),
        };
      }
      if (agent.runtimeId !== "claude") return { outcome: "unsupported_runtime" };
      if (!sessionId || !transcriptPath) return { outcome: "agent_not_running" };
      if (this.sideQuestions.isRunning(agentId)) return { outcome: "busy" };
      if (this.providerLimits.get(this.credentialKey(agent), this.now(), this.providerLimitPool(agent))) return { outcome: "usage_limited" };
      const facts = await readRuntimeSessionResumeFacts("claude", sessionId, this.deps.runtimeSessionHomeDir);
      if (this.agents.get(agentId) !== agent || agent.stopping || !agent.session || agent.session.id !== sessionId) {
        return { outcome: "agent_not_running" };
      }
      if (this.providerLimits.get(this.credentialKey(agent), this.now(), this.providerLimitPool(agent))) return { outcome: "usage_limited" };
      const summaryContextTokens = summary?.sessionId === sessionId ? (summary.context?.tokens ?? 0) : 0;
      if (Math.max(facts.lastContextTokens ?? 0, summaryContextTokens) > SIDE_ASK_FORK_MAX_CONTEXT_TOKENS) {
        return { outcome: "context_too_large" };
      }
      const standingPromptFilePath = agentStateFile(this.deps.dataDir, agentId, "side-ask-standing-prompt.txt");
      writeAgentStateText(standingPromptFilePath, String(getDriver("claude").buildSystemPrompt(config, agentId)));
      const launchFields = runtimeConfigToLaunchFields(hydrateRuntimeConfig(config));
      const env = sideQuestionEnv(ambientProcessEnv(), claudeSideQuestionProviderEnv(config));
      const model = launchFields.model === "default" ? null : (launchFields.model?.trim() || "sonnet");
      const cwd = path.join(this.deps.dataDir, agentId);
      // #proj-raft-computer:#180: the agent's persistent voice session (agentVoiceSession.ts).
      const voiceFile = voiceSessionStateFile(this.deps.dataDir, agentId);
      const plan = await planClaudeVoiceSession({
        store: readVoiceSessionStore(voiceFile),
        askerKey: voiceAskerKey(request.asker.userId),
        runtime: agent.runtimeId,
        workspaceDir: cwd,
        sourceSessionId: sessionId,
        sourceTranscriptPath: transcriptPath,
        homeDir: this.deps.runtimeSessionHomeDir,
        nowMs: this.now(),
      });
      if (this.agents.get(agentId) !== agent || agent.stopping || !agent.session || agent.session.id !== sessionId) {
        return { outcome: "agent_not_running" };
      }
      voice = plan;
      const args = claudeSideQuestionArgs({
        sessionId: plan.resumeSessionId,
        forkSessionId: plan.forkSessionId,
        ephemeral: plan.askerKey === null,
        model,
        standingPromptFilePath,
        customProvider: isClaudeCustomProviderConfig(config),
      });
      const startFork = this.deps.startClaudeSideQuestion ?? startClaudeSideQuestion;
      const ran = await this.sideQuestions.run(agentId, {
        start: () => startFork(config, args, env, cwd),
        prompt: sideQuestionPrompt(request.question, request.asker, plan.catchup?.text),
        timeoutMs: sideAskTimeoutMs(request.timeoutMs),
      });
      // A busy refusal ran no turn: nothing to trace or keep.
      if (ran.outcome === "busy") voice = null;
      // A timed-out turn may still write its session in its grace: settled once it has exited.
      const settle = () => settleClaudeVoiceSession({
        file: voiceFile,
        plan,
        outcome: ran.outcome,
        sessionId: ran.sessionId,
        runtime: agent.runtimeId,
        workspaceDir: cwd,
        homeDir: this.deps.runtimeSessionHomeDir,
        nowMs: this.now(),
      });
      if (ran.outcome === "timed_out") void ran.exited.then(settle);
      else settle();
      return ran.text !== undefined ? { outcome: ran.outcome, text: ran.text } : { outcome: ran.outcome };
    });
    this.deps.recordEvent("daemon.agent.side_ask", {
      agentId,
      kind: request.kind,
      outcome: result.outcome,
      duration_ms: this.now() - startedAtMs,
      ...voiceSessionTraceAttrs(voice),
      host: "oar",
      ...(agent ? { runtime: agent.runtimeId, launchId: agent.launchId ?? undefined } : {}),
    });
    return result;
  }

  /**
   * Stop the agent. `wait`: resolve only once its launch is undone (an
   * uncommitted start's unwind: session disposed, open record closed as never
   * started, credential revoked), as the legacy host waits for the runtime's
   * exit; a migration and the daemon's shutdown rely on it.
   */
  async stopAgent(agentId: string, { wait = false, silent = false, reason }: { wait?: boolean; silent?: boolean; reason?: AgentStopReason } = {}): Promise<void> {
    this.sideQuestions.stopForAgent(agentId);
    const stopStartedAtMs = Date.now();
    const stopReason: AgentStopReason = reason ?? (silent ? "internal" : "explicit");
    this.codexRealtime.stopForAgent(agentId, stopReason === "shutdown" ? "daemon_shutdown" : "agent_stopped");
    // RFC 070 §6.5: a stop ends a pending warm mark and its timer; an explicit
    // one (also how an agent leaves this computer) forgets everything kept for it.
    // #wg-ax:#3: Retry (explicit stop + start) keeps failed-recycle memory so
    // retrying resumes the prior session instead of looping; only reset,
    // deletion/migration (core.ts), session change, or TTL expiry clears it.
    if (silent) this.warmRecycle.dropPending(agentId);
    else {
      this.warmRecycle.forget(agentId);
      this.appNoticedByAgent.delete(agentId);
    }
    const agent = this.agents.get(agentId);
    if (!agent || agent.stopping) {
      if (wait) await this.unwound(agentId);
      return;
    }
    agent.stopping = true;
    // A silent stop (a move to another host or Computer, a spec hand-back)
    // ends the hold on the agent's own credential (`agent:<id>`), not on a
    // machine login; a shutdown keeps it for the next start (it is no
    // evidence about the sign-in).
    if (!silent || stopReason !== "shutdown") this.releaseProviderLimitForExplicitStop(agent, silent ? "silent_stop" : "explicit_stop");
    if (!silent) {
      // Reconciler step 9: a person's stop (the Retry) ends the stalled-replacement streak.
      this.stalledReplacements.delete(agentId);
      // And the idle-refusal reopen: a person's Restart gets its one reopen again.
      this.idleRefusalReopens.delete(agentId);
      // Reconciler step 12: and the sticky-failure records (a session reset, an unusable model).
      this.exitStreaks.sticky.forget(agentId);
      // Reconciler step 10b: and the crash streaks and the early-crash record:
      // planned as the legacy host plans a stop (nothing starts), or, with no
      // session yet (a start, a restart waiting out its backoff), ended here.
      if (agent.committed && agent.session) {
        this.planEnd(agent, agent.session, "explicit_stop", null);
      } else {
        this.endExitStreaks(agent, "explicit_stop");
        this.exitStreaks.deleteResumeFailureRecord(agentId);
      }
    }
    if (!agent.committed) {
      // Nothing reported this start active, and the stop is synchronous here:
      // no later start of the agent exists yet.
      if (!silent) {
        this.sendStatus(agent, "inactive");
        this.publish(agent, "offline", "Stopped", "stopped");
      }
      // The start in progress notices the stop and cleans up (runStart).
      agent.capabilityWait?.cancel();
      agent.abort.abort();
      this.detachStopped(agent);
      this.deps.recordEvent("daemon.agent.oar.stopped", { agentId, launchId: agent.launchId ?? undefined, silent, committed: false });
      if (wait) await this.unwound(agentId);
      this.deps.recordEvent("daemon.agent.stop", agentStopTraceAttrs({
        agentId,
        launchId: agent.launchId,
        runtime: agent.runtimeId,
        host: "oar",
        reason: stopReason,
        hadProcess: false,
        waitMs: Date.now() - stopStartedAtMs,
        escalated: false,
        exitConfirmed: true,
      }));
      return;
    }
    const hosted = this.hostedSession(agentId);
    const hadProcess = agent.session !== null;
    const stopOutcome = { escalated: false, exitConfirmed: true };
    await this.endSession(agent, silent ? "silent_stop" : "explicit_stop", () => {
      if (silent) return;
      // As the legacy host: reported once the runtime is gone, unless a later
      // start of the agent is already under way (it reports its own state).
      if (this.agents.has(agentId)) {
        this.deps.recordEvent("daemon.agent.oar.stop_status_suppressed", { agentId, launchId: agent.launchId ?? undefined });
        return;
      }
      if (hosted) this.deps.sendRuntimeProfileReport?.(agentId, hosted, "stop");
      this.sendStatus(agent, "inactive");
      this.publish(agent, "offline", "Stopped", "stopped");
    }, stopOutcome);
    this.deps.recordEvent("daemon.agent.oar.stopped", { agentId, launchId: agent.launchId ?? undefined, silent, committed: true });
    this.deps.recordEvent("daemon.agent.stop", agentStopTraceAttrs({
      agentId,
      launchId: agent.launchId,
      runtime: agent.runtimeId,
      host: "oar",
      reason: stopReason,
      hadProcess,
      waitMs: Date.now() - stopStartedAtMs,
      escalated: stopOutcome.escalated,
      exitConfirmed: stopOutcome.exitConfirmed,
    }));
  }

  /**
   * The daemon stops: every agent silently, each awaited until its launch is
   * undone, so every exit (and every never-started open record) is stored
   * before the outbox stops.
   */
  async stopAll(): Promise<void> {
    this.shuttingDown = true;
    for (const breaker of this.trialBreakers.values()) breaker.dispose();
    this.sideQuestions.stopAll();
    this.codexRealtime.stopAll("daemon_shutdown");
    // No sign-in trial (an HTTP usage read) runs after the shutdown.
    for (const remove of this.credentialTrialHooks.splice(0)) remove();
    this.credentialTrials.close();
    // Task #17: these stops are silent (no closing frame), so a held empty
    // wake would go with the daemon; published first, as the legacy host does.
    for (const agent of this.agents.values()) if (agent.committed && !agent.stopping) this.publishReleasedTurn(agent);
    await Promise.all([...this.agents.keys()].map((agentId) => this.stopAgent(agentId, { wait: true, silent: true, reason: "shutdown" })));
    await Promise.all([...this.unwinding.keys()].map((agentId) => this.unwound(agentId)));
    this.clearReconcileSweep();
    this.warmRecycle.clear();
    this.serverFeaturesStopWindow.cancelAll();
    this.wakeRecycleFailures.clearAll();
    this.drain.dispose();
  }

  /** The legacy host's `publishReleasedTurn`: a held empty wake re-stated on the current activity when that alone describes it. */
  private publishReleasedTurn(agent: HostedAgent): void {
    const entries = this.turnSummaries.release(agent.agentId);
    if (entries.length === 0) return;
    const { activityKind, detailKind } = agent.last;
    if (!((activityKind === "online" && detailKind === "idle") || isRuntimeProgressDetailKind(detailKind))) return;
    this.sink.publishFact({ agentId: agent.agentId, ...agent.last, entries, launchId: agent.launchId ?? undefined }, this.producer(agent));
  }

  /**
   * End a committed session: release the agent, dispose, report the exit
   * (RFC 071 `process_exited`), then `ended`. Tracked as an unwind: the next
   * start of the agent, on either host, begins after all of it.
   */
  private endSession(agent: HostedAgent, reason: string, ended?: () => void, stopOutcome?: { escalated: boolean; exitConfirmed: boolean }): Promise<void> {
    agent.stopping = true;
    const session = agent.session;
    // Its server features stop window (if any) ends with it.
    if (session) this.serverFeaturesStopWindow.cancel(agent.agentId, session);
    // A caller that reports the end itself publishes the turn's end then.
    this.release(agent, reason, { keepTurnSummary: ended !== undefined });
    const done = (async () => {
      if (session) {
        await this.disposeSession(agent, session, reason, stopOutcome);
        this.sendProcessExited(agent, exitCodeOf(session));
      }
      ended?.();
      if (ended) this.turnSummaries.release(agent.agentId);
    })();
    this.trackUnwind(agent.agentId, done);
    return done;
  }

  /**
   * Reconciler step 5: OAR's dispose is the runtime's stop. It sends SIGTERM
   * to the runtime's process group, and after its own grace (OAR's
   * KILL_GRACE_MS, the same 10 s as AGENT_STOP_KILL_GRACE_MS; pinned by a
   * test) SIGKILLs the group (`taskkill /T /F` on Windows), then waits for
   * the exit. An idle Claude, Codex, Qoder or Qwen session is closed on stdin
   * EOF instead, and from OAR 0.127 (#1097) force-ended after that same one
   * grace, so those four have one bound. Some runtimes wait before that kill:
   * DSH first asks for a native dispose (up to 8 s, OAR dsh/session.js), a
   * busy ACP session or Cursor's abort waits too, so OAR's SIGKILL can come
   * up to ~18 s in (unchanged by 0.127/0.128). OAR keeps the pid to itself, so
   * the escalation is OAR's; this host traces it when the dispose outlasts
   * the grace, and releases the agent anyway when no exit is confirmed within
   * the confirmation window after it (`kill_unconfirmed`), so a later start
   * is never held forever. That bound (15 s) is inside the Computer's 18 s
   * runner wait at the daemon's own shutdown (SHUTDOWN_CHILD_WAIT_TIMEOUT_MS).
   */
  private disposeSession(agent: HostedAgent, session: Session, path: string, stopOutcome?: { escalated: boolean; exitConfirmed: boolean }): Promise<void> {
    const graceMs = Math.max(0, this.deps.stopKill?.graceMs ?? AGENT_STOP_KILL_GRACE_MS);
    const confirmMs = Math.max(0, this.deps.stopKill?.confirmMs ?? AGENT_STOP_KILL_CONFIRM_MS);
    const attrs = { agentId: agent.agentId, launchId: agent.launchId ?? undefined, path: `oar_${path}`, grace_ms: graceMs, host: "oar" };
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(escalated);
        clearTimeout(unconfirmed);
        resolve();
      };
      const escalated = setTimeout(() => {
        // OAR's own SIGKILL of the group is due now.
        if (stopOutcome) stopOutcome.escalated = true;
        this.deps.recordEvent("daemon.agent.stop.escalated", { ...attrs, tree_killed_count: undefined, escalated_by: "oar_dispose" }, "error");
      }, graceMs);
      const unconfirmed = setTimeout(() => {
        if (stopOutcome) stopOutcome.exitConfirmed = false;
        this.deps.recordEvent("daemon.agent.stop.kill_unconfirmed", { ...attrs, confirm_ms: confirmMs, pid: undefined }, "error");
        logger.warn(`[Agent ${agent.agentId}] OAR session dispose (${path}) did not finish ${graceMs + confirmMs}ms after it began; releasing the agent anyway`);
        finish();
      }, graceMs + confirmMs);
      void Promise.resolve()
        .then(() => session.dispose())
        .catch(() => {})
        .then(() => {
          this.deps.runtimeProcesses?.closed(agent.agentId);
          finish();
        });
    });
  }

  /**
   * Give the agent up: listeners, timers, launch proxies, the runner
   * credential, ownership, and every delivery not handed over (`dropHeld`).
   * The caller disposes the session.
   */
  private release(agent: HostedAgent, reason: string, { keepTurnSummary = false }: { keepTurnSummary?: boolean } = {}): void {
    agent.stopping = true;
    this.sideQuestions.stopForAgent(agent.agentId);
    this.endTurnTraceOnRelease(agent, reason);
    agent.nextTurn = null;
    // The session's last turn may not have ended: keep what it did so far,
    // unless this fresh/recycled session never produced model progress (#proj-runtime:#93).
    if (!this.isSessionPendingProgress(agent)) agent.summary?.flush();
    agent.summary = null;
    agent.turnAborts = null;
    agent.trailingTurnUsage.clear();
    agent.activity = null;
    agent.codexActivity = null;
    for (const unsubscribe of agent.unsubscribe.splice(0)) unsubscribe();
    if (agent.heartbeat) clearInterval(agent.heartbeat);
    agent.heartbeat = null;
    this.clearProviderLimitWait(agent);
    this.clearZeroProgressTransientRewake(agent);
    agent.pendingFailedTurnRetry = null;
    agent.carriedSupersededFailedTurnTargets = [];
    agent.carriedManualRetryTargets = false;
    agent.currentTurnHasManualRetry = false;
    this.clearStallDeadline(agent);
    this.clearOpenToolCapAbortGrace(agent);
    if (AGENT_STOP_RELEASE_REASONS.has(reason)) {
      this.openToolCapNotices.delete(agent.agentId);
    }
    const isAgentStop = AGENT_STOP_RELEASE_REASONS.has(reason);
    // #154: an idle end while the agent's `raft proc` jobs run keeps the
    // launch's credential and proxy registration for them (no session).
    // Restarts, crashes and stops revoke as before.
    const dormant = IDLE_HANDOVER_REASONS.has(reason) && agent.proxyLaunch !== null && !agent.credentialReleased
      && keepLaunchDormantForJobs({
        agentId: agent.agentId,
        launchId: agent.proxyLaunch.launchId,
        credentialIds: this.distinctCredentials([agent.launchConfig, agent.request.config]).map((config) => config.agentCredentialId!),
        revoke: () => this.revokeCredential(agent),
        host: "oar",
        reason,
      });
    if (isAgentStop) {
      cleanupLaunchProxies(agent.agentId);
    } else if (agent.proxyLaunch) {
      cleanupLaunchProxiesForLaunch(agent.agentId, agent.proxyLaunch.launchId);
    }
    agent.proxyLaunch = null;
    if (!dormant) this.revokeCredential(agent);
    this.deps.onAgentReleased?.(agent.agentId, { reason, cause: isAgentStop ? "stopped" : "restarted" });
    // #136: before the held deliveries go: a trial it took goes back held, then its hold is released.
    this.leaveCustody(agent, reason);
    this.dropHeld(agent, reason);
    if (!keepTurnSummary) this.turnSummaries.release(agent.agentId);
    if (this.agents.get(agent.agentId) === agent) {
      this.agents.delete(agent.agentId);
      this.idleHolds.forget(agent.agentId);
      // RFC 070 §6.5: a mark this session never reached its stop for goes with it
      // (an exit, a crash, a stop, a spec restart); a warm stop it made is kept.
      this.warmRecycle.dropPending(agent.agentId);
    }
    // Reconciler step 7: the session it ran, for the next start's check (either host).
    // #wg-ax:#3 / #proj-runtime:#93: never overwrite sessionSpecs or lastSessions
    // with a fresh or wake-recycled session that never produced model progress.
    if (agent.session && agent.startedSpec && !this.isSessionPendingProgress(agent)) {
      this.sessionSpecs.remember(agent.agentId, agent.session.id, agent.startedSpec);
      this.lastSessions.write(agent.agentId, agent.startedSpec.runtime, agent.session.id);
    }
  }

  /**
   * Deliveries the runtime never took go with it (the legacy host's
   * `recordInboxDroppedOnExit`, task #353): the plain ones were acked on
   * custody. Chat stays unread on the server for the next start's catch-up;
   * app events have none and are reported (`reportDroppedAppEvents`).
   * After a stop that is by design; after an exit planned for the next wake,
   * or a terminal failure, the agent waits for the server's next start (an
   * exit planned to start again took them out first: `restartAfterEnd`).
   */
  private dropHeld(agent: HostedAgent, reason: string): void {
    // A first input held for a provider limit still carries the deliveries it names.
    const held = [...agent.carried.splice(0), ...agent.pending.splice(0)];
    if (held.length === 0) return;
    const expected = OAR_STOP_REASONS.has(reason);
    // A hand-off at the crash cap (step 10b) leaves them to the server too:
    // its breakers decide the next start, as on the legacy host.
    const serverCarried = expected || reason === "crash_streak_exhausted";
    for (const delivery of held) this.refuse(delivery, "runtime_exited", { answerMention: !serverCarried });
    const unconsumed = held.filter((delivery) => delivery.custody && !this.isTransient(delivery)).length;
    const appEventIds = [...new Set(held.flatMap((delivery) => this.droppedAppEventIds(delivery)))];
    // `app_event_count`: the app events among them (no catch-up at the next start; reported below).
    this.deps.recordEvent("daemon.agent.oar.held_dropped", { agentId: agent.agentId, count: held.length, unconsumed_count: unconsumed, app_event_count: appEventIds.length, reason, expected }, expected ? "ok" : "error");
    // Before the custody count's return: a held first input is no custody
    // delivery, but may carry the start's wake app event. At least once: a
    // delivery whose input was in flight when the session ended (`flush`
    // awaiting the prompt) is reported too, though the runtime may have taken
    // it; that costs one "late" re-send at the next start.
    this.reportDroppedAppEvents(agent.agentId, agent.launchId, reason, appEventIds);
    if (unconsumed === 0) return;
    const line = `[Agent ${agent.agentId}] OAR runtime closed via ${reason} with ${unconsumed} unconsumed queued message(s); not carried by the daemon (chat stays unread on the server; app events are reported to be sent again at the next start)`;
    if (expected) logger.info(line);
    else logger.warn(line);
  }

  /**
   * The app events of a delivery the server re-sends none of once it is
   * dropped: its own when it was acked on custody, or those a start's own
   * input carries (`startEventIds`). Never a transient notice's.
   */
  private droppedAppEventIds(delivery: Delivery): readonly string[] {
    if (this.isTransient(delivery)) return [];
    if (delivery.custody || delivery.ackedUntaken) return delivery.message.third_party_event?.id ? [delivery.message.third_party_event.id] : [];
    return delivery.startEventIds ?? [];
  }

  /** The app events among a start's own input messages (its wake, its catch-up); never a transient wake's. */
  private startInputEventIds(request: AgentStartRequest, messages: readonly AgentMessage[]): string[] {
    return thirdPartyEventIdsFromEvents(messages.filter((each) => !(each === request.wakeMessage && request.wakeMessageTransient)));
  }

  /**
   * The legacy host's `reportDroppedAppEvents`: unlike chat, an app event
   * acked on custody and dropped (`droppedAppEventIds`) has no catch-up at the
   * next start and stays `delivering` on the server until it expires. The
   * server is told which ones (`agent:inbox:dropped_app_events`, at most
   * AGENT_INBOX_DROPPED_APP_EVENTS_MAX_IDS) and queues them for the agent's
   * next runtime start. Also the router's, for the deliveries of a start it
   * fails. An idle hand-over sends nothing: it runs only with nothing held, so
   * one that drops app events is a new path, traced (`skipped_idle_handover`)
   * rather than lost unseen.
   */
  reportDroppedAppEvents(agentId: string, launchId: string | null, reason: string, eventIds: readonly string[]): void {
    const ids = [...new Set(eventIds)];
    if (ids.length === 0) return;
    if (IDLE_HANDOVER_REASONS.has(reason)) {
      this.deps.recordEvent("daemon.agent.oar.dropped_app_events", { agentId, launchId: launchId ?? undefined, reason, count: ids.length, outcome: "skipped_idle_handover" }, "error");
      return;
    }
    const daemonInstanceId = this.deps.daemonInstanceId();
    if (!daemonInstanceId) return;
    this.deps.sendToServer({
      type: "agent:inbox:dropped_app_events",
      agentId,
      launchId,
      daemonInstanceId,
      exitReason: reason,
      eventIds: ids.slice(0, AGENT_INBOX_DROPPED_APP_EVENTS_MAX_IDS),
    });
  }

  /**
   * The launch's runner credential, and its start's when that is another (a
   * start whose launch minted its own at spawn, then took a rebound start's),
   * each revoked once.
   */
  private revokeCredential(agent: HostedAgent): void {
    if (agent.credentialReleased) return;
    const configs = this.distinctCredentials([agent.launchConfig, agent.request.config]);
    if (configs.length === 0) return;
    agent.credentialReleased = true;
    for (const config of configs) this.revokeRunnerCredential(agent, config);
  }

  /**
   * Handing a start back to the legacy host: its request carries its own
   * credential there; one the launch minted at spawn besides it is revoked.
   */
  private revokeLaunchOnlyCredential(agent: HostedAgent): void {
    const launchConfig = agent.launchConfig;
    if (!launchConfig?.agentCredentialId || launchConfig.agentCredentialKey === agent.request.config.agentCredentialKey) return;
    this.revokeRunnerCredential(agent, launchConfig);
  }

  /** #wg-rbac:#27: a rebound start runs on the credential the launch holds; its own, if another, is revoked here. */
  private carryRunnerCredential(agent: HostedAgent, request: AgentStartRequest): AgentConfig {
    const held = agent.launchConfig?.agentCredentialKey ? agent.launchConfig : agent.request.config;
    const { config, unused } = carryHeldRunnerCredential(held, request.config);
    if (unused) this.revokeRunnerCredential(agent, unused, request.launchId || null);
    return config;
  }

  private distinctCredentials(configs: Array<AgentConfig | null>): AgentConfig[] {
    const seen = new Set<string>();
    const distinct: AgentConfig[] = [];
    for (const config of configs) {
      const credentialId = config?.agentCredentialId;
      if (!config || !credentialId || seen.has(credentialId)) continue;
      seen.add(credentialId);
      distinct.push(config);
    }
    return distinct;
  }

  private revokeRunnerCredential(agent: HostedAgent, config: AgentConfig, launchId: string | null = agent.launchId): void {
    revokeManagedRunnerCredential({
      serverUrl: this.deps.serverUrl,
      daemonApiKey: this.deps.daemonApiKey,
      agentId: agent.agentId,
      config,
      launchId,
      fetchImpl: this.deps.fetchImpl ?? ((url, init) => fetch(url, init)),
      recordEvent: (name, attrs, status) => this.deps.recordEvent(name, attrs, status),
    });
  }

  private projector(agentId: string): ThreadJoinContextProjector {
    const seen = this.renderedThreadTargets.get(agentId);
    return (messages, renderContext = true) => projectThreadJoinContextsForRuntimeInput(
      messages,
      (target) => (seen?.has(target) ? 0 : undefined),
      renderContext,
    );
  }

  private noteRendered(agentId: string, rendered: readonly AgentMessage[]): void {
    if (rendered.length === 0) return;
    let seen = this.renderedThreadTargets.get(agentId);
    if (!seen) {
      seen = new Set();
      this.renderedThreadTargets.set(agentId, seen);
    }
    for (const message of rendered) {
      if (message.thread_join_context) seen.add(message.thread_join_context.thread_target);
    }
  }

  private freshnessContext(agent: HostedAgent): { contextId: string | null } | undefined {
    return agent.contextGeneration?.passiveAx ? { contextId: agent.contextGeneration.contextId } : undefined;
  }

  private recordRenderedThreadJoinContextReceipts(agent: HostedAgent, rendered: readonly AgentMessage[]): void {
    if (rendered.length === 0) return;
    const contextId = this.freshnessContext(agent)?.contextId;
    for (const receipt of threadJoinContextReceipts(rendered)) {
      agent.visibleDelivery.recordConsumed(agent.agentId, { ...receipt, contextId });
    }
  }

  private recordWholeNoticePreviewsSeen(agent: HostedAgent, noticeMessages: readonly AgentMessage[]): void {
    if (noticeMessages.length === 0) return;
    const shown = projectAgentInboxWholePreviewMessages(noticeMessages);
    if (shown.length === 0) return;
    agent.visibleDelivery.recordWholePreviewSeen(agent.agentId, {
      messages: shown,
      contextId: this.freshnessContext(agent)?.contextId,
    });
  }

  private createTaskWriteFreshness(agent: HostedAgent): AgentProxyTaskWriteFreshness {
    const { agentId } = agent;
    const isActive = () => this.agents.get(agentId) === agent;
    return {
      isEnabled: () => isActive() && (agent.serverFeatures ?? agent.request.config).oarTaskWriteFreshness === true,
      getBoundary: (target) => (isActive()
        ? agent.visibleDelivery.freshnessView(agentId, this.freshnessContext(agent)).getBoundary(target)
        : undefined),
      getExactSeenSeqs: (target) => {
        if (!isActive()) return [];
        const ledgerSeqs = agent.visibleDelivery.freshnessView(agentId, this.freshnessContext(agent)).getExactSeenSeqs(target);
        const focusSeqs = agent.seenSeqsByTarget.get(canonicalVisibleTarget(target));
        if (!focusSeqs || focusSeqs.size === 0) return ledgerSeqs;
        return [...new Set([...ledgerSeqs, ...focusSeqs])].sort((a, b) => a - b);
      },
      consumeVisibleMessages: (input) => {
        if (!isActive()) return;
        agent.visibleDelivery.recordConsumed(agentId, {
          ...input,
          contextId: this.freshnessContext(agent)?.contextId,
        });
      },
      learnConversationId: ({ conversationId, targets, name }) => {
        if (!isActive()) return;
        agent.visibleDelivery.learnConversationId(agentId, conversationId, targets, name);
      },
      // #18989: not scoped to the model context, so the identical rerun passes after compaction within 10 minutes.
      recordHeldWriteSpan: (input) => {
        if (!isActive()) return;
        agent.visibleDelivery.recordHeldWriteSpan(agentId, input);
      },
      getHeldWriteSpan: ({ target, writeKey }) => (isActive()
        ? agent.visibleDelivery.getHeldWriteSpan(agentId, target, writeKey)
        : undefined),
      recordCutPreviewsShown: (input) => {
        if (!isActive()) return;
        agent.visibleDelivery.recordCutPreviewShown(agentId, {
          ...input,
          contextId: this.freshnessContext(agent)?.contextId,
        });
      },
      heldCutPreviewUnseen: () => isActive() && (agent.serverFeatures ?? agent.request.config).heldCutPreviewUnseen === true,
      getThreadTargetOfMessage: ({ parentTarget, messageId }) => (isActive()
        ? agent.visibleDelivery.threadTargetOfMessage(agentId, parentTarget, messageId)
        : undefined),
    };
  }

  private recordStandingPrompt(agentId: string, sessionId: string, promptHash: string): void {
    try {
      const current = this.standingPromptLedger.read(agentId);
      if (current?.sessionId === sessionId && current.promptHash === promptHash) return;
      this.standingPromptLedger.write(agentId, sessionId, promptHash);
    } catch (error) {
      logger.warn(`[Agent ${agentId}] standing prompt record not written: ${errorMessage(error)}`);
    }
  }

  private publishMessageReceived(agent: HostedAgent, messages: readonly AgentMessage[], newTurn: boolean): void {
    // As the legacy host: a profile notice never names the turn's trigger.
    const trigger = newTurn ? turnTriggerFromMessages(messages.filter((message) => !runtimeProfileNotificationFromMessage(message))) : undefined;
    const previousTurn = newTurn
      ? this.turnSummaries.begin(agent.agentId, this.now(), trigger, agent.last.activityKind === "error" ? "failed" : "unknown")
      : [];
    // #triage:#657: the first turn a recycled start's session opens (its first
    // input, or the first delivery after a held first input was refused) shows
    // the recycle's row after the previous turn's summary, before "Message received".
    const leading: TrajectoryEntry[] = [];
    if (newTurn && agent.wakeRecycleNotice) {
      leading.push(agent.wakeRecycleNotice);
      agent.wakeRecycleNotice = undefined;
    }
    // The frame that opens a turn names the message that woke it (the
    // legacy host's status entry), so readers can show where the agent works
    // before the turn's summary arrives (#proj-raft-computer:#40).
    const opening: TrajectoryEntry[] = trigger
      ? [{ kind: "status", activity: "working", detail: "Message received", detailKind: "model_request_started", trigger }]
      : [];
    this.publish(agent, "working", "Message received", "model_request_started", [...previousTurn, ...leading, ...opening]);
  }

  /**
   * Explicit OAR background tasks still running (`task_started`..`task_ended`:
   * sub-agents, background shell commands, remote MCP tasks) for quiet-turn
   * status display (parity with legacy `ap.backgroundTasks.size`; excludes the
   * recycle-only `postTurnOpenTools` heuristic).
   */
  private backgroundTaskCount(agent: HostedAgent): number {
    return agent.taskRows.runningCount();
  }

  /** The main turn has ended and no new turn or compaction has opened since. */
  private mainTurnIsQuiet(agent: HostedAgent): boolean {
    const session = agent.session;
    return agent.committed
      && !agent.stopping
      && session !== null
      && !agent.turnOpen
      && !agent.nativeRunOpen
      && agent.turnEndCompaction.inFlight === null
      && session.status().value.kind === "idle";
  }

  /** Whether `agent.last` currently displays a quiet-turn status (never overwriting errors or active-turn work). */
  private isShowingQuietTurnStatus(agent: HostedAgent): boolean {
    return (agent.last.activityKind === "online" && agent.last.detailKind === "idle")
      || (agent.last.activityKind === "working" && agent.last.detailKind === "subagent_activity");
  }

  /**
   * #proj-runtime:#137 (parity with legacy `broadcastQuietTurnStatus` / task #1260):
   * the status of a quiet main turn — `online` / `Idle` when nothing runs in the
   * background, otherwise `working` / `Waiting for N background task(s)` so the
   * live badge stays `working` while subagents or background tasks continue.
   */
  private publishQuietTurnStatus(agent: HostedAgent, entries: TrajectoryEntry[] = []): void {
    const outstanding = this.backgroundTaskCount(agent);
    if (outstanding > 0) {
      const detail = backgroundTasksWaitingDetail(outstanding);
      this.publish(agent, "working", detail, "subagent_activity", [
        ...entries,
        { kind: "status", activity: "working", detail, detailKind: "subagent_activity" },
      ]);
      return;
    }
    this.publish(agent, "online", "Idle", "idle", entries);
  }

  /** Re-publishes quiet-turn status only when `agent.last` disagrees with the current background task count. */
  private syncQuietTurnStatus(agent: HostedAgent): boolean {
    const outstanding = this.backgroundTaskCount(agent);
    if (outstanding > 0) {
      const expected = backgroundTasksWaitingDetail(outstanding);
      if (agent.last.activityKind === "working" && agent.last.detailKind === "subagent_activity" && agent.last.detail === expected) {
        return false;
      }
      this.publishQuietTurnStatus(agent);
      return true;
    }
    if (agent.last.activityKind === "online" && agent.last.detailKind === "idle") return false;
    this.publishQuietTurnStatus(agent);
    return true;
  }

  private publish(
    agent: HostedAgent,
    activityKind: AgentActivityKind,
    detail: string,
    detailKind: AgentActivityDetailKind,
    entries: TrajectoryEntry[] = [],
    runtimeError?: RuntimeErrorActivityDiagnostic,
  ): void {
    // Reconciler step 4a: while an invalid record another agent reported
    // holds the agent, its idle status is the held notice. Step 4b: the frame
    // carries the reason typed (`credentialHold`), so the web can show it
    // without reading the text; every other frame omits it.
    let credentialHold: CredentialHoldActivityDiagnostic | undefined;
    // Worker v1: idle, with Workers running: the line says so (it is not doing nothing).
    if (activityKind === "online" && detailKind === "idle" && detail === "Idle") {
      const running = this.deps.runningWorkers?.(agent.agentId) ?? [];
      if (running.length > 0) detail = formatIdleWithWorkers(running);
    }
    if (activityKind === "online" && detailKind === "idle") {
      const notice = this.credentialInvalidHeldNotice(agent);
      if (notice) {
        detail = notice.text;
        credentialHold = { reason: notice.record.invalidReason };
        this.noteCredentialInvalidHeldNoticeShown(agent, notice, "idle");
      }
    }
    // #proj-o11y:#47: while the server refuses the agent's Raft credential and
    // this Computer could not get it a new one, every idle status of the
    // launch says so (text for an older web, `raftCredentialHold` typed).
    let raftCredentialHold: RaftCredentialHoldActivityDiagnostic | undefined;
    if (activityKind === "online" && detailKind === "idle" && !credentialHold) {
      raftCredentialHold = refusedRunnerCredentialHold(this.heldRunnerCredentialKey(agent)) ?? undefined;
      if (raftCredentialHold) detail = refusedRunnerCredentialHoldText(raftCredentialHold);
    }
    // Task #17: the turn summary rides the frames, as on the legacy host.
    const now = this.now();
    agent.last = { activityKind, detail, detailKind, observedAtMs: now, ...(credentialHold ? { credentialHold } : {}), ...(raftCredentialHold ? { raftCredentialHold } : {}), ...(runtimeError ? { runtimeError } : {}) };
    // As on the legacy host: only a progress frame's text is the runtime's output
    // (the turn's last text); a reconnect's or an error's text is a diagnostic.
    const isOutputFrame = detail === "" && (detailKind === "thinking_started" || detailKind === "model_response_started");
    const observed = isOutputFrame ? entries : entries.filter((entry) => entry.kind !== "text");
    const sent = [...this.turnSummaries.observe(agent.agentId, observed, now), ...entries];
    const turnOutcome = turnOutcomeForActivity(activityKind, detailKind);
    if (turnOutcome) sent.push(...this.turnSummaries.finish(agent.agentId, turnOutcome, now));
    this.sink.publishFact({
      agentId: agent.agentId,
      activityKind,
      detail,
      detailKind,
      entries: sent,
      launchId: agent.launchId ?? undefined,
      ...(runtimeError ? { runtimeError } : {}),
      ...(credentialHold ? { credentialHold } : {}),
      ...(raftCredentialHold ? { raftCredentialHold } : {}),
    }, this.producer(agent));
  }

  /** #proj-o11y:#47: the first key of the runner credential the agent's launch sends with (its launch's, else its start's). */
  private heldRunnerCredentialKey(agent: HostedAgent): string | null | undefined {
    return agent.launchConfig?.agentCredentialKey ?? agent.request.config.agentCredentialKey;
  }

  /** A runtime's warning as a row in the activity log, on the current activity (the legacy host's `recordRuntimeDiagnosticActivity`). */
  private publishDiagnostic(agent: HostedAgent, diagnostic: RuntimeDiagnosticEvent): void {
    this.sink.publishFact({ agentId: agent.agentId, ...agent.last, entries: [runtimeDiagnosticTrajectoryEntry(diagnostic)], launchId: agent.launchId ?? undefined }, this.producer(agent));
    this.deps.recordEvent("daemon.runtime.diagnostic", { agentId: agent.agentId, launchId: agent.launchId ?? undefined, runtime: agent.runtimeId, host: "oar", ...runtimeDiagnosticTraceAttrs(diagnostic) });
  }

  /**
   * Tracks the session's reported live service tier (from open readback or a
   * `service_tier` event). When fast mode fell back to `default`, records the
   * downgrade once (trace + activity diagnostic) and publishes the real tier.
   */
  private observeServiceTier(agent: HostedAgent, launch: OarLaunch | null, rawTier: string | null | undefined): void {
    const tier = parseActivityServiceTier(rawTier);
    if (!tier) return;
    const previous = agent.serviceTier;
    agent.serviceTier = tier;
    const requested = launch?.options.serviceTier;
    let emittedDiagnosticNow = false;
    if (requested && requested !== "default" && tier === "default" && !agent.serviceTierFallbackRecorded) {
      agent.serviceTierFallbackRecorded = true;
      this.deps.recordEvent("daemon.agent.oar.service_tier_fallback", {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: agent.runtimeId,
        requested,
        actual: tier,
      });
      const diagnostic: RuntimeDiagnosticEvent = {
        kind: "runtime_diagnostic",
        severity: "warning",
        source: "oar_service_tier_fallback",
        itemType: "service_tier_fallback",
        message: `Requested fast mode (${requested}), running at default speed instead.`,
        ...(agent.session ? { sessionId: agent.session.id } : {}),
      };
      if (agent.committed) {
        this.publishDiagnostic(agent, diagnostic);
        emittedDiagnosticNow = true;
      } else {
        agent.pendingServiceTierFallbackDiagnostic = diagnostic;
      }
    }
    if (agent.committed && previous !== tier && !emittedDiagnosticNow) {
      this.sink.publishFact({ agentId: agent.agentId, ...agent.last, entries: [], launchId: agent.launchId ?? undefined }, this.producer(agent));
    }
  }

  /**
   * Tracks the session's reported live applied reasoning effort (from open
   * readback `session.effort()` or an `effort` event). Records requested vs
   * actual effort telemetry on each new value and, when downgraded from what
   * was requested, records `daemon.agent.oar.effort_fallback` + a warning
   * diagnostic once per launch and publishes the real applied effort.
   */
  private observeEffort(agent: HostedAgent, launch: OarLaunch | null, rawEffort: string | null | undefined): void {
    // OAR #1395: `effort: null` means an authoritative runtime report omitted
    // or cleared reasoning effort (e.g. switching to a model without effort).
    // Clear any previously published `appliedReasoningEffort` instead of leaving
    // a stale level on subsequent activity frames.
    if (rawEffort === null) {
      if (agent.appliedReasoningEffort !== null) {
        agent.appliedReasoningEffort = null;
        if (agent.committed) {
          this.sink.publishFact({ agentId: agent.agentId, ...agent.last, entries: [], launchId: agent.launchId ?? undefined }, this.producer(agent));
        }
      }
      return;
    }
    const effort = parseActivityReasoningEffort(rawEffort);
    if (!effort) return;
    const previous = agent.appliedReasoningEffort;
    agent.appliedReasoningEffort = effort;
    const requested = launch?.options.effort;
    const downgraded = Boolean(requested && isLowerReasoningEffort(requested, effort));
    if (previous !== effort) {
      this.deps.recordEvent("daemon.agent.oar.effort_observed", {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: agent.runtimeId,
        ...(requested ? { requested } : {}),
        actual: effort,
        downgraded,
      });
    }
    let emittedDiagnosticNow = false;
    if (downgraded && requested && !agent.effortFallbackRecorded) {
      agent.effortFallbackRecorded = true;
      this.deps.recordEvent("daemon.agent.oar.effort_fallback", {
        agentId: agent.agentId,
        launchId: agent.launchId ?? undefined,
        runtime: agent.runtimeId,
        requested,
        actual: effort,
      });
      const diagnostic: RuntimeDiagnosticEvent = {
        kind: "runtime_diagnostic",
        severity: "warning",
        source: "oar_effort_fallback",
        itemType: "effort_fallback",
        message: `Requested reasoning effort (${requested}), running at ${effort} instead.`,
        ...(agent.session ? { sessionId: agent.session.id } : {}),
      };
      if (agent.committed) {
        this.publishDiagnostic(agent, diagnostic);
        emittedDiagnosticNow = true;
      } else {
        agent.pendingEffortFallbackDiagnostic = diagnostic;
      }
    }
    if (agent.committed && previous !== effort && !emittedDiagnosticNow) {
      this.sink.publishFact({ agentId: agent.agentId, ...agent.last, entries: [], launchId: agent.launchId ?? undefined }, this.producer(agent));
    }
  }

  /** RFC 069 §8: sequenced, on the shared counter, tagged with this daemon process. */
  private sendStatus(agent: HostedAgent, status: "active" | "inactive", exit?: { code: number | null; signal: string | null }): void {
    const daemonInstanceId = this.deps.daemonInstanceId();
    this.deps.recordEvent("daemon.agent.status.transition", { agentId: agent.agentId, status, launchId: agent.launchId, processInstanceId: agent.processInstanceId, runtime: agent.runtimeId, host: "oar" });
    this.deps.sendToServer({
      type: "agent:status",
      agentId: agent.agentId,
      status,
      ...(agent.launchId ? { launchId: agent.launchId } : {}),
      ...(exit ? { exit } : {}),
      ...(daemonInstanceId ? { daemonInstanceId } : {}),
      clientSeq: this.deps.nextClientSeq(agent.agentId),
    });
  }

  private commitFreshSession(agent: HostedAgent): void {
    if (agent.recycledFromSessionId || agent.freshSessionAwaitingProgress) {
      // #wg-ax:#3 / #proj-runtime:#93: if this launch already failed or is
      // stopping, a late event must never undo fallback or report an empty session.
      if (
        agent.stopping
        || !this.isCurrent(agent)
        || (agent.recycledFromSessionId && this.wakeRecycleFailures.hasFailed(agent.agentId, agent.recycledFromSessionId))
      ) {
        return;
      }
      const retiredSessionId = agent.recycledFromSessionId;
      agent.recycledFromSessionId = null;
      agent.freshSessionAwaitingProgress = false;
      if (retiredSessionId) {
        this.forgetSessionContext(agent, retiredSessionId);
        this.wakeRecycleFailures.clear(agent.agentId);
      } else if (agent.session && !this.wakeRecycleFailures.hasFailed(agent.agentId, agent.session.id)) {
        this.wakeRecycleFailures.clear(agent.agentId);
      }
      if (agent.session) {
        this.lastSessions.write(agent.agentId, agent.startedSpec?.runtime ?? agent.runtimeId, agent.session.id);
        this.reportSession(agent, agent.session.id);
        agent.summary?.flush();
        const hosted = this.hostedSession(agent.agentId);
        if (hosted) this.deps.sendRuntimeProfileReport?.(agent.agentId, hosted, "session_init");
        this.reportContextViewSession(agent);
      }
    } else if (agent.session && !this.wakeRecycleFailures.hasFailed(agent.agentId, agent.session.id)) {
      this.wakeRecycleFailures.clear(agent.agentId);
    }
  }

  private sendRuntimeReady(agent: HostedAgent, again: boolean): void {
    agent.runtimeReadySent = true;
    if (!agent.launchId) return;
    if (!again) this.deps.recordEvent("daemon.agent.oar.runtime_ready", { agentId: agent.agentId, launchId: agent.launchId });
    this.deps.sendToServer({ type: "agent:runtime:ready", agentId: agent.agentId, launchId: agent.launchId });
  }

  private recordFailedWakeRecycleStart(agent: HostedAgent, reason: string): void {
    const priorSessionId = agent.recycledFromSessionId;
    if (!priorSessionId || this.wakeRecycleFailures.hasFailed(agent.agentId, priorSessionId)) return;
    this.wakeRecycleFailures.recordFailedRecycle(agent.agentId, priorSessionId);
    logger.warn(`[Agent ${agent.agentId}] Recycled ${agent.runtimeId} OAR start failed before readiness (${reason}); next wake will resume prior session ${priorSessionId}`);
    this.deps.recordEvent("daemon.agent.wake_recycle.start_failed", {
      agentId: agent.agentId,
      launchId: agent.launchId ?? undefined,
      runtime: agent.runtimeId,
      reason,
      host: "oar",
    }, "error");
  }

  /** The first turn end of this process, once (the server marks read what the agent owes nothing in). */
  private reportFirstTurnEnded(agent: HostedAgent, outcome: AgentTurnEndedOutcome): void {
    if (agent.turnEndedReported) return;
    agent.turnEndedReported = true;
    if (!this.serverReadsTurnEnded || !agent.launchId) return;
    this.deps.sendToServer({
      type: "agent:turn:ended",
      agentId: agent.agentId,
      launchId: agent.launchId,
      outcome,
      shownUnreadTargets: agent.shownUnreadTargets.slice(0, AGENT_TURN_ENDED_MAX_SHOWN_TARGETS),
    });
  }

  /** RFC 071 §7 `agent:runtime:outcome` v1; no launch or no daemon instance, no frame (as on the legacy host). */
  private sendRuntimeOutcome(agent: HostedAgent, outcome: AgentRuntimeOutcome): void {
    const daemonInstanceId = this.deps.daemonInstanceId();
    if (!agent.launchId || !daemonInstanceId) return;
    const sessionId = agent.session?.id ?? null;
    this.deps.sendToServer({
      type: "agent:runtime:outcome",
      v: 1,
      agentId: agent.agentId,
      launchId: agent.launchId,
      sessionId,
      daemonInstanceId,
      clientSeq: this.deps.nextClientSeq(agent.agentId),
      observedAtMs: this.now(),
      outcome,
    });
    this.deps.recordEvent("daemon.agent.runtime_outcome.sent", {
      agentId: agent.agentId,
      launchId: agent.launchId,
      kind: outcome.kind,
      host: "oar",
      ...(outcome.kind === "terminal_failure"
        ? { failure_kind: outcome.failureKind, fingerprint: outcome.fingerprint, runtime_error_class: outcome.errorClass }
        : { text_events_count: outcome.textEvents, tool_calls_count: outcome.toolCalls, catchup_batch_echoed: Boolean(outcome.catchupBatchId) }),
      session_id_present: Boolean(sessionId),
    });
  }

  /**
   * RFC 071 §4.3 rule 2: the process identity of this launch. Every accepted
   * launch still waiting is bound to it (its own and `supersededLaunchIds`).
   */
  private sendProcessSpawned(agent: HostedAgent): void {
    const waiting = this.deps.launches.take(agent.agentId);
    const daemonInstanceId = this.deps.daemonInstanceId();
    if (!agent.birthLaunchId || !daemonInstanceId) return;
    const supersededLaunchIds = waiting.filter((launchId) => launchId !== agent.birthLaunchId);
    this.deps.sendToServer({
      type: "agent:process_spawned",
      agentId: agent.agentId,
      daemonInstanceId,
      processInstanceId: agent.processInstanceId,
      launchId: agent.birthLaunchId,
      clientSeq: this.deps.nextClientSeq(agent.agentId),
      ...(supersededLaunchIds.length > 0 ? { supersededLaunchIds } : {}),
      ...(waiting.includes(agent.birthLaunchId) ? {} : { respawn: true }),
    });
  }

  /** RFC 071 §4.3 rule 3, once per process. */
  private sendProcessExited(agent: HostedAgent, code: number | null): void {
    if (agent.processExitedSent) return;
    agent.processExitedSent = true;
    const daemonInstanceId = this.deps.daemonInstanceId();
    const lastLaunchId = agent.launchId || agent.birthLaunchId;
    if (!lastLaunchId || !daemonInstanceId) {
      // A process no launch named has no frame; its open record closes here.
      if (this.deps.gate && daemonInstanceId && agent.processOpened) this.deps.gate.processExitedLocally(agent.agentId, agent.processInstanceId);
      return;
    }
    this.deps.sendToServer({
      type: "agent:process_exited",
      agentId: agent.agentId,
      daemonInstanceId,
      processInstanceId: agent.processInstanceId,
      spawnLaunchId: agent.birthLaunchId,
      launchId: lastLaunchId,
      clientSeq: this.deps.nextClientSeq(agent.agentId),
      code,
      signal: null,
    });
  }

  private producer(agent: HostedAgent): ActivityProducerContext {
    return {
      present: agent.committed,
      serverId: agent.request.config.runtimeContext?.serverId ?? null,
      machineId: agent.request.config.runtimeContext?.machineId ?? null,
      processInstanceId: agent.processInstanceId,
      sessionIdPresent: agent.session !== null,
      runtime: agent.runtimeId,
    };
  }
}

/** The process exit OAR recorded for this session (`exited` response), or null. */
function exitCodeOf(session: Session): number | null {
  const records = session.records();
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]!;
    if (record.kind === "response" && record.body.kind === "exited") return record.body.code;
  }
  return null;
}

/**
 * The retired daemon-local switch that used to turn the OAR host off. It is
 * no rollback any more: Codex, Qwen Code, Qoder and DeepSeek Harness run only
 * on the OAR host, so a daemon without it cannot start them. A daemon whose
 * environment still sets it refuses to start (`oarHostSwitchStartupRefusal`).
 * Rolling a runtime back to the legacy host is the server's per-runtime flag.
 */
export const OAR_HOST_DISABLED_ENV = "RAFT_DAEMON_OAR_HOST_DISABLED";

/**
 * Why this daemon must not start, when its environment sets the retired
 * `RAFT_DAEMON_OAR_HOST_DISABLED` to anything but off; null otherwise. Unset,
 * empty, `0`, `false` and `off` are off, as the switch read them.
 */
export function oarHostSwitchStartupRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[OAR_HOST_DISABLED_ENV]?.trim().toLowerCase();
  if (raw === undefined || raw === "" || raw === "0" || raw === "false" || raw === "off") return null;
  return `${OAR_HOST_DISABLED_ENV} is set, but it is no longer supported: the OAR host cannot be turned off, ` +
    `because Codex, Qwen Code, Qoder and DeepSeek Harness run only on it. ` +
    `Remove ${OAR_HOST_DISABLED_ENV} from this Computer's environment and start again. ` +
    `To move a runtime back to the legacy host, turn off its agent_runtime_oar_* flag on the server.`;
}

/**
 * #proj-raft-computer:#151: Grok Build without a `thought_level` config option
 * (an older Grok CLI or a model/server that exposes no effort channel) throws
 * OAR `UnsupportedOptionError` with `option: "effort"` on `session/new` /
 * `session/resume`. Unlike an invalid value on a model that does advertise
 * `thought_level` (which throws a plain `Error` classified
 * `settings_not_confirmed`), this means Grok does not expose the option at all,
 * so the host retries the OAR open once without `effort` instead of falling
 * back to the legacy host.
 */
export function isGrokUnsupportedEffortError(
  runtimeId: string,
  launch: Pick<OarLaunch, "options">,
  error: unknown,
): boolean {
  if (runtimeId !== "grok" || !launch.options.effort) return false;
  return error instanceof Error
    && error.name === "UnsupportedOptionError"
    && (error as { option?: unknown }).option === "effort";
}

/**
 * #proj-raft-computer:#151: retry delay when Codex `thread/resume` reports
 * `SessionUnavailableError` with `reason: "in_use"` (active writer).
 * Production 3-day readout on 1.53.0 (#17950) saw 8/8 groups exhaust a 65s
 * (5s/15s/45s) schedule with 0 recoveries; a single 5s retry still covers a
 * briefly exiting predecessor without delaying fresh-session recovery for a minute.
 */
export const CODEX_RESUME_IN_USE_BACKOFF_MS: readonly number[] = [5_000];

export function isCodexResumeInUseError(
  runtimeId: string,
  resume: string | undefined,
  error: unknown,
): boolean {
  if (runtimeId !== "codex" || !resume) return false;
  return error instanceof Error
    && error.name === "SessionUnavailableError"
    && (error as { reason?: unknown }).reason === "in_use";
}

export function codexResumeInUseActivityNotice(sessionId: string): TrajectoryEntry {
  return {
    kind: "system",
    title: "New Codex CLI session",
    text: `Stored Codex CLI session ${sessionId} was still in use by another process (such as a local Codex app or CLI) after retrying, so this agent started a new Codex CLI session without modifying that thread. Earlier session context was not carried over; its memory and Raft history are unchanged.`,
  };
}

const SESSION_SWITCH_NOTICE_SEPARATOR: AxSurfaceText = axSurfaceLiteral(
  "Blank line separating a replacement-session prompt notice from the first turn's wake input.",
  "\n\n",
);

export const codexResumeInUsePromptNotice = axSurface(
  "Notice prepended to the first turn of a replacement Codex session opened after the stored thread remained locked by another writer (#proj-raft-computer:#151).",
  (sessionId: string): string => [
    `[Raft notice: Your previous Codex session (${sessionId}) was in use by another process (for example, a local Codex app or CLI) and remained locked after retrying, so Raft opened this fresh session and left the old thread untouched.`,
    `Context from that previous session is NOT carried over here. Before continuing, read your MEMORY.md and check your unread Raft messages (raft inbox check) so you do not miss prior context or pending work.]`,
  ].join(" "),
  {
    examples: [
      { title: "Codex thread locked by another writer", args: ["019c9999-aaaa-7bbb-cccc-0123456789ab"] },
    ],
  },
);
/**
 * #proj-raft-computer:#152: user-facing guidance when a Windows Grok launch
 * running through the npm `.cmd` wrapper with no unpacked `grok.exe` times out
 * during ACP `initialize` (OAR's 60-second budget). Kept on OAR via `failHere`
 * because the legacy driver cannot unwrap npm's extensionless `grok.cmd`
 * either. Non-npm `.cmd` wrappers and timeouts on later ACP steps
 * (`authenticate`, `session/new`, `session/load`) do not match.
 */
export function grokWindowsUnpackTimeoutFailure(
  runtimeId: string,
  launch: Pick<OarLaunch, "windowsGrokColdUnpack">,
  error: unknown,
): string | null {
  if (runtimeId !== "grok") return null;
  if (launch.windowsGrokColdUnpack !== true) return null;
  if (oarOpenFailureClass(error) !== "timeout") return null;
  const method = typeof (error as { method?: unknown } | null)?.method === "string"
    ? (error as { method: string }).method
    : typeof ((error as { cause?: { method?: unknown } } | null)?.cause?.method) === "string"
      ? (error as { cause: { method: string } }).cause.method
      : null;
  if (method !== null && method !== "initialize") return null;
  if (method === null && /\b(authenticate|session\/(?:new|load|resume))\b/i.test(errorMessage(error))) return null;
  return GROK_WINDOWS_UNPACK_TIMEOUT_TEXT;
}

/**
 * OAR runtimes CI-verified on Windows (`@botiverse/oar` `verifiedPlatforms`,
 * #oar-raft:#64, #proj-raft-computer:#152). Cursor (Linux-only SDK subprocess
 * until #proj-runtime:#116 lands) stays off Windows for now. Bottega is not
 * here: OAR has verified it on Linux (CI) and macOS (by hand) only.
 */
const OAR_WIN32_SUPPORTED_RUNTIMES: ReadonlySet<string> = new Set([
  "antigravity",
  "claude",
  "codex",
  "dsh",
  "grok",
  "kimi-sdk",
  "opencode",
  "pi",
  "qoder",
  "qwen",
]);

/**
 * Whether the OAR host supports running `runtime` on `platform`.
 * Shared by `OarAgentHost.supports`, `runtimeCapabilityReport`, and
 * `detectRuntimes` (`core.ts`) so OAR-only runtimes that work on Windows stay
 * detected there.
 */
export function isOarRuntimeSupportedOnPlatform(runtime: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32" || OAR_WIN32_SUPPORTED_RUNTIMES.has(runtime);
}

/**
 * Reconciler step 11: a pushed config as a running launch's request takes
 * it: the launch keeps its own session and runner credential (the server's
 * push carries neither for it).
 */
/** S-8: a config's runtime and Codex access choice (`runtimeConfig.codexAccess`, hydrated as a launch reads it). */
function codexAccessSideOf(config: AgentConfig): CodexAccessSide {
  return { runtime: config.runtime, codexAccess: runtimeConfigCodexAccess(hydrateRuntimeConfig(config)) ?? null };
}

function withPushedConfig(current: AgentConfig, pushed: AgentConfig): AgentConfig {
  return {
    ...pushed,
    sessionId: current.sessionId,
    agentCredentialKey: current.agentCredentialKey,
    agentCredentialId: current.agentCredentialId,
    ...(current.agentCredentialExpiresAt !== undefined ? { agentCredentialExpiresAt: current.agentCredentialExpiresAt } : {}),
  };
}

/**
 * Worker v1 (page v16, "The parent's system prompt"): the "## Workers"
 * section at the end of the standing prompt, for an agent on this host whose
 * Server has `worker_v1` on (`AgentConfig.workerV1`); the prompt as it was otherwise.
 */
export function withParentWorkersSection(prompt: AxSurfaceText, config: Pick<AgentConfig, "workerV1">): AxSurfaceText {
  if (config.workerV1 !== true) return prompt;
  // The prompt ends with a line break (systemPrompt.ts): one blank line before the section.
  const gap = String(prompt).endsWith("\n") ? "\n" : "\n\n";
  return composeAxSurfaces(prompt, axSurfaceLiteral("Worker v1: the parent's ## Workers section (page v16)", `${gap}${PARENT_WORKERS_PROMPT_SECTION}\n`));
}
