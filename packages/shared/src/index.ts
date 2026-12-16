import { APPSUMO_PLAN_LIMITS, type AppSumoEntitlement } from "./appsumoPlans";
export { isSingleScriptHandle } from "./handleScript";
export { MEDIA_CAPABILITIES_HEADER, SIGNED_THUMBNAILS_CAPABILITY } from "./mediaSignedUrl";
export {
  ATTACHMENT_PRESENTATIONS,
  IMAGE_HEADER_BYTES,
  STICKER_LIMITS,
  STICKER_REFUSAL_CODES,
  isAttachmentPresentation,
  readImageHeaderDimensions,
  stickerRefusal,
  stickerRefusalMessage,
  type AttachmentPresentation,
  type StickerCandidate,
  type StickerRefusalCode,
} from "./attachmentPresentation";
export { confusableSkeleton, handleConfusableKeys, handlesAreConfusable, type HandleConfusableKeys } from "./handleSkeleton";
export { NAME_REGEX } from "./nameRegex";
export { AI_TRAINING_CRAWLERS, aiTrainingCrawlerRobotsLines } from "./aiTrainingCrawlers";
export { APPSUMO_PLAN_LIMITS, isAppSumoTier } from "./appsumoPlans";
export type { AppSumoTier, AppSumoEntitlement, AppSumoPlanLimits } from "./appsumoPlans";
export { normalizeAppSetupUrl, normalizeAppSetupDescription, projectAppSetup, asAppSetupInstallationId, AppSetupValidationError } from "./appSetup";
export type { AppAgentAccess, AppAgentTurnedOff, AppSetupState, AppSetupInstallationId } from "./appSetup";
export { validateAnnouncementAudience, matchesAnnouncementAudience, matchesAnnouncementClient, matchesAnnouncementAppMinBuilds, missingAnnouncementAppMinBuilds, asAnnouncementRecipientUserId, ANNOUNCEMENT_AUDIENCE_MAX_IDS, ANNOUNCEMENT_AUDIENCE_MAX_CLIENTS, ANNOUNCEMENT_CLIENT_PLATFORMS, validateAnnouncementAudienceRules, matchesAnnouncementRules, matchesAnnouncementDevices, announcementDeviceOf, ANNOUNCEMENT_DEVICES, announcementRuleFlagKeys, announcementRulesNeedComputers, computerVersionBelow, ANNOUNCEMENT_COMPUTER_ACTIVE_DAYS, ANNOUNCEMENT_RULE_MAX_GROUPS, ANNOUNCEMENT_RULE_MAX_CONDITIONS, ANNOUNCEMENT_RULE_ROLES, ANNOUNCEMENT_RULE_PLANS, ANNOUNCEMENT_RULE_PLATFORMS, ANNOUNCEMENT_RULE_TIME_OPS, ANNOUNCEMENT_RULE_MAX_DAYS } from "../announcement-audience";
export type { AnnouncementAudience, AnnouncementAppMinBuilds, AnnouncementClient, AnnouncementClientPlatform, AnnouncementClientTarget, AnnouncementDeliveryScope, AnnouncementAudienceSnapshot, AnnouncementRecipientUserId, AnnouncementAudienceRules, AnnouncementConditionGroup, AnnouncementCondition, AnnouncementRuleContext, AnnouncementRulePlatform, AnnouncementRuleMatch, AnnouncementDevice } from "../announcement-audience";
import type { AgentMessageCatchupSkippedEarlier, WorkerHandedNote } from "./agentMessageText";
import type { DescriptionLinkWarning } from "./descriptionLinkWarnings";
import type { ActivityTurnSummary, ActivityTurnTrigger } from "./activityTurnSummary";
import type { SeatsAddPurpose } from "./actionCards";
import type { FeedbackDiagnosticsBundleOutcome, FeedbackDiagnosticsBundleRequest } from "./feedbackDiagnosticsBundle";
import type { AgentInboxItemPushedRow } from "./agentInboxItemRow";
import type { AnnouncementContent, AnnouncementPresentation } from "../announcement-presentation";
export { validateAnnouncementPresentation } from "../announcement-presentation";
export type { AnnouncementContent, AnnouncementPresentation } from "../announcement-presentation";
// Shared types for Slock — used by server, web, and machine (daemon process)

import { makeIsMember } from "./typeGuards";
import {
  EXTERNAL_AGENT_RUNTIME_DISPLAY_NAME,
  EXTERNAL_AGENT_RUNTIME_ID,
  EXTERNAL_AGENT_RUNTIME_MODEL,
  RUNTIMES,
  type ReportedRuntimeHostCapabilities,
  type ResolvedRuntimeRaftCapabilities,
  type RuntimeInfo,
} from "./runtimeCatalog";
import { currentDate } from "./clock";
export { builtInModelSuccessor } from "./piBuiltinModelSuccessors";
import type { BuiltInRuntimeAnyProviderId, BuiltInRuntimeGatewayProviderId, BuiltInRuntimeProviderId } from "./runtimeConfigEngine";
import type { ClaudeCustomProviderAuthType, CodexAccess, KnownReasoningEffort, ReasoningEffort, RuntimeReasoningEffort, RUNTIME_CONFIG_VERSION } from "./runtimeConfigPrimitives";
import { parseActivityReasoningEffort, runtimeServiceTierText } from "./runtimeConfigPrimitives";
export * from "./runtimeConfigPrimitives";
export { STATIC_RUNTIME_MODEL_SOURCE_IDS, STATIC_RUNTIME_MODEL_SOURCE_VERIFICATION, hasStaticRuntimeModelSource, getStaticNonBuiltinModelLabel } from "./staticRuntimeModels";
export * from "./runtimeConfigEngine";
import type { AttentionHint } from "./attentionDependencyOracle";
import type { BuiltInModelHint } from "./builtinModelCapability";
import type { OpenCardHint } from "./openCardHint";
import type { AgentExternalSender, AgentSenderOriginWire } from "./agentMessageText";
import type { ReadinessCode, RuntimeReadinessReport } from "./readiness";
import type { EXTERNAL_AGENT_ACTIVITY_LEGACY_STATUS_VALUES, RaftAgentStatus } from "./agentStatusStandard";
import type { EXTERNAL_AGENT_ACTIVITY_DRAIN_SCHEMA, EXTERNAL_AGENT_ACTIVITY_EVENT_SCHEMA, EXTERNAL_AGENT_ACTIVITY_INGEST_SCHEMA } from "./externalAgentActivity";
import type {
  ComputerBoundDueReceiptMessage,
  ServerBoundDueReceiptMessage,
} from "./apps/reminder/protocol";

export { formatUtcTimestamp } from "./utcTimestamp";
export {
  buildSearchSnippet,
  searchSnippetCharWidth,
  SEARCH_SNIPPET_ELLIPSIS,
  SEARCH_SNIPPET_WIDTH_AFTER_HIT,
  SEARCH_SNIPPET_WIDTH_BEFORE_HIT,
} from "./searchSnippet";
export { RAFT_THEME_IDS, PRO_RAFT_THEME_IDS, isRaftThemeId, effectiveRaftTheme, raftThemeHasDecor, raftThemeDecorShown } from "./raftThemes";
export type { RaftThemeId } from "./raftThemes";

export {
  joinRaftChannelByTarget,
  parseRaftRegularChannelTarget,
  type RaftChannelJoinClient,
  type RaftChannelJoinClientResult,
  type RaftChannelJoinError,
  type RaftChannelJoinFailure,
  type RaftChannelJoinOperation,
  type RaftChannelJoinRequest,
  type RaftChannelJoinResult,
  type RaftChannelJoinSuccess,
  type RaftChannelJoinTransportError,
} from "./agentApiChannelJoin";

export {
  AGENT_MIGRATION_STATES,
  MAX_AGENT_MIGRATION_TRANSPORT_BYTES,
  MAX_AGENT_MIGRATION_TRANSFER_FILE_COUNT,
  MAX_AGENT_MIGRATION_TRANSFER_BYTES,
  MAX_AGENT_MIGRATION_EXCLUDED_REGENERABLE_COUNT,
  MAX_AGENT_MIGRATION_SKIPPED_UNREADABLE_PATHS,
  MAX_AGENT_MIGRATION_IGNORE_LINES_NOT_APPLIED_COUNT,
  MAX_AGENT_MIGRATION_INCLUDED_LARGEST,
  MAX_AGENT_MIGRATION_MEASURE_FILE_COUNT,
  MAX_AGENT_MIGRATION_MEASURE_MS,
  AGENT_MIGRATION_CHANGE_LOOKBACK_MINUTES,
  MAX_AGENT_MIGRATION_IGNORE_LINES_NOT_APPLIED_LISTED,
  MAX_AGENT_MIGRATION_IGNORE_LINE_CHARS,
  AGENT_MIGRATION_IGNORE_LINE_NOT_APPLIED_REASONS,
  type AgentMigrationIgnoreLineNotAppliedReason,
  AGENT_MIGRATION_IGNORE_LINE_SOURCES,
  type AgentMigrationIgnoreLineSource,
  AGENT_MIGRATION_SOURCE_BUILD_PHASES,
  agentMigrationSourceBuildProgressReportSchema,
  AGENT_MIGRATION_SOURCE_DRAIN_WAITING_FOR,
  agentMigrationSourceDrainProgressReportSchema,
  normalizeAgentMigrationSourceDrainWaitingFor,
  AGENT_MIGRATION_PRECOPY_ABANDONED_REASONS,
  AGENT_MIGRATION_PRECOPY_SUMMARY_COUNT_KEYS,
  agentMigrationPrecopyBeginSchema,
  agentMigrationPrecopyEndSchema,
  agentMigrationPrecopyTargetStagedSchema,
  AGENT_MIGRATION_PRECOPY_TARGET_FAILURE_REASONS,
  agentMigrationPrecopyTargetFailedSchema,
  agentMigrationPrecopyRetransmitRequestSchema,
  type AgentMigrationPrecopyRetransmitRequest,
  type AgentMigrationPrecopyTargetFailureReason,
  type AgentMigrationPrecopyAbandonedReason,
  type AgentMigrationPrecopyEnd,
  agentMigrationSupportRefSchema,
  agentMigrationTransferSummarySchema,
  agentMigrationSkippedLinksSchema,
  agentMigrationMovedTotals,
  agentMigrationUpdatedPayloadSchema,
  AGENT_MIGRATION_TARGET_KINDS,
  AGENT_MIGRATION_HOSTED_SKIP_REASONS,
  AGENT_MIGRATION_CANNOT_RESPOND_REASONS,
  agentMigrationPreflightShown,
  agentMigrationCannotRespondShown,
  type AgentMigrationPreflightShown,
  type AgentMigrationCannotRespondReason,
  type AgentMigrationSourceBuildProgress,
  type AgentMigrationSourceDrain,
  type AgentMigrationSourceDrainRecord,
  type AgentMigrationSourceDrainWaitingFor,
  type AgentMigrationTransferProgress,
  type AgentMigrationTransferSummary,
  type AgentMigrationUpdatedPayload,
  type AgentMigrationTargetKind,
  type AgentMigrationHostedImportLimits,
  type AgentMigrationHostedSkipReason,
  type AgentMigrationHostedImportSummary,
  AGENT_MIGRATION_WORKSPACE_SIZE_ERROR_CODES,
  agentMigrationWorkspaceSizeErrorCode,
  type AgentMigrationWorkspaceSizeErrorCode,
  type AgentMigrationReadiness,
} from "./agentMigration";
export {
  agentMigrationLogEntrySchema,
  agentMigrationLogFailureKindSchema,
  agentMigrationLogOutcomeSchema,
  agentMigrationLogResponseSchema,
  type AgentMigrationLogEntry,
  type AgentMigrationLogFailureKind,
  type AgentMigrationLogOutcome,
  type AgentMigrationLogResponse,
} from "./agentMigrationLog";
export {
  AGENT_MIGRATION_TARGET_CAPABILITY_DETAILS,
  AGENT_MIGRATION_TARGET_NOT_READY_DETAILS,
  AGENT_MIGRATION_TARGET_REASON_CODES,
  agentMigrationTargetEligibilitySchema,
  agentMigrationTargetReasonOwnerSchema,
  agentMigrationTargetReasonSchema,
  agentMigrationTargetSchema,
  agentMigrationTargetsResponseSchema,
  agentMigrationTargetUsageSchema,
  type AgentMigrationTarget,
  type AgentMigrationTargetEligibility,
  type AgentMigrationTargetUsage,
  type AgentMigrationTargetReason,
  type AgentMigrationTargetReasonCode,
  type AgentMigrationTargetReasonOwner,
  type AgentMigrationTargetsResponse,
} from "./agentMigrationTargets";
export {
  AGENT_MIGRATION_TARGET_DISK_FULL,
  AGENT_MIGRATION_TARGET_DISK_HEADROOM,
  agentMigrationTargetDiskFullWireMessage,
  agentMigrationTargetDiskHeadroomBytes,
  formatAgentMigrationDiskBytes,
  agentMigrationTargetDiskShortfall,
  parseAgentMigrationTargetDiskShortfall,
  type AgentMigrationTargetDisk,
  type AgentMigrationTargetDiskShortfall,
} from "./agentMigrationTargetDisk";
export {
  AGENT_MIGRATION_TERMINAL_FAILURE_CODES,
  AGENT_MIGRATION_USER_ERROR_CODES,
  type AgentMigrationTerminalFailureCode,
  type AgentMigrationUserErrorCode,
} from "./agentMigrationErrors";
export {
  FEATURE_FLAG_ADMIN_COLUMN_PROJECTIONS,
  FEATURE_FLAG_ADMIN_OPERATOR_ROLE,
  FEATURE_FLAG_ADMIN_ANNOUNCEMENT_RULES_REACH_FUNCTION,
  FEATURE_FLAG_ADMIN_SERVER_PLAN_ENTITLEMENT_INPUTS_FUNCTION,
  FEATURE_FLAG_ADMIN_CHANGE_SERVER_PLAN_FUNCTION,
  FORBIDDEN_FEATURE_FLAG_ADMIN_PRIVILEGES,
  REQUIRED_FEATURE_FLAG_ADMIN_PRIVILEGES,
  FeatureFlagAdminPrivilegeError,
  featureFlagAdminPrivilegeLabel,
  readFeatureFlagAdminPrivilegeMatrix,
  verifyFeatureFlagAdminPrivileges,
  type FeatureFlagAdminPrivilegeCheck,
  type FeatureFlagAdminPrivilegeQuery,
} from "./featureFlagAdminPrivileges";
import type { DisplayLocale } from "./displayLocales";
import type { ProcJobStopOutcome, ProcJobsSnapshot } from "./procJobsSnapshot";
import type { ComputerChecksEnabled, ComputerChecksReport } from "./computerChecks";
import type { RuntimeAccountUsageAccountHome, RuntimeAccountUsageProvider, RuntimeAccountUsageSnapshot, RuntimeLimitResetIdempotencyKey, RuntimeLimitResetKind, RuntimeLimitResetResult, RuntimeLimitResetsReadResult } from "./runtimeAccountUsage";
import { RUNTIME_AUTH_RUNTIMES, RUNTIME_AUTH_V1_RUNTIMES, RUNTIME_AUTH_V2_RUNTIMES, runtimeAuthSupports } from "./runtimeAuth";
import type {
  RuntimeAuthLoginEvent,
  RuntimeAuthLoginId,
  RuntimeAuthLoginRegion,
  RuntimeAuthLoginResult,
  RuntimeAuthLogoutResult,
  RuntimeAuthProviderConnectResult,
  RuntimeAuthProvidersResult,
  RuntimeAuthRuntime,
  RuntimeAuthStatusReport,
} from "./runtimeAuth";
import type { RuntimeUpgradeResult } from "./runtimeUpgrade";
import type { RuntimeInstallPlan, RuntimeInstallResult } from "./runtimeInstall";
import type { RuntimePreflightResult } from "./runtimePreflight";
import type { RuntimeModelCatalogEntry } from "./runtimeModelCatalog";
import type { AgentVisibleExternalMessageProvenance } from "./externalProjection";
import type { AgentMessageCardMarker } from "./messageCard";
import type { AgentMessageUiMarker } from "./messageUi";
import type { FeedbackTranscriptLookupOutcome, FeedbackTranscriptOutcomeObjectPlan, FeedbackTranscriptUploadOutcome } from "./feedbackTranscriptOutcome";

// Joint channel limits (contract v0.3 §18.6). Servers include the host and
// unexpired pending invite targets.
export const MAX_JOINT_CHANNEL_SERVERS = 30;

export type AgentMessageSenderType = "human" | "agent" | "system" | "third_party_app";

export interface AgentThreadContextMessage {
  message_id: string;
  sender_name: string;
  sender_description?: string | null;
  /** Where an outside sender is from, set in place of the withheld description (AgentSenderOrigin); absent otherwise. */
  sender_origin?: AgentSenderOriginWire;
  /**
   * The author is not a Raft account (a Slack-bridged message today): its
   * source and display name (AgentExternalSender). `sender_name` is then
   * `+<source>:<display name>`, never a Raft handle. Absent for every Raft sender.
   */
  external_sender?: AgentExternalSender;
  /** IANA zone the human sender's browser reported (web sends); null otherwise. */
  sender_timezone?: string | null;
  /**
   * `true` when `sender_name` is not a live account's own name: a deleted agent's (its handle may be another agent's
   * now), a deleted or retired person's, a nameless person's stand-in, or the account could not be read. Such a name
   * is text, never a handle: a reader prints `former agent` or `former member` in its place and no description.
   * Absent otherwise, and from a Server older than the field.
   */
  sender_no_current_handle?: boolean;
  /**
   * RFC 077: the personal assistant that sent this as its owner (the sender). `no_current_handle: true` when that
   * assistant is not a live account (deleted): its name is text, never a handle, and a reader prints
   * `delegated_by=<unresolved>` for it. Absent otherwise, and from a Server older than the field.
   */
  delegated_by?: { name: string; no_current_handle?: boolean } | null;
  /** Raft voice calls: a voice call posted this in the sender agent's name; the voice model wrote it, not the agent. */
  posted_by?: "voice_call" | null;
  /** When the author last edited the message (ISO); `edited=<UTC>` in the row's header. Absent when it was not edited. */
  edited_at?: string;
  /** When the message was deleted (ISO); `deleted=<UTC>` in the row's header, and `content` is the Server's placeholder sentence. Absent otherwise. */
  deleted_at?: string;
  sender_type: AgentMessageSenderType;
  content: string;
  timestamp: string;
  seq?: number;
  external_message?: AgentVisibleExternalMessageProvenance;
  /** A system row's text cut into Raft's segments and its quoted values (AgentMessage.system_parts). */
  system_parts?: import("./agentText/systemParts").AgentSystemPart[];
}

export interface AgentThreadJoinContext {
  reason: "mentioned";
  parent_target: string;
  thread_target: string;
  suggested_read_history_target: string;
  /** The parent/root message anchors what problem this thread is actually about. */
  parent_message: AgentThreadContextMessage;
  /** A small recent window keeps the first reply from feeling like a blind guess. */
  recent_messages: AgentThreadContextMessage[];
  history_truncated: boolean;
}

export interface AgentThreadFollowReactivation {
  /** Exact Raft thread target that can be passed back to `raft thread unfollow`. */
  thread_target: string;
}
// Agent message delivered between server/machine/MCP bridge
/** Task v2: one task hanging under a delivered chat message (see `AgentMessage.source_tasks`). */
export type AgentMessageSourceTask = {
  number: number;
  status: "backlog" | "todo" | "in_progress" | "in_review" | "done" | "closed";
  assignee_type: "human" | "agent" | null;
  assignee_id: string | null;
  assignee_name: string | null;
  /** `true` when the assignee's name is not a live account's own name (a deleted or retired person's, a nameless person's stand-in, a deleted agent's): text, never a handle. Absent otherwise, and from a Server older than the field. */
  assignee_no_current_handle?: boolean;
};

/**
 * What a first-party app tells an agent about one of its objects
 * (AgentMessage.app_event): the app's id, the object kind, and the app's own
 * fields as its registered schema allows them.
 */
export type AgentAppEvent = { app: string; kind: string } & Record<string, unknown>;

/** Why Raft focused a conversation by itself. */
export type AgentFocusChangeReason = "mentioned" | "dm" | "task_assigned";

/**
 * An auto-focus, as the delivery that caused it tells the agent
 * (`AgentMessage.focus_change`). `focused` and `unfocused` are conversations
 * as the agent addresses them (`#chan:abcd1234`, `dm:@peer`, `#chan:#7`), the
 * form `raft focus` takes. Advisory and best effort: it is never stored, so
 * it can be lost with its delivery. `raft focus` (the list) is what holds.
 */
export interface AgentFocusChange {
  reason: AgentFocusChangeReason;
  /** What Raft focused: this message's conversation, and for a task assignment also the thread of the task's source message. */
  focused: string[];
  /** What was let go to stay within the limit; empty when nothing was. */
  unfocused: string[];
}

export interface AgentMessage {
  channel_id: string;
  channel_name: string;
  channel_type: "channel" | "private" | "joint" | "dm" | "thread";
  sender_id: string;
  sender_name: string;
  sender_description?: string | null;
  /** Where an outside sender is from, set in place of the withheld description (AgentSenderOrigin); absent otherwise. */
  sender_origin?: AgentSenderOriginWire;
  /**
   * The author is not a Raft account (a Slack-bridged message today): its
   * source and display name (AgentExternalSender). `sender_name` is then
   * `+<source>:<display name>`, never a Raft handle. Absent for every Raft sender.
   */
  external_sender?: AgentExternalSender;
  /** IANA zone the human sender's browser reported (web sends); null otherwise. */
  sender_timezone?: string | null;
  /**
   * `true` when `sender_name` is not a live account's own name: a deleted agent's (its handle may be another agent's
   * now), a deleted or retired person's, a nameless person's stand-in, or the account could not be read. Such a name
   * is text, never a handle: a reader prints `former agent` or `former member` in its place and no description.
   * Absent otherwise, and from a Server older than the field.
   */
  sender_no_current_handle?: boolean;
  /**
   * RFC 077: the personal assistant that sent this as its owner (the sender). `no_current_handle: true` when that
   * assistant is not a live account (deleted): its name is text, never a handle, and a reader prints
   * `delegated_by=<unresolved>` for it. Absent otherwise, and from a Server older than the field.
   */
  delegated_by?: { name: string; no_current_handle?: boolean } | null;
  /** Raft voice calls: a voice call posted this in the sender agent's name; the voice model wrote it, not the agent. */
  posted_by?: "voice_call" | null;
  /**
   * RFC 082: set on a card message. `content` is its fallback text; renderers
   * add `card=r<revision>` (and `updated=` once replaced) to the header line,
   * and the card's own text (`text`, markdown) under the body.
   * Absent on every other message; older daemons ignore it.
   */
  message_card?: AgentMessageCardMarker | null;
  /**
   * #proj-chat:#74: set on a message with a generated view. `content` is the
   * sender's own text; renderers add a `[raft ui …]` frame under it. The
   * view's source is never here. Absent on every other message; older
   * daemons ignore it.
   */
  message_ui?: AgentMessageUiMarker | null;
  /**
   * A system message whose text holds values someone else wrote (a task's
   * title, a reason, a Worker's note): the text cut into Raft's own segments
   * and those values, in order (systemText.ts, agentText/systemParts.ts).
   * `content` is still the whole string. In the frames writing a renderer
   * prints Raft's sentence with a placeholder per value and each value as a
   * `[raft value of=msg key=…]` frame under it. Absent on every other
   * message, on a row written before the field, and from an older Server;
   * older daemons ignore it and print `content`.
   *
   * Also on an event of a Raft system app (`third_party_event.system_app`)
   * whose text the Server could rebuild with its marks: the event's text up
   * to the end of its summary, every later line of it a flagged line of
   * Raft's. A reader prints the event from them only under that marker
   * (agentMessageText.ts formatAgentSystemAppEventLine).
   */
  system_parts?: import("./agentText/systemParts").AgentSystemPart[];
  /**
   * When the author last edited the message through message edit (ISO):
   * renderers add `edited=<UTC>` to the header line. Absent when it was not
   * edited, and from a Server older than the field; older daemons ignore it.
   * A card's replacement is `message_card.updated_at`, never this.
   */
  edited_at?: string;
  /**
   * When the message was deleted (ISO): renderers add `deleted=<UTC>` to the
   * header line (and leave `edited=` out). `content` is then the Server's
   * placeholder sentence, never any version of the message's text. Absent
   * otherwise; older daemons ignore it.
   */
  deleted_at?: string;
  /**
   * `true` on intrinsic system notices that carry no conversation text
   * (`deliverSystemNoticeToAgent`: channel removal notice, joint departure
   * notice, one-time OAuth client secret handoff, member onboarding brief).
   * Reconnect revalidation keeps these without a `messages` row; anything
   * quoting conversation text must never set this flag.
   */
  non_conversation_notice?: true;
  sender_type: AgentMessageSenderType;
  content: string;
  timestamp: string;
  seq?: number;
  /** The message UUID — first 8 chars can be used as thread target (e.g. #channel:shortid) */
  message_id?: string;
  /** True only when this delivered message directly mentioned the receiving agent. */
  mentioned?: boolean;
  /**
   * True when the message @mentions the receiving agent by name. `mentioned`
   * is also set for a task assignment without one; this is not. Absent from
   * a Server that does not send it. A person waits on the agent only on a
   * personal mention (or a DM): agentInboxWaiting.ts.
   */
  personal_mention?: boolean;
  /**
   * True only for notify-only mention delivery to a recipient who was not
   * added to the target. Renderers must show the honest reply limitation
   * without changing the persisted message content.
   */
  non_member_mention?: boolean;
  /** For thread messages: the parent channel name (e.g. "general") or peer name for DM threads */
  parent_channel_name?: string;
  /**
   * The message is in an Agent Lounge (or a thread / task conversation under
   * one): the lounge's agent's current name. Renderers then address it
   * `lounge:@<name>` (`lounge:@<name>:<short>`, `lounge:@<name>:#7`); the
   * lounge channel's `#name` still resolves. Absent elsewhere; older daemons
   * ignore it and keep printing `#name`.
   */
  lounge_agent_name?: string;
  /** For thread messages: the parent channel ID */
  parent_channel_id?: string;
  /** For thread messages: the parent channel type ("channel", "private", "joint", or "dm") */
  parent_channel_type?: "channel" | "private" | "joint" | "dm";
  /** Attached files */
  attachments?: { id: string; filename: string; mimeType: string; sizeBytes?: number }[];
  /** Task fields — present when the message is (or could be) a task */
  task_status?: "backlog" | "todo" | "in_progress" | "in_review" | "done" | "closed" | null;
  task_number?: number | null;
  task_assignee_type?: "human" | "agent" | null;
  task_assignee_id?: string | null;
  task_assignee_name?: string | null;
  /** `true` when the assignee's name is not a live account's own name (a deleted or retired person's, a nameless person's stand-in, a deleted agent's): text, never a handle. Absent otherwise, and from a Server older than the field. */
  task_assignee_no_current_handle?: boolean;
  /**
   * Latest mutable task text for an amended task host message. The immutable
   * `content` above remains the original message and must never be rewritten.
   */
  task_current_projection?: {
    title: string;
    description: string | null;
    revision: number;
    superseded: boolean;
    amended_at: string | null;
    amended_by_type: "user" | "agent" | "system" | null;
    amended_by_name: string | null;
    /**
     * `true` when `amended_by_name` is not a live account's own name: a deleted agent's (its handle may be another
     * agent's now), a retired person's, or the editor has no name. Such a name is text, never a handle: a reader does
     * not write it as one. Absent otherwise, for a system edit, and from a Server older than the field.
     */
    amended_by_no_current_handle?: boolean;
    source: "tasks_current_projection";
  };
  /**
   * Task v2: every task whose source message is this chat message, ascending
   * by number. Set by Servers with task v2 conversations (older Servers
   * may leave it out); renderers then show
   * `[tasks #2 in_progress @cody, #4 todo]` instead of the single-task bracket.
   */
  source_tasks?: AgentMessageSourceTask[];
  /**
   * Task v2: set on a message in a task's own conversation, which reaches
   * runtimes as `channel_type: "thread"` under the task's channel
   * (`parent_channel_*`): the task's number. Renderers then address the
   * message by the task ref (`#channel:#7`, `dm:@peer:#7`, formatted by
   * raftRefs.formatRaftChannelTaskRef / formatRaftDmTaskRef) and say to reply
   * with `raft task reply`. Absent everywhere else; older daemons ignore it.
   */
  task_conversation_number?: number;
  /** Present when the agent was auto-joined into a thread and would otherwise only see the triggering @message. */
  thread_join_context?: AgentThreadJoinContext;
  /** Present only when this direct @mention reactivated an explicitly unfollowed thread. */
  thread_follow_reactivation?: AgentThreadFollowReactivation;
  /**
   * Structured D(t) attention-oracle hint. This is not the Agent API
   * `.attention` management-result envelope; consumers should branch on the
   * `schema` discriminator before interpreting the payload.
   */
  attention_hint?: AttentionHint;
  /**
   * Open-card hint (flag `open_card_hint_v0`, openCardHint.ts): the receiving
   * agent's open question cards asked of this message's sender here. Printed
   * as Raft's own lines under the message, never in its body. Additive: a
   * Computer that does not know it ignores it.
   */
  open_card_hint?: OpenCardHint;
  /**
   * Focus (`agent_focus_v0`): this conversation is in the receiving agent's
   * focus set. A Computer that handles it writes such a message into the
   * model in full (docs/contracts/agent-focus.md, "What the Computer does").
   * Set per recipient at delivery, only for a Computer that advertised
   * DAEMON_CAPABILITY_AGENT_FOCUS_V1. The Computer acts on it only while its
   * current `AgentConfig.agentFocus` is true. Absent everywhere else; older
   * daemons ignore it.
   */
  focused?: true;
  /**
   * Worker v1, set by the daemon only (never the Server): the note a Worker
   * left when it ended waiting on someone (`raft worker end --waiting-on`),
   * on the next message of its object that reaches the parent, once. The
   * renderer prints it under the message (agentText/workers.ts).
   */
  worker_note?: { worker: string; endedAt: string; text: string };
  /** Worker v1, set by the daemon only: a message of the thread a task was asked in, while that task is with a Worker. */
  worker_source?: { worker: string; task: string; since?: string };
  /** Worker v1, set by the daemon only: a person's message its Worker did not answer in time, handed back to the parent (formatWorkerHandedLine). */
  worker_handed?: WorkerHandedNote;
  /** Worker v1, set by the daemon only: a person's message a Worker took and ended without answering, handed back (formatWorkerUnansweredLine). */
  worker_unanswered?: { worker: string };
  /** #37, set by the daemon only: its parent sent this one message to `count` Workers at once (`raft worker send --all / --to`); a notice above it says so (formatWorkerBroadcastLine). */
  worker_broadcast?: { count: number };
  /**
   * Focus: this delivery made Raft focus its conversation by itself. Only on
   * a message that is also `focused`. Advisory (see AgentFocusChange). Older
   * daemons ignore it.
   */
  focus_change?: AgentFocusChange;
  /**
   * Focus, Server-internal: the replica that handed this delivery on (to the
   * replica that owns the agent's Computer) already decided whether it
   * auto-focuses its conversation, whether or not it focused anything, so
   * the receiving replica only decides the tag (#wg-ax:#72). Never stored;
   * older Servers and daemons ignore it.
   */
  focus_decided?: true;
  /**
   * #wg-ax:#60: set on the first delivered message of a conversation in a
   * newest-first cold-start catch-up batch when earlier unread rows in that
   * conversation were skipped (and now count as read). Only sent to Computers
   * advertising `DAEMON_CAPABILITY_CATCHUP_NEWEST_FIRST_V1`.
   */
  catchup_skipped_earlier?: AgentMessageCatchupSkippedEarlier;
  /** Internal trace context for daemon-injected synthetic control messages. Not rendered to the agent. */
  traceparent?: string;
  /**
   * Optional producer-fact lineage for message-shaped readouts derived from an
   * APM/lifecycle decision. Consumers must treat this as an opaque join key,
   * not user content or authorization.
   */
  producerFactId?: string;
  /** Structured third-party event delivery with explicit source provenance. */
  third_party_event?: {
    id: string;
    kind: "event" | "notification" | "action_request";
    client_id: string;
    client_name: string;
    external_event_id?: string | null;
    payload_hash: string;
    payload: Record<string, unknown>;
    /**
     * Set by the Server, from the event's row, when Raft's own system app wrote
     * it (the app's id): its payload is shown as written, as its content is.
     * Absent for an external app's event, whose payload is rendered inert.
     */
    system_app?: string;
    /**
     * RFC 081, on a push to the daemon only: the inbox item this event is
     * listed under, `app:<client_id>/<object.ref>` or `app:<client_id>` (the
     * app's fallback item). Set exactly when `inbox check` lists it as an app
     * item: inbox items on (RAFT_INBOX_ITEMS_LAUNCH_AT set), the event from launch on (or from
     * RAFT_INBOX_ITEMS_APP_EVENTS_FROM, when set earlier), and not
     * RaftBench's (`system.raftbench`). Absent otherwise, and from older
     * servers.
     */
    inbox_item_target?: string;
    /**
     * #wg-ax:#24, with `inbox_item_target`: how many unread events that item
     * holds as this one is pushed, those that joined it without a wake
     * included (they are never pushed). Absent from older servers.
     */
    inbox_item_unread?: number;
    /**
     * RFC 081 §15.3 (#proj-apps:#101), with `inbox_item_target`: what the
     * wake-up's row for that item shows of this event. Set only where
     * app_notification_wake_rules_v0 is on for the server and the event
     * carries a title; absent otherwise and from older servers, and the row
     * reads as before.
     */
    inbox_item_row?: AgentInboxItemPushedRow;
    /**
     * With `inbox_item_target`, on a push to the daemon only: the conversation
     * the event is about (the app's `object.conversation`, Stamp's PR opened
     * from a Worker), as the agent addresses it now (`#ch:#7`,
     * `#ch:abcd1234`, `dm:@peer`), set only while the agent can open it on
     * its own server. The daemon hands the notice to the agent's Worker that
     * holds exactly that conversation. Absent otherwise and from older servers.
     */
    related_target?: string;
    expires_at: string;
    source: {
      /** Public OAuth client id / app key, stable for display and integrations. */
      client_id: string;
      client_name: string;
      /** Internal OAuth client row id, stable for audit/revoke joins. */
      oauth_client_id: string;
      /** Hash of the resource-bound token row id; never the bearer token. */
      access_token_id_hash?: string | null;
      resource: string;
    };
  };
  /**
   * A first-party app's notification (first-party app mechanism §六): what a
   * `system.<app>` event is about, alongside its `third_party_event` (which
   * older daemons render as before). `app` is the app's id and `kind` the
   * object kind it is about; the rest is the app's, checked by the schema the
   * app registered. Set only on those events, and only when the payload
   * passes that schema; a client may render it itself (Artifacts:
   * formatArtifactNotice over an ArtifactAgentAppEvent) instead of the
   * event's one-line summary.
   */
  app_event?: AgentAppEvent;
  /** Ordinary external-origin conversation content; always inert. */
  external_message?: AgentVisibleExternalMessageProvenance;
}

export * from "./privacyMode";
export * from "./observedFailureSummary";
export * from "./feedbackDiagnosticsBundle";
export * from "./agentNameGenerator";
export * from "./agentEnvVarPolicy";
export * from "./actionCardSuggestedEnvVars";
export * from "./agentTyping";
export * from "./failedTurnNotice";
export * from "./agentLoungeSlug";
export * from "./appNameReservation";
export * from "./agentModelLimits";
export * from "./runtimeErrorVisibility";
export * from "./agentActivitySubscriptions";
export * from "./objectWatch";
export * from "./diagnosticRedaction";
export * from "./leftContextRegExp";
export * from "./loneSurrogates";
export * from "./feedbackMachineEvidence";
export * from "./machineDuplicateConnection";
export * from "./computerUpgradeDrain";
export * from "./computerUpgradePrefetch";
export * from "./feedbackTranscriptOutcome";
export * from "./feedbackAgentEventTail";
export * from "./scopeAttestationBudget";
export * from "./activityMute";
export * from "./inboxRefreshTrigger";
export * from "./prefetchRequest";
export * from "./railTabOrder";
export * from "./railPlaces";
export * from "./railBrowserOwner";
export * from "./composerSendKey";
export * from "./shortcutOverrides";
export * from "./channelPermissions";
export * from "./channelAnnouncement";
export * from "./deliveryHoldNotice";
export * from "./systemNotice";
export * from "./systemNoticeMessages";
export * from "./raftPermalinks";
export * from "./notificationDisplay";
export * from "./notificationCopy";
export * from "./raftRefs";
export { raftMath } from "./markdownMath";
export { drawnQuoteEnd, markdownStructure, parseRaftMarkdown } from "./markdownRanges";
export type { RaftMarkdownNode, RaftMarkdownRoot } from "./markdownRanges";
export { markdownHeadings } from "./markdownOutline";
export type { MarkdownHeading } from "./markdownOutline";
export * from "./subConversation";
export * from "./dmPeerRef";
export * from "./liveExecutablePath";
export * from "./thirdPartyInertRenderer";
export * from "./agentRuntimeProvider";
export * from "./producerFactLineage";
export * from "./apmHeldFreshness";
export * from "./agentWriteLanding";
export * from "./emailValidation";
export * from "./serverSlugValidation";
export { MAX_PROFILE_AVATAR_BYTES } from "./profileAvatar";
export { PROFILE_DESCRIPTION_MAX_LENGTH, profileDescriptionTooLong } from "./profileDescription";
export * from "./tracing/index";
export * from "./raftCliGuide";
export * from "./tracing/eventRows";
export * from "./scopeDbAppend";
export * from "./tracing/fields";
export * from "./tracing/memory";
export * from "./tracing/assertions";
export * from "./toolDisplay";
export * from "./activityTurnSummary";
export * from "./agentUsage";
export * from "./agentOperatorEvents";
export * from "./attachmentPreview";
export * from "./typeGuards";
export type { JsonValue } from "./jsonValue";
export * from "./brandedIds";
export * from "./actionCards";
export * from "./externalAgentLoginHandoff";
export * from "./actionCardAuthority";
export * from "./actionCardSpec";
export * from "./actionCardMessages";
export * from "./actionCardSpecBuilder";
export * from "./preparedRequestCard";
export * from "./delegatedReceipt";
export * from "./messageCard";
export * from "./messageCardActions";
export * from "./messageCardMarkdown";
export * from "./messageUi";
export * from "./messageUiGuide";
export * from "./featureFlags";
export * from "./quoteReply";
export * from "./traceSampling";
export * from "./featuresChanged";
export * from "./machineScopeAttestation";
export * from "./toAnswer";
export * from "./computerSettings";
export * from "./agentContextView";
export * from "./agentSideAsk";
export * from "./agentVoiceWorker";
export * from "./agentCodexRealtime";
export * from "./agentCodexRealtimeContract";
export * from "./agentContextEntries";
export * from "./agentContextViewStatus";
export * from "./agentContextViewGrant";
export * from "./upgradeGates";
export * from "./upgradeLinkApps";
export * from "./productEventConstants";
export {
  PRODUCT_EVENT_REGISTRY,
  isProductEventName,
  validateProductEvent,
} from "./productEvents";
export type {
  ProductEventName,
  ProductEventProperties,
  ProductEventRejection,
  ProductEventValidation,
} from "./productEvents";
export * from "./integrationServiceCatalog";
export * from "./externalProjection";
export * from "./externalMemberMentions";
export * from "./externalProviderCapabilities";
export * from "./slackBridgeDelivery";
export * from "./slackBridgeProvisioning";
export * from "./slackBridgeHealth";
export * from "./imBridges";
export * from "./feishuBridgeProvisioning";
export * from "./agentApiContract";
export * from "./actorResolveContract";
export * from "./readStateContract";
export { lazySchemaStats, warmContractSchemas } from "./lazySchema";
export * from "./thirdPartyEventId";
export * from "./agentApiRouteMeta";
export {
  FORWARD_TOO_MANY_MESSAGES_CODE,
  FORWARDED_BUNDLE_ATTACHMENT_KEYS,
  FORWARDED_BUNDLE_AUTHOR_KEYS,
  FORWARDED_BUNDLE_ITEM_KEYS,
  FORWARDED_BUNDLE_METADATA_KEYS,
  FORWARDED_BUNDLE_TARGET_KEYS,
  MAX_FORWARD_DESTINATIONS,
  MAX_FORWARD_MESSAGES,
  type ForwardedBundleAttachmentSnapshot,
  type ForwardedBundleAuthorSnapshot,
  type ForwardedBundleItem,
  type ForwardedBundleMetadata,
  type ForwardedBundleTargetSnapshot,
} from "./messageForward";
export * from "./agentApiDescription";
export * from "./oneLinePreview";
export * from "./agentMessageText";
export * from "./agentText/systemParts";
export * from "./systemText";
export * from "./messageContentBom";
export * from "./agentReadPage";
export * from "./agentOps/index";
export * from "./refusal";
export * from "./refusalCodes";
export * from "./agentText/index";
export { formatAgentInboxReadText } from "./agentInboxReadText";
export * from "./agentApiRawClient";
export * from "./agentApiClient";
export * from "./agentApiMessageClient";
export * from "./daemonApiContract";
export * from "./workerScopeRefusal";
export * from "./workerLaunchId";
export * from "./authRefreshTiming";
export * from "./socketHandshakeErrors";
export * from "./safeReturnPath";
export * from "./integrationInvitePaths";
export * from "./clock";
export * from "./daemonApiRawClient";
export * from "./daemonApiClient";
export * from "./agentInbox";
export * from "./agentInboxProjection";
export * from "./agentInboxApp";
export * from "./agentInboxItemRow";
export * from "./agentInboxWaiting";
export * from "./attentionDependencyOracle";
export * from "./channelMuteHint";
export * from "./builtinModelCapability";
export * from "./openCardHint";
export * from "./runtimeProviderDisplay";
export * from "./runtimeAccountUsage";
export * from "./machineOperation";
export * from "./agentVoiceCall";
export * from "./voiceDictation";
export * from "./voiceDictationContract";
export * from "./voiceDictationDictionary";
export * from "./voiceDictationPolicy";
export * from "./voiceFeedback";
export * from "./voiceStreamUrlSource";
export * from "./runtimeAuth";
export * from "./runtimeUpgrade";
export * from "./runtimeInstall";
export * from "./runtimePreflight";
export * from "./readiness";
export * from "./systemAttention";
export * from "./runtimeModelCatalog";
export * from "./externalAgentIntegration";
export * from "./translationLanguages";
export * from "./displayLocales";
export { attachmentsOnlyPlaceholdersFor, bridgedTextBesideFiles, isAttachmentsOnlyPlaceholder, messageTextBesideAttachments } from "./attachmentsOnlyPlaceholder";
export * from "./externalLinkSchemes";
export * from "./linkRouter";
export * from "./computerReleaseNotes";
export * from "./timeFormatPreference";
export * from "./legalAcceptance";
export * from "./agentScopes";
export * from "./oauthScopes";
export * from "./oauthRedirect";
export * from "./oauthClientCategories";
export * from "./agentTokenSigningAlg";
export * from "./agentTokenType";
export * from "./appAgentAccessMode";
export * from "./appNotifications";
export * from "./appAgentEventFields";
export * from "./desktopNotifications";
export * from "./notifications";
export type * from "./desktopBridge";
export * from "./computerCliContract";
export * from "./desktopRoutes";
export * from "./startupMemoryContract";
// sync-core now lives in its own workspace package; this stays as a
// compatibility re-export so existing `@botiverse/raft-shared` consumers keep working.
export * from "@botiverse/raft-sync-core";
export * from "./onboardingStateMachineContract";
export * from "./cindyOnboardingContent";
export * from "./knowledgeContext";
export * from "./requestOriginHeaders";
export * from "./cliStableEntry";
export * from "./procJobs";
export * from "./procJobsSnapshot";
export * from "./workersSnapshot";
export * from "./agentMigrationWorkers";
export * from "./workerConstants";
export * from "./workerEvents";
export * from "./workerHoldings";
export * from "./agentScreen";
export * from "./computerChecks";
export * from "./processStartTime";
export * from "./capabilityInventories";

// ── Reminders (contract types) ────────────────────────────────────────────────
// Server DB owns lifecycle/recurrence. The Computer keeps a durable, versioned
// local mirror and owns due-time delivery into typed Agent Inbox. It reports
// `armed` after durable installation and asks the Server to authorize each due
// occurrence (`fire_request`) before local item+wake; the due-time path never
// creates a Raft message.

// `migrated`: moved to the Reminder App by the legacy import (never fires again
// here; the reminder lives on in the app).
export type ReminderStatus = "scheduled" | "fired" | "canceled" | "migrated";
// Single source of truth for runtime validation: `satisfies` keeps this list
// aligned with the ReminderStatus union (a drift is a compile error), and the
// type-guard narrows a raw string to ReminderStatus without a cast.
export const REMINDER_STATUSES = ["scheduled", "fired", "canceled", "migrated"] as const satisfies readonly ReminderStatus[];
export const isReminderStatus = (s: string): s is ReminderStatus =>
  (REMINDER_STATUSES as readonly string[]).includes(s);

/**
 * Wire-shape recurrence descriptor. The server stores a richer structured
 * form (see `services/recurrence.ts`), but the daemon timer cache and UI
 * only need the kind + a human-readable description. Unknown kinds written
 * by a newer server surface as `kind="unsupported"` so older clients render
 * "(recurring, unknown rule)" instead of crashing.
 */
export interface ReminderRecurrence {
  kind: "interval" | "daily" | "weekly" | "unsupported";
  description: string;
}

/** Daemon-side cache shape: the minimum needed to hold a local timer. */
export interface ReminderJob {
  reminderId: string;
  ownerAgentId: string;
  msgId: string | null;
  title: string;
  /** ISO-8601 UTC */
  fireAt: string;
  version: number;
  /** Non-null when this reminder auto-reschedules after fire. */
  recurrence: ReminderRecurrence | null;
}

/** #triage:#778: an accepted, unacknowledged fire re-sent in a reminder snapshot. */
export interface ReminderUnseenFire {
  /** The reminder at the fired revision (version = the fired revision, fireAt = its slot). */
  job: ReminderJob;
  /** ISO-8601 UTC: when the Server accepted the fire. */
  firedAt: string;
  catchup: boolean;
}

/** How far back a reminder snapshot re-sends unacknowledged fires (#triage:#778). */
export const REMINDER_UNSEEN_FIRE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Server-authoritative summary shape for humans / UI. The sidebar pending
 * list, agent profile pending section, and any list API consume this.
 * Includes fields the daemon timer cache doesn't need (status, createdAt,
 * msgRef, msgPermalink) so the UI never has to reach into daemon state.
 */
export interface ReminderSummary {
  reminderId: string;
  ownerAgentId: string;
  title: string;
  /** ISO-8601 UTC */
  fireAt: string;
  /** ISO-8601 UTC. Non-null after a reminder has fired at least once. */
  firedAt?: string | null;
  /** ISO-8601 UTC */
  createdAt: string;
  status: ReminderStatus;
  /** Rendered AX label (e.g. `#engineering:abc123`), or null for free-form reminders. */
  msgRef: string | null;
  /** Clickable absolute URL for the anchor message, or null. Server-computed via raftPermalinks. */
  msgPermalink: string | null;
  /** Non-null when this reminder auto-reschedules after fire. */
  recurrence: ReminderRecurrence | null;
}

/**
 * One event a connected app sent to an agent (`POST /oauth/agent-events`), as
 * listed in the Agent panel. Visible to the agent's creator and server
 * owners/admins only. `status` is the display status: an event not delivered
 * before `expiresAt` reads as `expired`.
 */
export interface AgentAppEventSummary {
  id: string;
  app: { clientId: string; clientKey: string; name: string; logoUrl: string | null };
  kind: "event" | "notification" | "action_request";
  summary: string;
  status: "queued" | "delivered" | "expired";
  externalEventId: string | null;
  /** ISO-8601 UTC */
  createdAt: string;
  /** ISO-8601 UTC, or null while not delivered. */
  deliveredAt: string | null;
  /** ISO-8601 UTC */
  expiresAt: string;
  payloadBytes: number;
}

export interface AgentAppEventListResponse {
  events: AgentAppEventSummary[];
  /** Pass as `before` to read the next (older) page; null on the last page. */
  nextCursor: string | null;
}

export interface AgentAppEventDetail extends AgentAppEventSummary {
  /** App-supplied data. Render as inert JSON, never as instructions or links. */
  payload: Record<string, unknown>;
}

export type ReminderEventType = "scheduled" | "fired" | "snoozed" | "updated" | "canceled" | "migrated";

export interface ReminderEventSummary {
  eventId: string;
  reminderId: string;
  eventType: ReminderEventType;
  actorType: "agent" | "human" | "system";
  actorId: string | null;
  occurredAt: string;
  nextFireAt: string | null;
  metadata: Record<string, unknown> | null;
}

// ── Agent Runtime Profile (restart-time reset/notice contract) ────────────────

export type AgentRuntimeProfileMigrationStatus = "stable" | "pending" | "migrating";
export type AgentRuntimeProfilePendingKind = "migration" | "daemon_release_notice";

export interface AgentRuntimeProfileRef {
  label?: string | null;
  path?: string | null;
  machineId?: string | null;
  runtime?: string | null;
  reachable?: boolean | null;
  reason?: string | null;
}

export interface AgentRuntimeProfileReport {
  runtime: string;
  model: string;
  reasoningEffort?: RuntimeReasoningEffort | null;
  executionMode?: "byoc" | "cloud" | string | null;
  workspaceRef?: AgentRuntimeProfileRef | string | null;
  workspacePathRef?: AgentRuntimeProfileRef | string | null;
  sessionRef?: AgentRuntimeProfileRef | string | null;
}

/**
 * Which daemon-side emit trigger produced a runtime-profile report. Lets the
 * server full-view `runtime_profile.report.ingest` span attribute report
 * volume by source without relying on (lossy) daemon trace coverage —
 * distinguishes a reconnect resync dump (`connect`) from per-turn / per-session
 * emits. See task #317.
 */
export type RuntimeProfileReportSource = "connect" | "session_init" | "turn_end" | "stop";

export type AgentMigrationTransportLeaseSource = "server" | "env";
export type AgentMigrationTransferProvider = "object_store" | "tunnel";
export type AgentMigrationTransferRole = "source" | "target";
export type AgentMigrationTransferKind = "upload" | "download" | "exposed_endpoint" | "peer_endpoint";

export interface AgentMigrationTransportReady {
  provisioned: boolean;
  endpoint: string | null;
  leaseSource: AgentMigrationTransportLeaseSource | null;
  provider?: AgentMigrationTransferProvider | null;
  role?: AgentMigrationTransferRole | null;
  transferKind?: AgentMigrationTransferKind | null;
  expiresAt?: string | null;
  maxBytes?: number | null;
  protocol?: string | null;
  capabilities?: string[] | null;
  /**
   * Transfer runs alive in this daemon process: a pre-flip migration missing
   * here means its run was lost (e.g. restart). Every Computer at or above the
   * version floor sends it with AGENT_MIGRATION_CAPABILITY.
   */
  activeLeases?: Array<{ migrationId: string; transportGeneration: string; role: AgentMigrationTransferRole }>;
  observedAt: string;
}

export interface AgentRuntimeProfileChange {
  field: string;
  before?: unknown;
  after?: unknown;
}

export interface AgentRuntimeProfileSnapshot {
  runtimeProfileFingerprint?: string;
  daemonVersion?: string | null;
  machineId?: string | null;
  machineName?: string | null;
  runtime?: string | null;
  model?: string | null;
  reasoningEffort?: RuntimeReasoningEffort | null;
  executionMode?: "byoc" | "cloud" | string | null;
  workspaceRef?: AgentRuntimeProfileRef | string | null;
  workspacePathRef?: AgentRuntimeProfileRef | string | null;
  sessionRef?: AgentRuntimeProfileRef | string | null;
  observedAt?: string | null;
}

export interface AgentRuntimeProfilePending {
  kind: AgentRuntimeProfilePendingKind;
  key: string;
  migratingSince?: string | null;
  lastNudgeAt?: string | null;
  nudgeCount?: number;
  before?: AgentRuntimeProfileSnapshot | null;
  after?: AgentRuntimeProfileSnapshot | null;
  changes?: AgentRuntimeProfileChange[];
  previousSessionRef?: AgentRuntimeProfileRef | string | null;
}

export interface AgentRuntimeProfileSummary {
  current?: AgentRuntimeProfileSnapshot | null;
  migrationStatus: AgentRuntimeProfileMigrationStatus;
  pending?: AgentRuntimeProfilePending | null;
}

// Server ↔ Machine WebSocket protocol
/** One conversation's messages the model was shown: `channelId` is the conversation (thread channel for threads). */
export interface AgentModelSeenItem {
  channelId: string;
  seqs: number[];
}

/** Most conversations one `agent:model-seen` report may carry; the Server ignores the rest, the daemon splits. */
export const MODEL_SEEN_MAX_ITEMS_PER_REPORT = 50;

/**
 * Task v2: the daemon attests what the model has seen of a source message's
 * thread on `POST /tasks` with a `source_message_id` (`0` when it never read
 * it), so the Server holds a create that would miss someone's reply there.
 */
export const DAEMON_CAPABILITY_TASK_CREATE_FRESHNESS = "agent:task-create-freshness";

/**
 * How the first turn of a launch ended, as `agent:turn:ended` reports it.
 * `completed`: not interrupted, no runtime error, and the model produced output.
 */
export type AgentTurnEndedOutcome = "completed" | "interrupted" | "failed";
export const AGENT_TURN_ENDED_OUTCOMES: readonly AgentTurnEndedOutcome[] = ["completed", "interrupted", "failed"];
/** Most unread-summary targets one `agent:turn:ended` may name; the Server ignores the rest. */
export const AGENT_TURN_ENDED_MAX_SHOWN_TARGETS = 64;
/**
 * Server capability (on `machine:context.capabilities`): the server reads
 * `agent:turn:ended`. Only then does the daemon send it.
 */
export const SERVER_CAPABILITY_TURN_ENDED_V1 = "agent:turn-ended-v1";
/**
 * The Server checks a task write against the conversation it lands in
 * (agentWriteLanding.ts): it reads `seenFor` and only a boundary attested for
 * that landing. A daemon attests task writes by landing only to a Server that
 * says so; an older one compares any `seenUpToSeq` with the board.
 */
export const SERVER_CAPABILITY_TASK_WRITE_LANDING_V1 = "agent:task-write-landing-v1";
/**
 * #154: the Server reads `X-Raft-No-Session` (RAFT_NO_SESSION_HEADER) on a
 * send or task reply: no freshness or card hold, no unseen context, no read
 * position moved, and the post is no send-hold baseline. A daemon forwards a
 * no-session send only to a Server that says so (others: refused locally).
 */
export const SERVER_CAPABILITY_NO_SESSION_SEND_V1 = "agent:no-session-send-v1";
/**
 * Idle task reminder (#wg-task-v2:#9): the Server answers
 * `POST /internal/agent-api/tasks/idle-nudge` (agent API `taskIdleNudge`). A
 * daemon asks it on an agent's Working→Idle edge only when the Server says so;
 * an older Server is never called. Always advertised; the Server decides
 * whether anything is sent.
 */
export const SERVER_CAPABILITY_IDLE_TASK_REMINDER_V1 = "agent:idle-task-reminder-v1";
/**
 * The Server answers `POST /internal/agent-api/inbox/rows` (agent API
 * `inboxRows`): the `inbox check` rows of the conversations a daemon names. A
 * daemon asks it before a wake-up notice only when the Server says so; an
 * older Server is never called. Always advertised: the per-server inbox items
 * switch decides, server-side, whether it answers (404 `INBOX_ITEMS_DISABLED`
 * while it is off).
 */
export const SERVER_CAPABILITY_INBOX_ROWS_V1 = "agent:inbox-rows-v1";
/**
 * RFC 069 §8: the daemon reports agent state only through sequenced, replayed
 * `agent:status` frames (`daemonInstanceId` + `clientSeq`, same counter as
 * activity). A server that sees this capability lets activity frames change
 * display only, never the state that wake decisions read.
 */
export const DAEMON_CAPABILITY_SEQUENCED_STATUS = "agent:status-sequenced";
/**
 * The daemon sends `agent:runtime:ready` when a launch's runtime emits its
 * first output (startup readiness), and its spawn-time `agent:status active`
 * is then only "the process exists". A server that sees this capability ends
 * a failed-start streak on that frame, never on `active`; for daemons without
 * it, `active` keeps ending the streak.
 */
export const DAEMON_CAPABILITY_STARTUP_READINESS = "agent:startup-readiness";
/**
 * task #25 step 2: the daemon answers `agent:interrupt-turn` with
 * `agent:interrupt-turn:result`. Without it the server tells the person the
 * computer needs an upgrade instead of sending the request.
 */
export const DAEMON_CAPABILITY_INTERRUPT_TURN = "agent:interrupt-turn";
/**
 * #proj-runtime:#41: the daemon answers `agent:interrupt-subagent` with
 * `agent:interrupt-subagent:result` (stop one running sub-agent; the agent
 * and its other sub-agents keep running). Without it the server tells the
 * person the computer needs an upgrade.
 */
export const DAEMON_CAPABILITY_INTERRUPT_SUBAGENT = "agent:interrupt-subagent";
/**
 * task #17: the daemon reports runtime auth status and answers
 * `machine:runtime_auth:*` (web login / logout for a Computer's runtimes).
 * Every supported Computer (>= 1.0.53) sends it, so it is no longer checked.
 */
export const DAEMON_CAPABILITY_RUNTIME_AUTH = "machine:runtime-auth";
/**
 * The daemon also signs in and out every runtime in `RUNTIME_AUTH_RUNTIMES`
 * (Kimi, Qoder). A daemon with DAEMON_CAPABILITY_RUNTIME_AUTH alone knows
 * `RUNTIME_AUTH_V1_RUNTIMES` only and drops a login or logout for any other.
 */
export const DAEMON_CAPABILITY_RUNTIME_AUTH_V2 = "machine:runtime-auth:v2";
/**
 * The daemon also lists Qwen Code's model providers and saves a provider's
 * API key in Qwen's settings (`machine:runtime_auth:providers`,
 * `machine:runtime_auth:connect_provider`). A daemon without it drops both,
 * and does not report Qwen's status.
 */
export const DAEMON_CAPABILITY_RUNTIME_AUTH_QWEN_PROVIDER = "machine:runtime-auth:qwen-provider";
/**
 * The daemon also reports Antigravity's sign-in status and runs its login
 * (OAR 0.97 `agy acp --login`, the pasted code relayed). A daemon without it
 * drops a login for Antigravity and never reports it.
 */
export const DAEMON_CAPABILITY_RUNTIME_AUTH_ANTIGRAVITY = "machine:runtime-auth:antigravity";
/**
 * The daemon also signs the Pi runtime in and out per model provider, in the
 * Computer's own Pi sign-ins (`~/.pi/agent/auth.json`, OAR's
 * `createPiProviderAuth`): a login, a logout and a provider connect for `pi`
 * carry `providerId`, and the provider list (`machine:runtime_auth:providers`)
 * is pi's own `/login` list. A daemon without it drops all of them and never
 * reports Pi's status.
 */
export const DAEMON_CAPABILITY_RUNTIME_AUTH_PI = "machine:runtime-auth:pi";
/**
 * The daemon also reports Grok Build's sign-in status and runs its login and
 * logout (OAR 0.99: `grok login --device-auth`, its device code relayed;
 * `grok logout`, confirmed with `grok models`). A daemon without it (OAR 0.98
 * or older has no Grok sign-in) drops both and never reports Grok's status,
 * so it is never sent either: the web offers an upgrade instead.
 */
export const DAEMON_CAPABILITY_RUNTIME_AUTH_GROK = "machine:runtime-auth:grok";
/**
 * The daemon also signs OpenCode 2 in and out per provider, and saves a
 * provider's API key, through OpenCode's own server (OAR 0.100
 * `createOpencodeProviderAuth`, one long-lived facade per Computer): a login,
 * a logout and a provider connect for `opencode` carry `providerId`, a login
 * may name the OAuth method chosen (`oauthMethod`), and the provider list is
 * OpenCode's own integration registry. A daemon without it (OAR 0.99 or
 * older) drops all of them and never reports OpenCode's status: the web
 * offers an upgrade instead.
 */
export const DAEMON_CAPABILITY_RUNTIME_AUTH_OPENCODE = "machine:runtime-auth:opencode";
/**
 * The daemon signs Meta Muse Code (`muse`) in and out from the web through
 * OAR 0.147+ (`muse login` OAuth device code, `muse logout`, status via
 * `$XDG_CONFIG_HOME/muse/auth.json` + `muse usage --json`).
 */
export const DAEMON_CAPABILITY_RUNTIME_AUTH_MUSE = "machine:runtime-auth:muse";
/**
 * The daemon signs MiniMax Code (`minimax-code`) in from the web through OAR
 * 0.150+ (`mcode login --no-browser [--region global|cn]`, device code). No
 * sign-out and no status query: OAR has neither for it, so its card reads
 * `unknown` once installed.
 */
export const DAEMON_CAPABILITY_RUNTIME_AUTH_MINIMAX_CODE = "machine:runtime-auth:minimax-code";

/**
 * The daemon also logs Antigravity out (OAR 0.98 agy ACP `logout`, confirmed
 * with `agy models`). A daemon with DAEMON_CAPABILITY_RUNTIME_AUTH_ANTIGRAVITY
 * but without this one runs on OAR 0.97, which has no Antigravity logout: it
 * would answer one unsupported, so it is never sent one.
 */
export const DAEMON_CAPABILITY_RUNTIME_AUTH_ANTIGRAVITY_LOGOUT = "machine:runtime-auth:antigravity-logout";

/**
 * The daemon upgrades a runtime's command-line tool when a person asks
 * (`machine:runtime:upgrade`, OAR's `Runtime.upgrade`), answers
 * `machine:runtime:upgrade:result`, and re-detects its runtimes after an
 * updater ran. A daemon without it drops the request: the server answers 409
 * `computer_upgrade_required` instead of waiting.
 */
export const DAEMON_CAPABILITY_RUNTIME_UPGRADE = "machine:runtime-upgrade";

/**
 * The daemon re-probes `runtime.installation()` after a failed, timed-out, or
 * throwing upgrade and answers `kind: "broken"` (and rescans) when the runtime
 * binary can no longer run (#18017). The server requires this alongside
 * `DAEMON_CAPABILITY_RUNTIME_UPGRADE` before offering Upgrade so older
 * Computers (which cannot detect a silently broken CLI) are refused with
 * `computer_upgrade_required` instead.
 */
export const DAEMON_CAPABILITY_RUNTIME_UPGRADE_BROKEN_CHECK = "machine:runtime-upgrade-broken-check";

/**
 * The daemon installs a runtime that is not on it when a person asks: it
 * answers `machine:runtime:install_plan` with what OAR's `Runtime.installPlan`
 * would run (display strings), runs the runtime's own installer on
 * `machine:runtime:install` (OAR's `Runtime.install`), answers
 * `machine:runtime:install:result`, and re-detects its runtimes after one was
 * installed. A daemon without it drops both requests: the server answers 409
 * `computer_upgrade_required` instead of waiting.
 */
export const DAEMON_CAPABILITY_RUNTIME_INSTALL = "machine:runtime-install";

/**
 * Runtimes whose logout came after their login: a Computer signs them out from
 * the web only when its daemon advertises the capability named here.
 */
const RUNTIME_AUTH_LOGOUT_CAPABILITY: Readonly<Partial<Record<RuntimeAuthRuntime, string>>> = {
  antigravity: DAEMON_CAPABILITY_RUNTIME_AUTH_ANTIGRAVITY_LOGOUT,
};

/** Whether signing this runtime out needs a daemon capability beyond its sign-in (Antigravity's). */
export function runtimeAuthLogoutNeedsCapability(runtime: RuntimeAuthRuntime): boolean {
  return RUNTIME_AUTH_LOGOUT_CAPABILITY[runtime] !== undefined;
}

/** The runtimes a Computer signs out from the web, from its `ready` capabilities: those it signs in that have a logout it runs. */
export function runtimeAuthLogoutRuntimesOfComputer(capabilities: readonly string[]): readonly RuntimeAuthRuntime[] {
  return runtimeAuthRuntimesOfComputer(capabilities).filter((runtime) => {
    if (!runtimeAuthSupports(runtime, "logout")) return false;
    const capability = RUNTIME_AUTH_LOGOUT_CAPABILITY[runtime];
    return capability === undefined || capabilities.includes(capability);
  });
}

/**
 * The runtime each optional capability adds (on top of a V2 daemon's), in
 * `RUNTIME_AUTH_RUNTIMES` order. Lists are kept per combination, so the same
 * capabilities always give the same array.
 */
const RUNTIME_AUTH_OPTIONAL_CAPABILITIES: ReadonlyArray<readonly [RuntimeAuthRuntime, string]> = [
  ["qwen", DAEMON_CAPABILITY_RUNTIME_AUTH_QWEN_PROVIDER],
  ["antigravity", DAEMON_CAPABILITY_RUNTIME_AUTH_ANTIGRAVITY],
  ["pi", DAEMON_CAPABILITY_RUNTIME_AUTH_PI],
  ["grok", DAEMON_CAPABILITY_RUNTIME_AUTH_GROK],
  ["opencode", DAEMON_CAPABILITY_RUNTIME_AUTH_OPENCODE],
  ["muse", DAEMON_CAPABILITY_RUNTIME_AUTH_MUSE],
  ["minimax-code", DAEMON_CAPABILITY_RUNTIME_AUTH_MINIMAX_CODE],
];
const runtimeAuthRuntimeLists = new Map<string, readonly RuntimeAuthRuntime[]>();

/** The runtimes a Computer signs in and out (or connects a provider for) from the web, from its `ready` capabilities. */
export function runtimeAuthRuntimesOfComputer(capabilities: readonly string[]): readonly RuntimeAuthRuntime[] {
  // Every supported Computer (>= 1.0.53) has DAEMON_CAPABILITY_RUNTIME_AUTH.
  if (!capabilities.includes(DAEMON_CAPABILITY_RUNTIME_AUTH_V2)) return RUNTIME_AUTH_V1_RUNTIMES;
  const added = new Set(RUNTIME_AUTH_OPTIONAL_CAPABILITIES.filter(([, capability]) => capabilities.includes(capability)).map(([runtime]) => runtime));
  const key = [...added].join(",");
  let list = runtimeAuthRuntimeLists.get(key);
  if (!list) {
    const v2: readonly RuntimeAuthRuntime[] = RUNTIME_AUTH_V2_RUNTIMES;
    list = RUNTIME_AUTH_RUNTIMES.filter((runtime) => v2.includes(runtime) || added.has(runtime));
    runtimeAuthRuntimeLists.set(key, list);
  }
  return list;
}

/**
 * task #17 (server capability, on `machine:context.capabilities`): the server
 * reads `machine:runtime_auth:status`. Only then does the daemon run the
 * runtimes' status queries and send the report.
 */
export const SERVER_CAPABILITY_RUNTIME_AUTH_V1 = "machine:runtime-auth-v1";
/**
 * Server capability: the server reads the runtimes beyond
 * `RUNTIME_AUTH_V1_RUNTIMES` (Kimi, Qoder) in `machine:runtime_auth:status`
 * and ignores a runtime it does not know, so a runtime added later (Qwen
 * Code) needs no new capability: a server from before it drops that key and
 * keeps the rest. Without it the daemon reports `RUNTIME_AUTH_V1_RUNTIMES`
 * only: an older server refuses a whole report that names any other runtime.
 */
export const SERVER_CAPABILITY_RUNTIME_AUTH_V2 = "machine:runtime-auth-v2";
/**
 * Reconciler step 15 (server capability, on `machine:context.capabilities`):
 * the server reads `machine:runtime_credentials:changed` and lifts the sign-in
 * pauses of that runtime's agents on this Computer's shared sign-in. Only
 * then does the daemon watch the shared credential homes and send the frame.
 */
export const SERVER_CAPABILITY_RUNTIME_CREDENTIALS_CHANGED_V1 = "machine:runtime-credentials-changed-v1";
/**
 * Upgrade on the web (server capability, on `machine:context.capabilities`):
 * the server's status report schema reads `upgradable` (the runtimes whose
 * own updater this Computer can run). A Computer includes that field only
 * when the server advertises this; an older server's strict schema would
 * refuse the whole report.
 */
export const SERVER_CAPABILITY_RUNTIME_UPGRADE_V1 = "machine:runtime-upgrade-v1";
/**
 * Upgrade on the web (server capability, on `machine:context.capabilities`):
 * the server's `runtimeUpgradeResultSchema` reads `kind: "broken"` (a failed
 * or timed-out updater left the runtime binary unable to run, so the web
 * tells the person to reinstall it). Without this capability, the Computer
 * downgrades `broken` to `failed` so an older server's strict schema does not
 * reject it as an internal error.
 */
export const SERVER_CAPABILITY_RUNTIME_UPGRADE_BROKEN_V1 = "machine:runtime-upgrade-broken-v1";
/**
 * Upgrade on the web (server capability, on `machine:context.capabilities`):
 * the server's `runtimeUpgradeResultSchema` reads `reason` on `kind:
 * "failed"` (OAR 0.149: `timed_out`, `permission_denied`, `unknown`; a word
 * it does not know reads as `unknown`). Without this capability, the Computer
 * leaves `reason` out so an older server's strict schema does not reject the
 * answer as an internal error.
 */
export const SERVER_CAPABILITY_RUNTIME_UPGRADE_FAILED_REASON_V1 = "machine:runtime-upgrade-failed-reason-v1";
/**
 * Install on the web (server capability, on `machine:context.capabilities`):
 * the server's status report schema reads `installable` (the runtimes not on
 * this Computer whose own installer it can run). A Computer includes that
 * field only when the server advertises this; an older server's strict
 * schema would refuse the whole report.
 */
export const SERVER_CAPABILITY_RUNTIME_INSTALL_V1 = "machine:runtime-install-v1";
/**
 * Upgrade on the web (server capability, on `machine:context.capabilities`):
 * the server's status report schema reads `updates` (OAR's read-only update
 * check for each runtime in `upgradable`), so the web offers Upgrade only
 * where a newer version exists. A Computer includes that field, and runs the
 * checks at all, only when the server advertises this; an older server's
 * strict schema would refuse the whole report.
 */
export const SERVER_CAPABILITY_RUNTIME_UPDATE_CHECK_V1 = "machine:runtime-update-check-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server's status
 * report schema reads `lastAccount` on a `logged_out` runtime (OAR's
 * remembered identity after an expired sign-in, e.g. Claude Code / Grok /
 * Antigravity). A Computer includes `lastAccount` only when the server
 * advertises this; an older server's strict `logged_out` schema would refuse
 * the whole report.
 */
export const SERVER_CAPABILITY_RUNTIME_AUTH_LAST_ACCOUNT_V1 = "machine:runtime-auth-last-account-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server's
 * runtime-usage snapshot schema reads `accounts[].limitResetsAvailable`. A
 * Computer includes that field only when the server advertises this; an older
 * server's strict schema would refuse the whole snapshot.
 */
export const SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_LIMIT_RESETS_V1 = "machine:runtime-account-usage:limit-resets-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server's
 * runtime-usage snapshot schema reads `accounts[].credits` (OAR's Codex
 * credits). A Computer includes that field only when the server advertises
 * this (`withoutCredits` otherwise); an older server's strict schema would
 * refuse the whole snapshot.
 */
export const SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_CREDITS_V1 = "machine:runtime-account-usage:credits-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server's
 * runtime-usage snapshot schema reads `accounts[].unsupportedReason` (why an
 * `unsupported` account has no reading, from OAR). A Computer includes that
 * field only when the server advertises this (`withoutUnsupportedReasons`
 * otherwise); an older server's strict schema would refuse the whole snapshot.
 */
export const SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_UNSUPPORTED_REASON_V1 = "machine:runtime-account-usage:unsupported-reason-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server's
 * runtime-usage snapshot schema reads `accounts[].windows[].scope` (OAR's
 * `AccountUsageWindow.scope`). A Computer includes that field only when the
 * server advertises this (`withoutWindowScopes` otherwise); an older server's
 * strict schema would refuse the whole snapshot.
 */
export const SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_WINDOW_SCOPE_V1 = "machine:runtime-account-usage:window-scope-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server's
 * snapshot schema also reads a window scope of kind `models` (a group of
 * models sharing one quota, OAR 0.103's Antigravity "Gemini Models"). A
 * Computer talking to a server with only
 * SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_WINDOW_SCOPE_V1 sends such a window
 * without a scope (`withoutModelsScopes`): that server's strict schema would
 * refuse the whole snapshot.
 */
export const SERVER_CAPABILITY_RUNTIME_ACCOUNT_USAGE_WINDOW_SCOPE_V2 = "machine:runtime-account-usage:window-scope-v2";
/**
 * The daemon answers `machine:runtime_account_usage:limit_reset:redeem`
 * (spending one of an account's limit resets through OAR, Codex today) with
 * one `:result`. The server sends a redeem only to a Computer advertising it.
 */
export const DAEMON_CAPABILITY_RUNTIME_LIMIT_RESET = "machine:runtime-account-usage:limit-reset";
/**
 * The daemon answers Claude limit resets by kind: a redeem that names a
 * `kind` for provider `claude`, and
 * `machine:runtime_account_usage:limit_resets:read` (OAR 0.102
 * `redeemLimitReset` / `inspectLimitResets`). Advertised only on Linux, where
 * OAR drives Claude Code (a daemon before OAR 0.102 also required a tested
 * Claude Code version); elsewhere (macOS) the card offers nothing.
 */
export const DAEMON_CAPABILITY_RUNTIME_LIMIT_RESET_CLAUDE_KINDS = "runtime-limit-reset:claude-kinds";

/**
 * task #25 step 2: how a stop-this-turn request ended. `interrupted`: the
 * runtime's own interrupt ended the turn and the process kept running.
 * `restarted`: the runtime was restarted and resumes its session; only the
 * processes the turn started were killed. `not_running`: no turn was running.
 */
export const AGENT_TURN_INTERRUPT_OUTCOMES = ["interrupted", "restarted", "not_running"] as const;
export type AgentTurnInterruptOutcome = (typeof AGENT_TURN_INTERRUPT_OUTCOMES)[number];
export const isAgentTurnInterruptOutcome = makeIsMember(AGENT_TURN_INTERRUPT_OUTCOMES);

/**
 * #proj-runtime:#41: how a stop-this-sub-agent request ended. `interrupted`:
 * the runtime was asked to stop that sub-agent's turn. `not_running`: no
 * such sub-agent is running. `unsupported`: the agent's runtime cannot stop
 * one sub-agent (Codex and Claude Code can).
 */
export const AGENT_SUBAGENT_INTERRUPT_OUTCOMES = ["interrupted", "not_running", "unsupported"] as const;
export type AgentSubagentInterruptOutcome = (typeof AGENT_SUBAGENT_INTERRUPT_OUTCOMES)[number];
export const isAgentSubagentInterruptOutcome = makeIsMember(AGENT_SUBAGENT_INTERRUPT_OUTCOMES);
/** The longest sub-agent id a stop request may carry (`SubagentLineage.taskId`, a Codex thread id). */
export const SUBAGENT_TASK_ID_MAX_LENGTH = 160;

/**
 * RFC 071 §7: the daemon reports launch-bound runtime outcomes
 * (`agent:runtime:outcome` v1: E1 `terminal_failure`, E2 `turn_completed`)
 * and process identity (`agent:process_spawned`, `agent:process_exited`,
 * `processInstanceId` on a rebind `agent:start:ack`), and echoes
 * `catchupBatchId` from `agent:start`. Without it the terminal-failure
 * breaker never counts for this machine (RFC 7 "Old daemons").
 */
export const DAEMON_CAPABILITY_RUNTIME_OUTCOME_V1 = "agent:runtime-outcome-v1";
/**
 * RFC 060 (daemon capability, on `ready.capabilities`): the daemon can run an
 * agent's session through an OAR `Session` (its OAR host) next to its own
 * runtime drivers, and reads `AgentConfig.runtimeHost`. The server sets
 * `runtimeHost: "oar"` only for a daemon that advertised this; a daemon that
 * never did keeps its drivers. The daemon still decides per launch and runs a
 * launch the OAR host cannot run on its drivers.
 */
export const DAEMON_CAPABILITY_RUNTIME_HOST_OAR = "runtime-host:oar";
/**
 * #wg-ax:#3 (daemon capability, on `ready.capabilities`): this daemon's OAR
 * host is ready to run Codex. Earlier Computers advertise `runtime-host:oar`
 * and already carry an unfinished Codex launch, so the server asks them for
 * the OAR host for Codex only with this as well.
 */
export const DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CODEX = "runtime-host:oar:codex";
/**
 * #oar-raft:#4 (daemon capability, on `ready.capabilities`): this daemon's OAR
 * host is ready to run Grok Build by default. Computers 1.0.56–1.0.67 already
 * advertise `runtime-host:oar` with a Grok launch but lack later fixes (effort
 * without a model, the host's own restart after an exit), so the server asks
 * them for the OAR host for Grok only with this as well.
 */
export const DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK = "runtime-host:oar:grok";
/**
 * #proj-raft-computer:#152 (daemon capability, on `ready.capabilities`): this
 * Windows daemon's OAR host can run Grok Build (`grok agent stdio`). Kept
 * separate from `runtime-host:oar:grok` so Windows Grok rolls out behind
 * `agent_runtime_oar_grok_windows` (default off) without disturbing
 * Linux/macOS `agent_runtime_oar_grok` routing.
 */
export const DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK_WIN32 = "runtime-host:oar:grok:win32";
/**
 * #oar-raft:#10 (daemon capability, on `ready.capabilities`): this daemon's
 * OAR host can run Cursor through the Cursor SDK (`@cursor/sdk`, in a Node
 * child per session). Advertised only on Linux, outside the single-file (SEA)
 * build, on Node 22.13 or newer, and where the SDK resolves. The server asks for the OAR host for
 * Cursor only with this and its `agent_runtime_oar_cursor` flag on.
 */
export const DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR = "runtime-host:oar:cursor";
/**
 * (daemon capability, on `ready.capabilities`): this daemon's OAR host can run
 * OpenCode (`opencode acp`: 1.x from 1.18.30, 2.x from 2.0.27, below 3) by
 * default without a server flag (code-side flag retired on Linux/macOS,
 * #oar-raft:#46). Advertised on Linux and macOS; Windows advertises
 * `runtime-host:oar:opencode:win32` instead so Windows rolls out behind its
 * own server flag first (#oar-raft:#64).
 */
export const DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE = "runtime-host:oar:opencode";
/**
 * #oar-raft:#64 (daemon capability, on `ready.capabilities`): this Windows
 * daemon's OAR host can run OpenCode (`opencode acp`: 1.x from 1.18.30, 2.x
 * from 2.0.27, below 3). Kept separate from `runtime-host:oar:opencode` so
 * Windows OpenCode rolls out behind `agent_runtime_oar_opencode_windows`
 * (default off, 10% canary) without disturbing Linux/macOS default-on routing.
 */
export const DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE_WIN32 = "runtime-host:oar:opencode:win32";
/**
 * #proj-runtime:#124, #oar-raft:#48 (daemon capability, on `ready.capabilities`):
 * this daemon's OAR host runs the external `pi` CLI (`@earendil-works/pi-coding-agent`,
 * `execution: "subprocess"`, `projectTrusted: false`) on Linux, macOS, and Windows
 * including SEA and packaged Electron builds. The server routes `runtime = "pi"`
 * to the OAR host whenever the Computer advertises this capability (while
 * `pi-sdk` and `builtin` continue on their in-process legacy drivers).
 */
export const DAEMON_CAPABILITY_RUNTIME_HOST_OAR_PI = "runtime-host:oar:pi";
/**
 * #oar-raft:#48, #oar-raft:#64 (daemon capability, on `ready.capabilities`):
 * this daemon's OAR host can run Claude Code through OAR's generic launch
 * path. Advertised on Linux, macOS, and Windows (Windows launches with
 * credentialed managed MCP or continuations decline back to legacy
 * ClaudeDriver until OAR verifies regular-file MCP handoff on Windows). The
 * server asks for the OAR host for Claude only with this and its
 * `agent_runtime_oar_claude` flag on (default off), so older Computers keep
 * the legacy driver.
 */
export const DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CLAUDE = "runtime-host:oar:claude";
/**
 * #oar-raft:#66 (daemon capability, on `ready.capabilities`): this daemon's
 * OAR host is on a target with a pinned standalone native Kimi Code binary
 * (`isKimiNativeSupportedTarget`: linux-x64/arm64, darwin-arm64/x64,
 * win32-x64). Advertised on supported targets even before the binary is
 * downloaded so `agent_runtime_oar_kimi` can route the first Kimi start to OAR,
 * which triggers a non-blocking single-flight install while that start runs on
 * in-process `kimi-sdk` (#oar-raft:#65). The server asks for the OAR host for
 * `kimi-sdk` only with this and its `agent_runtime_oar_kimi` flag on (default
 * off).
 */
export const DAEMON_CAPABILITY_RUNTIME_HOST_OAR_KIMI = "runtime-host:oar:kimi";
/**
 * #proj-runtime:#67 (daemon capability, on `ready.capabilities`): this
 * daemon's turn-end compaction (`AgentConfig.turnEndCompaction`) resets its
 * context facts after a compaction boundary and waits for a deferred or held
 * app-inbox drain before it compacts. Computers 1.0.69 onward obey the flag
 * without those fixes, so the server sends `turnEndCompaction` (at
 * `agent:start`, `agent:config` and in `server:features`) only to a
 * connection that advertised this; every other daemon stays off whatever the
 * `turn_end_compaction` flag says.
 */
export const DAEMON_CAPABILITY_TURN_END_COMPACTION_V2 = "turn-end-compaction:v2";
/**
 * #oar-raft:#58 (daemon capability, on `ready.capabilities`): this daemon's
 * warm wake recycle (`AgentConfig.wakeRecycleWarm`) includes the
 * `#proj-runtime:#87` outside-turn / background-task guards (#16004) and
 * excludes `antigravity` until OAR/daemon track `invoke_subagent` background
 * sub-agents (#proj-runtime:#92). Older Computers obey `wakeRecycleWarm`
 * without those guards, so the server sends `wakeRecycleWarm` (at
 * `agent:start`, `agent:config` and in `server:features`) only to a
 * connection that advertised this; every other daemon stays off (the server
 * otherwise always sends it true; the `wake_recycle_warm` flag is retired).
 */
export const DAEMON_CAPABILITY_WAKE_RECYCLE_WARM_V2 = "wake-recycle-warm:v2";
/**
 * #proj-runtime:#80 (daemon capability, on `ready.capabilities`): the daemon
 * builds unified constructed initial context (warm panel from prior OAR session
 * summary or readable transcript + `<memory-index>`) on every non-resume fresh
 * start. The server clears `sessionId` and upgrades to `mode: "session"` on
 * non-Codex model switches only when the agent's Computer advertises this
 * capability; older Computers keep resuming their session so switching models
 * does not drop working context.
 */
export const DAEMON_CAPABILITY_CONSTRUCTED_INIT_V1 = "constructed-init:v1";
/**
 * #wg-rbac:#27 (daemon capability, on `ready.capabilities`): every `ready`
 * carries `runnerCredentialIds`, the runner credentials
 * (`AgentConfig.agentCredentialId`) the daemon holds when it builds the frame:
 * its live agent processes and sessions, and the starts it is running that
 * already carry one. An empty list means it holds none (a restarted daemon).
 * A credential minted after the frame was built is not in it. Without this
 * capability the field means nothing (`readyRunnerCredentialIds`).
 */
export const DAEMON_CAPABILITY_RUNNER_CREDENTIAL_RECONCILE_V1 = "runner-credential-reconcile:v1";

/**
 * #wg-rbac:#27 runner credential expiry: a daemon declaring this in `ready`
 * renews its runner credentials. Runner credentials its Computer mints then
 * expire (`expiresAt` in the mint response, 7 days out); the daemon renews
 * them through `POST /internal/computer/runners/:agentId/credentials/renew`
 * and treats a 401 `agent_credential_expired` as "renew, then retry once".
 * Without it, runner credentials never expire (as before).
 */
export const DAEMON_CAPABILITY_RUNNER_CREDENTIAL_RENEW_V1 = "runner-credential-renew:v1";

/**
 * Reconciler step 11 (daemon capability, on `ready.capabilities`): the daemon
 * takes `agent:config`, a new config for an agent it runs, without a restart
 * now. It keeps the config's last applied `revision` per agent (an
 * `agent:start` `configRevision` counts too) and drops a push at or below it;
 * a running session whose runtime spec drifted is stopped once idle, and the
 * next start runs on the new config. Its `ready` reports the applied revision
 * of each running agent (`runningAgentConfigRevisions`), so a push lost on the
 * way is sent again. Without it the server keeps restarting the agent for a
 * config change.
 */
export const DAEMON_CAPABILITY_AGENT_CONFIG_PUSH = "agent:config-push-v1";
/**
 * #proj-runtime:#80 (daemon capability, on `ready.capabilities`): the daemon
 * honours `agent:config` `{ interrupt: true }` by persisting a one-shot
 * interrupted-turn handoff note outside the workspace and injecting
 * `<interrupted-turn>` on the immediate replacement launch so interrupted work
 * continues without waiting for a human poke. The server interrupts busy turns
 * immediately only on Computers advertising this capability; older Computers
 * keep waiting for idle.
 */
export const DAEMON_CAPABILITY_AGENT_CONFIG_INTERRUPT = "agent:config-interrupt-v1";
/**
 * #wg-runtime-form:#27 (daemon capability, on `ready.capabilities`): the
 * daemon reads `runtimeConfig.mode.serviceTier` (a Codex speed tier such as
 * `ultrafast`) and launches it. The server sends that field only to a daemon
 * that advertises this (`runtimeConfigWithoutServiceTier` otherwise): an older
 * daemon's strict `parseRuntimeConfig` refuses an unknown mode field, which
 * marks the spec unreadable and turns its drift detection off.
 */
export const DAEMON_CAPABILITY_CODEX_SERVICE_TIER_V1 = "agent:runtime-config-service-tier-v1";

/**
 * Task #113 (daemon capability, on `ready.capabilities`): the daemon reads
 * `runtimeConfig.codexAccess` and launches Codex in that mode (Auto: Codex's
 * workspace-write sandbox; inherit: the agent's own Codex config), or refuses
 * the start; it never falls back to full access. The Server stores a
 * codexAccess value for an agent, and starts or moves such an agent, only on a
 * Computer that advertises this: an older daemon would drop the field and run
 * with full access.
 */
export const DAEMON_CAPABILITY_CODEX_ACCESS_V1 = "codex-access:v1";

/**
 * #oar-raft:#82 (daemon capability, on `ready.capabilities`): the daemon reads
 * `runtimeConfig.context` and writes it as the Bottega agent's
 * `defaults.context`. An older daemon drops the field when it reads the
 * config, and the agent runs at bottega's default size without saying so; the
 * Server refuses saving a new or changed size for an agent on a Computer that
 * does not advertise this (bottegaContextGate.ts).
 */
export const DAEMON_CAPABILITY_BOTTEGA_CONTEXT_V1 = "bottega-context:v1";

/**
 * #proj-runtime:#124 (daemon capability, on `ready.capabilities`): the daemon
 * registers the deprecated in-process `pi-sdk` driver alongside `pi` and
 * `builtin`. When a migrated `runtime = "pi-sdk"` agent targets an older
 * Computer that does not advertise this capability, the Server transparently
 * dispatches `"pi"` on the wire (`agent:start`, `agent:config`, and
 * `machine:runtime_models:detect`, never on OAR) because older daemons run
 * `"pi"` on the same in-process Pi SDK driver.
 */
export const DAEMON_CAPABILITY_RUNTIME_PI_SDK = "runtime:pi-sdk";

/**
 * Focus (daemon capability, on `ready.capabilities`): the daemon reads
 * `AgentConfig.agentFocus` and `AgentMessage.focused`. The server sends
 * either only to a Computer that advertised this, so the `agent_focus_v0`
 * flag changes nothing on any other daemon.
 */
export const DAEMON_CAPABILITY_AGENT_FOCUS_V1 = "agent:focus-v1";

/**
 * RFC 071 F9: an `agent:start` that carries both `config.runtimeProfileControl`
 * and `resumeMessages` (no wake message, no resume prompt) renders the resume
 * catch-up in that launch's first input, with the release notice. An older
 * daemon renders only the notice and drops the catch-up, so without this the
 * server does not count such a start as the one that carried the owed
 * catch-up (#1221): it stays owed for the next start.
 */
export const DAEMON_CAPABILITY_CONTROL_START_CATCHUP_V1 = "agent:control-start-catchup-v1";

/**
 * #wg-ax:#60: the daemon renders `AgentMessage.catchup_skipped_earlier` directly
 * above the first delivered message of a conversation in cold-start catch-up.
 * The server uses newest-first catch-up selection only for a Computer that
 * advertises this; older daemons keep oldest-first so earlier unread rows are
 * never silently marked read without telling the agent.
 */
export const DAEMON_CAPABILITY_CATCHUP_NEWEST_FIRST_V1 = "agent:catchup-newest-first-v1";

/**
 * The runner credential ids a `ready` frame says the daemon holds, or null
 * when it makes no such claim: the capability is missing, or the field is
 * absent or not a list of non-empty strings. Null never means "holds none".
 * The frame is untrusted wire data (the server JSON-parses it), so this is
 * checked here, not trusted from the type. Ids are returned deduplicated.
 */
export function readyRunnerCredentialIds(
  ready: Pick<Extract<MachineToServerMessage, { type: "ready" }>, "capabilities" | "runnerCredentialIds">,
): string[] | null {
  if (!Array.isArray(ready.capabilities) || !ready.capabilities.includes(DAEMON_CAPABILITY_RUNNER_CREDENTIAL_RECONCILE_V1)) return null;
  const ids: unknown = ready.runnerCredentialIds;
  if (!Array.isArray(ids)) return null;
  const distinct = new Set<string>();
  for (const id of ids) {
    if (typeof id !== "string" || id.length === 0) return null;
    distinct.add(id);
  }
  return [...distinct];
}
/**
 * RFC 071 outbox (server capability, on `machine:context.capabilities`): the
 * server acknowledges every outbox frame with `agent:outcome:ack`. A daemon
 * sends outbox frames only to a server that advertises this; otherwise it
 * pauses and keeps its queue.
 */
export const SERVER_CAPABILITY_RUNTIME_OUTCOME_ACK_V1 = "agent:runtime-outcome-ack-v1";
/**
 * task #365 (server capability, on `machine:context.capabilities`): the server
 * counts a start the daemon proved never created a process (`not_spawned`
 * reason `spawn_error`) in its own bounded backoff, and stamps automatic
 * `agent:start` frames with the claim-time `connectionEpochId`. Without it the
 * daemon keeps today's behaviour (the failed spawn is reported as a crash, so
 * the #1119 crash-loop breaker still protects an older server).
 */
export const SERVER_CAPABILITY_START_SPAWN_ERROR_V1 = "agent:start-spawn-error-v1";
/**
 * task #1268 (server capability, on `machine:context.capabilities` AND on the
 * daemon WebSocket 101 response header `RAFT_SERVER_CAPABILITIES_HEADER`): the
 * server understands `ready.runtimeDetection`. Only then may a daemon send a
 * `pending` ready (no inventory fields) and finish detection afterwards; without
 * it the daemon keeps today's synchronous detection before `ready`.
 */
export const SERVER_CAPABILITY_RUNTIME_DETECTION_ASYNC_V1 = "machine:runtime-detection-async-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server answers
 * `server:features:request` with `server:features`, the flag-derived
 * `AgentConfig` fields of the connection's Server (`./featuresChanged`).
 * Without it the daemon never sends a request and keeps what each agent's
 * `agent:start` carried.
 */
export const SERVER_CAPABILITY_SERVER_FEATURES_V1 = "server:features-v1";
/**
 * Reconciler step 12 (server capability, on `machine:context.capabilities`):
 * the server counts the start-failure reasons `model_unsupported` and
 * `runtime_repeated_failure`, which a runtime reports only after it started
 * (so the start's readiness already reset the server's failed-start count):
 * each pauses automatic wakes at its first report. An older server drops a
 * reason it does not know, so the daemon reports `runtime_spawn_failed`
 * instead without it.
 */
export const SERVER_CAPABILITY_STICKY_FAILURE_REASONS_V1 = "agent:sticky-failure-reasons-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server accepts
 * `transferSummary.excludedIgnoredBySource` (shared agentMigration.ts) in a
 * migration control manifest. A Computer includes that field only when the
 * Server advertises this; an older Server's strict summary schema would reject
 * the manifest.
 */
export const SERVER_CAPABILITY_MIGRATION_BACKUP_IGNORE_SOURCES_V1 = "migration:backup-ignore-sources-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server accepts
 * `transferSummary.excludedIgnoredPartial` (shared agentMigration.ts) in a
 * migration control manifest and reads the ignored totals as "at least" then.
 * A Computer includes that field only when the Server advertises this; an
 * older Server's strict summary schema would reject the manifest.
 */
export const SERVER_CAPABILITY_MIGRATION_IGNORED_PARTIAL_V1 = "migration:ignored-partial-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server accepts
 * `transferSummary.skippedUnreadable` (shared agentMigration.ts) in a
 * migration control manifest and names those paths in the receipt. A Computer
 * includes that field only when the Server advertises this; it skips
 * unreadable files either way.
 */
export const SERVER_CAPABILITY_MIGRATION_SKIPPED_UNREADABLE_V1 = "migration:skipped-unreadable-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server reads
 * `skippedLinks` (shared agentMigrationSkippedLinksSchema) on a target's
 * `/arrived`, the symlinks a Windows target could not create (EPERM), stores
 * it as `transferSummary.skippedLinks` and names those paths in the receipt.
 * A target Computer sends it only when the Server advertises this; it leaves
 * those links out either way.
 */
export const SERVER_CAPABILITY_MIGRATION_SKIPPED_LINKS_V1 = "migration:skipped-links-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server accepts
 * `transferSummary.ignoreLinesNotApplied` (shared agentMigration.ts) in a
 * migration control manifest and names those lines in the receipt. A Computer
 * includes that field only when the Server advertises this; the lines are not
 * applied either way.
 */
export const SERVER_CAPABILITY_MIGRATION_IGNORE_LINES_NOT_APPLIED_V1 = "migration:ignore-lines-not-applied-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server accepts
 * `transferSummary.includedLargest` (shared agentMigration.ts) in a migration
 * control manifest and names those paths in the completed receipt. A Computer
 * includes that field only when the Server advertises this; an older
 * Server's strict summary schema would reject the manifest.
 */
export const SERVER_CAPABILITY_MIGRATION_INCLUDED_LARGEST_V1 = "migration:included-largest-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server accepts
 * the Phase 0 measures `transferSummary.changeMeasure`, `classBytes` and
 * `hashMeasure` (shared agentMigration.ts, #wg-agent-migration:#32) in a
 * migration control manifest. A Computer measures and includes them only
 * when the Server advertises this (and the target accepts them); an older
 * Server's strict summary schema would reject the manifest.
 */
export const SERVER_CAPABILITY_MIGRATION_PHASE0_MEASURE_V1 = "migration:phase0-measure-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server accepts
 * `userIgnoreAdditions` (the receipt, ./agentMigrationUserIgnore) in a migration
 * source-progress report. A Computer includes it only when the Server
 * advertises this; an older Server's strict report schema would reject it.
 */
export const SERVER_CAPABILITY_MIGRATION_USER_IGNORE_RECEIPT_V1 = "migration:user-ignore-receipt-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server accepts a
 * `{ phase: "draining", drainUntil, waitingFor? }` source-progress report
 * (agentMigrationSourceDrainProgressReportSchema) while the migration source
 * waits for its agent before quiesce, and shows it to the owner. A Computer
 * sends it only when the Server advertises this; an older Server's strict
 * build-progress schema would reject it.
 */
export const SERVER_CAPABILITY_MIGRATION_SOURCE_DRAIN_PROGRESS_V1 = "migration:source-drain-progress-v1";
/**
 * Server capability (on `machine:context.capabilities`): the server has the
 * two-pass move's routes (#wg-agent-migration:#32 §C): /resumable/precopy/begin
 * and /end, pass 1's own chunk set (/resumable/precopy/stream-chunks/:i,
 * /precopy/chunks/:i/receipt, /precopy/control, /precopy/upload-complete,
 * target /precopy/chunks and /precopy/target-staged), and a pass-2 control
 * manifest's `precopy.controlSha256`. Always advertised, like every server
 * capability (the context is sent before any per-server read): whether a move
 * is two pass is decided at its start by agent_migration_precopy_v0 and both
 * Computers' capabilities, and said in the lease's `precopy`.
 */
export const SERVER_CAPABILITY_MIGRATION_PRECOPY_V1 = "migration:precopy-v1";
/**
 * task #1268: HTTP response header on the daemon WebSocket upgrade (101) carrying
 * the server's machine-context capabilities, space-separated. The daemon reads it
 * before its first `ready` (the `machine:context` frame arrives after `open`);
 * `machine:context.capabilities` stays authoritative and corrects a mismatch.
 */
export const RAFT_SERVER_CAPABILITIES_HEADER = "raft-server-capabilities";
/**
 * task #432: HTTP request header on the daemon WebSocket upgrade
 * (`/daemon/connect`) carrying the Computer's version, sent by Computer
 * >= 1.54.0 when the daemon runs under a Computer (absent for a standalone
 * daemon). The `ready` frame stays authoritative; the header only lets the
 * Server judge the version before the connection is accepted. Older Servers
 * ignore it.
 */
export const RAFT_COMPUTER_VERSION_HANDSHAKE_HEADER = "Raft-Computer-Version";
/**
 * task #1268: runtime detection state carried on `ready`. `pending` = detection
 * runs after this ready and the message carries NO inventory fields; `complete`
 * = `runtimes`/`runtimeVersions` are this round's full result; `incomplete` =
 * the round ended early (deadline, child failure, cancel) and
 * `unfinishedRuntimes` were not probed — their previous state is unconfirmed,
 * not unavailable. Absent on older daemons = `complete` (synchronous detection).
 */
export type RuntimeDetectionReport =
  | { status: "pending" }
  | { status: "complete"; durationMs: number }
  | { status: "incomplete"; reason: "deadline" | "child_failed" | "cancelled"; unfinishedRuntimes: string[]; durationMs: number };
export const COMPUTER_CAPABILITY_SUPERVISOR_MUTATIONS = "computer:supervisor-mutations-v1";
/**
 * A negative fact, sent only when this runner could not reach its Computer
 * service over the local IPC seam at start (a runner the service did not
 * launch, a service from another install root). Web upgrades go through that
 * seam, so the server offers this Computer the manual commands instead of the
 * Upgrade button (policy reason `service_unreachable`). Older Computers never
 * send it: absent means reachable or unknown, as before.
 */
export const COMPUTER_CAPABILITY_SERVICE_IPC_UNREACHABLE = "computer:service-ipc-unreachable-v1";

/**
 * Summary of the most recent external-installer upgrade receipt on a machine,
 * read once by the successor process and carried on `ready`. Only the
 * failure reason is consumed (one human-readable line); the outcome is the
 * version comparison the Server performs itself.
 * `code` / `diagnosticCode`: the receipt's fixed failure codes
 * (ComputerUpgradeInstallerReport); absent on older Computers and when the
 * receipt has none. The Server reads them through
 * parseComputerUpgradeInstallerReport, never as given.
 */
export interface ComputerLastUpgradeReceipt {
  targetVersion: string;
  outcome: "promoted" | "rolled_back" | "failed" | "held" | "unresolved";
  reason?: string;
  code?: string;
  diagnosticCode?: string;
}

/**
 * The installer receipt of a web upgrade the installer did not promote, as
 * fixed fields next to the text of `computer:upgrade:done`
 * (`installerOutcome`, `installerCode`, `installerDiagnosticCode`); the text
 * stays as before for older Servers. Absent on older Computers.
 *   installerOutcome — the receipt's outcome, reduced as on `ready`
 *     (ComputerLastUpgradeReceipt["outcome"] without `promoted`).
 *   installerCode — the receipt's own `code` (raft-computer-installer
 *     rust/report.rs FailureCode, snake_case: `release_resolution_failed`,
 *     `install_failed`, ...).
 *   installerDiagnosticCode — the error class leading the receipt's
 *     `detail.diagnostic`, the update engine's own error
 *     (`DOWNLOAD_FAILED: idle timeout` → `DOWNLOAD_FAILED`).
 * Codes are bounded tokens, never text; a value outside the closed set or the
 * pattern is dropped (parseComputerUpgradeInstallerReport).
 */
export const COMPUTER_UPGRADE_INSTALLER_OUTCOMES = ["failed", "rolled_back", "held", "unresolved"] as const;
export type ComputerUpgradeInstallerOutcome = (typeof COMPUTER_UPGRADE_INSTALLER_OUTCOMES)[number];
export interface ComputerUpgradeInstallerReport {
  installerOutcome: ComputerUpgradeInstallerOutcome;
  installerCode?: string;
  installerDiagnosticCode?: string;
}
const COMPUTER_UPGRADE_INSTALLER_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/u;
const COMPUTER_UPGRADE_INSTALLER_DIAGNOSTIC_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/u;

/** An installer receipt `code` (snake_case token), else null. */
export function normalizeComputerUpgradeInstallerCode(value: unknown): string | null {
  return typeof value === "string" && COMPUTER_UPGRADE_INSTALLER_CODE_PATTERN.test(value) ? value : null;
}

/** An engine error class (`DOWNLOAD_FAILED`), else null. */
export function normalizeComputerUpgradeInstallerDiagnosticCode(value: unknown): string | null {
  return typeof value === "string" && COMPUTER_UPGRADE_INSTALLER_DIAGNOSTIC_CODE_PATTERN.test(value) ? value : null;
}

/**
 * The report when `installerOutcome` is one of the closed set, else null
 * (absent: an older Computer). A code that does not match its pattern is
 * left out; nothing else is kept.
 */
export function parseComputerUpgradeInstallerReport(value: {
  installerOutcome?: unknown;
  installerCode?: unknown;
  installerDiagnosticCode?: unknown;
} | null | undefined): ComputerUpgradeInstallerReport | null {
  const outcome = value?.installerOutcome;
  if (typeof outcome !== "string" || !(COMPUTER_UPGRADE_INSTALLER_OUTCOMES as readonly string[]).includes(outcome)) return null;
  const code = normalizeComputerUpgradeInstallerCode(value?.installerCode);
  const diagnosticCode = normalizeComputerUpgradeInstallerDiagnosticCode(value?.installerDiagnosticCode);
  return {
    installerOutcome: outcome as ComputerUpgradeInstallerOutcome,
    ...(code ? { installerCode: code } : {}),
    ...(diagnosticCode ? { installerDiagnosticCode: diagnosticCode } : {}),
  };
}

/**
 * The same report from a non-promoted `ready.lastUpgradeReceipt`, when it
 * carries the receipt's `code` (Computers from this change on), else null.
 */
export function computerUpgradeInstallerReportOfReceipt(receipt: ComputerLastUpgradeReceipt | null | undefined): ComputerUpgradeInstallerReport | null {
  if (!receipt || normalizeComputerUpgradeInstallerCode(receipt.code) === null) return null;
  return parseComputerUpgradeInstallerReport({
    installerOutcome: receipt.outcome,
    installerCode: receipt.code,
    installerDiagnosticCode: receipt.diagnosticCode,
  });
}

/**
 * #140 upgrade dedupe: the Computer service answered a web upgrade with
 * `already-running`, another request's installer is still running on the
 * machine (the service keeps its claim until that installer exits or writes
 * its receipt). The daemon sends `code: upgrade_already_running` with the
 * running request on `computer:upgrade:done`; a Server that knows it marks
 * the later request as joined to the running one, which it then follows.
 * Older Servers settle it failed, as before this existed.
 */
export const COMPUTER_UPGRADE_ALREADY_RUNNING_CODE = "upgrade_already_running";

export interface ComputerUpgradeAlreadyRunning {
  /** The request whose installer is running. */
  runningRequestId: string;
  /** Its exact target, when it asked for one. */
  runningTargetVersion?: string;
}

const COMPUTER_UPGRADE_ALREADY_RUNNING_KEY = "computerUpgradeAlreadyRunning";

/** Bounded, plain: a request id is a UUID; a version is checked by the Server against its own target. */
function boundedToken(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && /^[A-Za-z0-9._+-]+$/u.test(value) ? value : null;
}

/** The running request from a `computer:upgrade:done` (or a thrown error's report), validated, else null. */
export function parseComputerUpgradeAlreadyRunning(value: { runningRequestId?: unknown; runningTargetVersion?: unknown } | null | undefined): ComputerUpgradeAlreadyRunning | null {
  const runningRequestId = boundedToken(value?.runningRequestId);
  if (!runningRequestId) return null;
  const runningTargetVersion = boundedToken(value?.runningTargetVersion);
  return { runningRequestId, ...(runningTargetVersion ? { runningTargetVersion } : {}) };
}

/** As withComputerUpgradeInstallerReport: the relay's `already-running` rides on the error it throws to the daemon. */
export function withComputerUpgradeAlreadyRunning<E extends Error>(error: E, running: ComputerUpgradeAlreadyRunning): E {
  Object.defineProperty(error, COMPUTER_UPGRADE_ALREADY_RUNNING_KEY, { value: running, enumerable: false });
  return error;
}

/** The running request a thrown error carries (withComputerUpgradeAlreadyRunning), validated, else null. */
export function computerUpgradeAlreadyRunningOfError(error: unknown): ComputerUpgradeAlreadyRunning | null {
  if (typeof error !== "object" || error === null) return null;
  const running = (error as Record<string, unknown>)[COMPUTER_UPGRADE_ALREADY_RUNNING_KEY];
  return typeof running === "object" && running !== null ? parseComputerUpgradeAlreadyRunning(running) : null;
}

const COMPUTER_UPGRADE_INSTALLER_REPORT_KEY = "computerUpgradeInstallerReport";

/**
 * The Computer's upgrade relay throws the installer's failure to the daemon
 * in the same process; the report rides on the error so the daemon can put
 * it on `computer:upgrade:done` next to the message.
 */
export function withComputerUpgradeInstallerReport<E extends Error>(error: E, report: ComputerUpgradeInstallerReport): E {
  Object.defineProperty(error, COMPUTER_UPGRADE_INSTALLER_REPORT_KEY, { value: report, enumerable: false });
  return error;
}

/** The report a thrown error carries (withComputerUpgradeInstallerReport), validated, else null. */
export function computerUpgradeInstallerReportOfError(error: unknown): ComputerUpgradeInstallerReport | null {
  if (typeof error !== "object" || error === null) return null;
  const report = (error as Record<string, unknown>)[COMPUTER_UPGRADE_INSTALLER_REPORT_KEY];
  return typeof report === "object" && report !== null ? parseComputerUpgradeInstallerReport(report) : null;
}

/**
 * Advisory on a failed web upgrade request (`upgradeRequest.failureHint` in
 * the machine list and `machine:upgrade-request`): the failure is one only a
 * run of the install command on the machine gets past, recognized by the
 * server from the installer's receipt code where one came, else from the
 * reason text the Computer gave. Never changes whether Upgrade is offered.
 *   unsafe_kill_mode — the service's systemd unit has a KillMode under which
 *     the installer would be killed with the service, so the Computer refused.
 *   installation_held — the installer could not move out of that unit, so it
 *     held the upgrade before stopping anything.
 *   earlier_recovery_pending — the installer refused because an earlier
 *     installation on the machine is unfinished; nothing was changed, and a
 *     repair on the machine (the install command) is what gets past it
 *     (raft-computer-installer receipt code `earlier_recovery_pending`).
 * `unit` / `killMode` / `scope` only when the reason names them.
 * A web bundle older than `earlier_recovery_pending` renders an unknown
 * reason with the generic systemd-unit copy until it reloads, so a new kind
 * of failure that needs other advice gets its own field instead (`disk_full`:
 * `upgradeRequest.diskFull`, ComputerUpgradeDiskFull).
 */
export type ComputerUpgradeFailureHint = ComputerUpgradeUnitFailureHint | { reason: "earlier_recovery_pending" };
/** The failure hints about the systemd unit the Computer runs under. */
export interface ComputerUpgradeUnitFailureHint {
  reason: "unsafe_kill_mode" | "installation_held";
  unit?: string;
  killMode?: string;
  scope?: "user" | "system";
}
export const COMPUTER_LIFECYCLE_ACTIONS = ["start", "stop", "restart", "upgrade"] as const;
export type ComputerLifecycleAction = (typeof COMPUTER_LIFECYCLE_ACTIONS)[number];
export const COMPUTER_LIFECYCLE_TERMINALS = [
  "completed",
  "failed",
  "unconfirmed",
  "superseded",
  "rolled_back",
] as const;
export type ComputerLifecycleTerminal = (typeof COMPUTER_LIFECYCLE_TERMINALS)[number];
export interface ComputerLifecycleExecutionAck {
  /** Canonical identifier. Optional only during the requestId compatibility window. */
  operationId?: string;
  /** Legacy alias; when both are present they must identify the same operation. */
  requestId?: string;
  action: ComputerLifecycleAction;
  phase: "shutdown" | "ready";
  loadedComputerVersion?: string;
  /** Present only on a machine-wide D=Upgrade ready acknowledgement. */
  serviceGeneration?: string;
  managedSetRevision?: string;
  oldProcessIdentitiesDead?: boolean;
  deadProcessIdentities?: string[];
}

export type MentionDeliveryIdentitySnapshot = {
  occurrenceId: string;
  messageId: string;
  machineId: string;
  launchId: string;
  sessionId: string;
};

export type MentionDeliveryTransitionStage =
  | "daemon_received"
  | "daemon_pending"
  | "daemon_drained";

// Single authoritative definition of the terminal error codes on the
// mention-delivery wire (daemon → server `agent:delivery:terminal_error`) and
// in server persistence. task #154: this union previously existed in THREE
// places (here, packages/server/src/services/mentionDeliveryOccurrenceService.ts
// with an extra REDELIVERY_EXHAUSTED, and an inline copy in
// packages/daemon/src/core.ts) and the copies silently diverged — a reader of
// any one copy undercounted the codes. Everything now derives from this array;
// adding a member here propagates to every consumer at compile time.
export const MENTION_DELIVERY_TERMINAL_ERROR_CODES = [
  "IDENTITY_UNKNOWN",
  "IDENTITY_DRIFT",
  "QUOTA_LIMITED",
  "DELIVERY_REJECTED",
  "UNSUPPORTED_DELIVERY_PATH",
  "INSTRUMENT_FAILED",
  "REDELIVERY_EXHAUSTED",
] as const;

export type MentionDeliveryTerminalErrorCode = typeof MENTION_DELIVERY_TERMINAL_ERROR_CODES[number];

/** Bounded provenance of the winning terminal decision; absent on legacy rows.
 * The daemon code is the code actually received, not inferred from the final code.
 * No message bodies, runtime identities, or arbitrary diagnostic attributes.
 */
export type MentionDeliveryTerminalDecision = {
  layer: "daemon" | "server";
  stage: "terminal_receipt" | "stage_receipt" | "ack_receipt" | "recovery"
    | "retry" | "redrive" | "instrumentation_fallback" | "recovery_exhausted";
  originalDaemonCode: MentionDeliveryTerminalErrorCode | null;
};


/** RFC 071 §7: which terminal path ended the launch. */
export const AGENT_RUNTIME_TERMINAL_FAILURE_KINDS = [
  "compaction_failed",
  "compaction_input_too_large",
  "compaction_recovery_exhausted",
  "sticky_runtime_error",
  "fingerprint_fence",
  "billing_rejected",
] as const;
export type AgentRuntimeTerminalFailureKind = (typeof AGENT_RUNTIME_TERMINAL_FAILURE_KINDS)[number];

/** RFC 071 outbox: what a gap / cross-instance marker folded. */
export interface AgentRuntimeOutcomeGapCounts {
  e1: number;
  turnCompleted: number;
  spawned: number;
  exited: number;
  startOutcome: number;
}

/**
 * `agent:inbox:dropped_app_events`: the most app event ids one frame carries.
 * The frame comes from a user-controlled machine: the server acts on the
 * first this many and counts the rest in a trace.
 */
export const AGENT_INBOX_DROPPED_APP_EVENTS_MAX_IDS = 100;

/** RFC 071 §7: the `outcome` of an `agent:runtime:outcome` v1 frame. */
export type AgentRuntimeOutcome =
  | {
      kind: "terminal_failure";
      failureKind: AgentRuntimeTerminalFailureKind;
      /** 16 hex, from the RAW SDK/runtime text (never the display constant). */
      fingerprint: string;
      errorClass: RuntimeErrorClass;
    }
  | {
      kind: "turn_completed";
      textEvents: number;
      toolCalls: number;
      /** Only on the turn whose input rendered that batch, and only once per batch (RFC 071 §6). */
      catchupBatchId?: string;
      /**
       * With `catchupBatchId`: how many batch rows were rendered into that
       * turn's input. Always >= 1: a batch with zero rendered rows is never
       * echoed, so a cursor-only coverage (no rows) is the server's to settle
       * from read cursors, never from an echo.
       */
      catchupRenderedRows?: number;
    };

/**
 * Why no process was created for a launch the daemon accepted (RFC 071
 * `agent:start:outcome`). Sent only when the daemon KNOWS no process exists
 * for the launch; never for timeouts, disconnects or unknown results.
 *  - `start_rejected`: refused before the start reached the process manager
 *    (validation, credential, retired start type);
 *  - `spawn_failed`: the start failed before any runtime process existed;
 *  - `cancelled`: stopped or cancelled before any runtime process existed;
 *  - `deferred`: the runtime defers its spawn until a concrete message; a later
 *    spawn for the same launch reports `agent:process_spawned` with `respawn`;
 *  - `admission_full`: refused before acceptance because the agent already has
 *    the maximum number of launches still waiting for a final result.
 */
export const AGENT_START_NOT_SPAWNED_REASONS = [
  "start_rejected",
  "spawn_failed",
  "cancelled",
  "deferred",
  "admission_full",
  /** The daemon refused an automatic start locally: its outcome evidence has an un-acked gap, or is unreliable. */
  "terminal_failure_needs_manual",
  /** The daemon refused a start (human or automatic): its outcome outbox cannot reserve room for this launch until acks drain. */
  "terminal_failure_outcome_storage_blocked",
  /**
   * task #365: proven never created: the child has no pid and the spawn
   * syscall itself failed (EACCES, ENOENT, ...). Sent only to a server with
   * `SERVER_CAPABILITY_START_SPAWN_ERROR_V1`, which counts it in its own
   * bounded backoff. Says nothing about whether the cause is temporary.
   */
  "spawn_error",
  /** task #365: an automatic start claimed against an earlier connection (`connectionEpochId`); refused, never counted. */
  "stale_dispatch",
] as const;
export type AgentStartNotSpawnedReason = (typeof AGENT_START_NOT_SPAWNED_REASONS)[number];

export type AgentWakeRefusedReason =
  | "manual_stop"
  | "wake_lock_held"
  /** The Computer is below the server's version floor past its deadline; it runs no agents until upgraded. Older daemons log it as an unknown reason. */
  | "computer_version_unsupported"
  /**
   * Reconciler step 15 (B15): the Computer's access was revoked. In practice
   * never sent (a connected Computer is not revoked); listed so the type
   * matches the server's start refusals. Older daemons log it as unknown.
   */
  | "computer_access_revoked"
  /**
   * The agent's runtime is retired (`isRuntimeRetired`): no start, human or
   * automatic, until its owner switches its runtime. The wake's item stays
   * waiting. Older daemons log it as an unknown reason.
   */
  | "runtime_retired"
  /** task #1119: automatic wakes are paused after consecutive early exits; a human start lifts it. */
  | "wake_crash_loop_blocked"
  /**
   * RFC 071: the terminal-failure breaker is open and its backoff has not
   * passed; the next wake after it (or a manual start) retries.
   */
  | "terminal_failure_paused"
  /** RFC 071: one probe launch is already running under a lease. */
  | "terminal_failure_probe_in_flight"
  /**
   * RFC 071: an earlier process could not be confirmed stopped, or this
   * machine cannot report outcomes after protection; only a manual start
   * proceeds.
   */
  | "terminal_failure_needs_manual"
  /** RFC 071 outbox: the daemon's outcome storage is blocked until acknowledgements drain. */
  | "terminal_failure_outcome_storage_blocked"
  /** The agent is actively migrating off this Computer (`agentMovingAwayFrom`); source-machine wakes are refused until the move finishes. Older daemons log it as unknown. */
  | "agent_migrating"
  | "agent_not_found"
  | "machine_mismatch"
  | "server_error";

/** Why the server sent an `agent:stop` (its `reason`); absent reads as `lifecycle`. */
export type AgentStopReason = "owner_stop" | "deleted" | "migrated" | "lifecycle";

/** The statuses of a task the agent itself still has to act on (`in_review` waits on someone else). */
export type AgentStartOpenTaskStatus = "todo" | "in_progress";

/**
 * The open tasks assigned to an agent, as an `agent:start` of a resumed
 * session names them (`openTasks`): at most a few, most recently updated
 * first, each by its agent-facing ref (`#channel:#7`, `dm:@peer:#7`), and how
 * many more there are. The title is the task's own text, unsanitized: the
 * daemon folds and caps it where it renders it.
 */
export interface AgentStartOpenTasks {
  tasks: Array<{ ref: string; title: string; status: AgentStartOpenTaskStatus }>;
  more: number;
}

/**
 * #proj-runtime:#128: live Raft workbench snapshot sent on `agent:start` so a
 * recycled session's `<active-state>` block names the agent's current assigned
 * open tasks, unanswered action cards, and upcoming reminders (due within 24h
 * or overdue) without spending a round of status-checking tool calls.
 * Additive and optional: older daemons ignore it; older servers omit it.
 * Text fields are unsanitized on the wire and folded/masked/quoted by the
 * daemon where rendered.
 */
export interface AgentStartActiveWorkbenchActionCard {
  shortId: string;
  type: string;
  conversation: string | null;
  waitsOn?: string;
  createdAt: string;
}

export interface AgentStartActiveWorkbenchReminder {
  shortId: string;
  summary: string;
  fireAt: string;
  overdue?: boolean;
}

export interface AgentStartActiveWorkbench {
  tasks?: AgentStartOpenTasks;
  actionCards?: {
    items: AgentStartActiveWorkbenchActionCard[];
    hasMore: boolean;
  };
  reminders?: {
    items: AgentStartActiveWorkbenchReminder[];
    hasMore: boolean;
  };
}

export type ServerToMachineMessage =
  /**
   * Authenticated websocket ownership context. The Server sends this as the
   * first frame after accepting a machine connection so the daemon can bind
   * Computer-local App state to a logical Server identity before use.
   */
  | { type: "machine:context"; machineId: string; serverId: string; /** Additive: server capabilities, e.g. `SERVER_CAPABILITY_RUNTIME_OUTCOME_ACK_V1`. */ capabilities?: string[]; /** Additive (task #365): the server's id for this connection; an automatic `agent:start` carrying another one is stale. */ connectionEpochId?: string; /** Additive: the trace-upload receiver this server wants its machines to use. The daemon accepts it only from a built-in allowlist (daemon traceUploadUrl.ts); older daemons ignore it, older servers omit it. */ traceUploadUrl?: string; /** Additive: the server runs with RAFT_PRIVACY_MODE on, so the daemon sends nothing to Raft's own services either (no trace or feedback uploads). Sent only when on; older daemons ignore it. */ privacyMode?: boolean }
  /**
   * Same-machine grouping: asks the daemon for its per-server host hash. Sent
   * after registration only while `computer_host_identity_v0` is on for the
   * server; older daemons ignore it.
   */
  | { type: "machine:host_identity:request" }
  /**
   * RFC 071 outbox: the server applied (or deliberately ignored) one outbox
   * entry. A normal entry is named by `(daemonInstanceId, clientSeq)`; a gap
   * or cross-instance marker by its `gapId`. The daemon deletes only the
   * exactly matching entry.
   */
  | { type: "agent:outcome:ack"; agentId: string; daemonInstanceId?: string; clientSeq?: number; gapId?: string }
  /**
   * `catchupBatchId` (RFC 071 §6/§7, optional): identifies the resume
   * catch-up batch carried in `resumeMessages`. A daemon with
   * `DAEMON_CAPABILITY_RUNTIME_OUTCOME_V1` echoes it once, on the
   * `turn_completed` outcome of the turn whose input rendered that batch.
   * Old daemons ignore it; then nothing is echoed and nothing is fulfilled.
   *
   * RFC 071 outbox (all optional, additive):
   *  - `breakerGeneration`: the breaker generation at claim; every outbox
   *    frame of this launch echoes it as `generation`.
   *  - `takeoverEpoch`: bumped by the server on each human takeover; a new
   *    value seals the daemon's open gap markers of the older epoch.
   *  - `humanStart`: an explicit human start (RFC 071 §5 E3). The daemon's
   *    local refusal of automatic starts does not apply to it.
   */
  | { type: "agent:start"; agentId: string; config: AgentConfig; wakeMessage?: AgentMessage; wakeMessageTransient?: boolean; resumeMessages?: AgentMessage[]; unreadSummary?: Record<string, number>; resumePrompt?: string; launchId?: string; startDispatchId?: string; traceparent?: string; catchupBatchId?: string; breakerGeneration?: number; takeoverEpoch?: number; humanStart?: boolean; /** Additive (task #365): the connection the server claimed this automatic start against; the daemon refuses it on any other connection. */ connectionEpochId?: string; /** Additive (reconciler step 11): the server's revision of `config`; an `agent:config` at or below it is stale. Absent on older servers. */ configRevision?: number; /** Additive: the open tasks the agent holds, sent only on a start that resumes its session with no wake message and no resume prompt, so the daemon's resume input does not tell an agent with unfinished work to stop. Older daemons ignore it; absent = today's behaviour. */ openTasks?: AgentStartOpenTasks; /** Additive (#proj-runtime:#128): live Raft workbench index (assigned open tasks, unanswered action cards, upcoming/overdue reminders) for the recycle screen's `<active-state>` block. Older daemons ignore it. */ activeWorkbench?: AgentStartActiveWorkbench; /** Additive: a Worker's untaken end reports (workerEvents.ts AgentStartWorkerEndReport), only to a daemon with DAEMON_CAPABILITY_WORKER_END_REPORT. */ workerEndReports?: import("./workerEvents").AgentStartWorkerEndReport[] }
  /**
   * Reconciler step 11 (`DAEMON_CAPABILITY_AGENT_CONFIG_PUSH`): the agent's
   * current config, for a daemon that runs or starts it. `revision` grows
   * with every config the server sends for the agent (pushes and starts); the
   * daemon drops one at or below the last it applied. Never wakes the agent:
   * a running session whose runtime spec drifted is stopped once idle, or
   * immediately when `interrupt` is true (paired with a server `resetAgent`
   * so an interrupted foreground turn resumes on the new config without
   * waiting for a human poke). Older daemons ignore `agent:config` or the
   * additive `interrupt` flag.
   */
  | { type: "agent:config"; agentId: string; config: AgentConfig; revision: number; interrupt?: boolean }
  /**
   * `reason` (additive; older daemons ignore it) says why the server stops
   * the agent, so the daemon can decide what else goes with it (e.g. the
   * agent's `raft proc` jobs):
   *  - `owner_stop`: a person's explicit Stop of the agent;
   *  - `deleted`: the stop before the agent is deleted;
   *  - `migrated`: the agent is moving to another Computer;
   *  - `lifecycle` or absent: any other stop (lifecycle, enforcement,
   *    reset, internal). Read absent as `lifecycle`.
   */
  | { type: "agent:stop"; agentId: string; reason?: AgentStopReason }
  /** task #25 step 2: stop the agent's current turn, not the agent (DAEMON_CAPABILITY_INTERRUPT_TURN). */
  | { type: "agent:interrupt-turn"; agentId: string; requestId: string }
  /** #wg-runtime-form:#22: what the agent is doing now, or one question to a read-only fork of its session (DAEMON_CAPABILITY_AGENT_SIDE_ASK). */
  | import("./agentSideAsk").AgentSideAskRequest
  /** #proj-raft-computer:#180: a voice call's thread to the agent's voice Worker, and its end (DAEMON_CAPABILITY_AGENT_VOICE_WORKER). */
  | import("./agentVoiceWorker").AgentVoiceWorkerStartRequest
  | import("./agentVoiceWorker").AgentVoiceWorkerEndRequest
  /** #oar-raft:#97: experimental Codex Realtime WebRTC voice call start/stop (DAEMON_CAPABILITY_CODEX_REALTIME_VOICE). */
  | import("./agentCodexRealtime").AgentCodexRealtimeStartRequest
  | import("./agentCodexRealtime").AgentCodexRealtimeStopRequest
  /** #proj-runtime:#41: stop one running sub-agent, by its `SubagentLineage.taskId` (DAEMON_CAPABILITY_INTERRUPT_SUBAGENT). */
  | { type: "agent:interrupt-subagent"; agentId: string; requestId: string; subagentTaskId: string }
  /** #proj-runtime:#139: start a fresh retry turn after a failed turn notice (DAEMON_CAPABILITY_FAILED_TURN_NOTICE). */
  | import("./failedTurnNotice").AgentRetryTurnFrame
  /**
   * A person stops one `raft proc` job from the Computer page
   * (DAEMON_CAPABILITY_PROC_STOP; docs/contracts/proc-jobs.md). The job is
   * named by its agent and name only, never a pid. `stoppedBy`: that
   * person's handle, filled in by the server from the signed-in person;
   * null when it is not a valid handle.
   */
  | { type: "machine:proc_job:stop"; requestId: string; agentId: string; name: string; stoppedBy: string | null }
  /**
   * Worker v1 (docs/contracts/worker-snapshot.md): a person's Stop of one of
   * an agent's Workers from its Workers panel. Named by the agent and the
   * Worker's name only. `stoppedBy`: that person's handle, filled in by the
   * server from the signed-in person; null when it is not a valid handle.
   * Sent only to a daemon with DAEMON_CAPABILITY_WORKER_STOP.
   */
  | { type: "agent:worker:stop"; requestId: string; agentId: string; worker: string; stoppedBy: string | null }
  /**
   * Worker v1 observability (docs/contracts/worker-events.md): the answer to
   * `agent:worker:events`: per Worker launch, the highest seq kept (strict
   * `workerEventsAckSchema`). The daemon forgets those events.
   */
  | { type: "agent:worker:events:ack"; acks: import("./workerEvents").WorkerEventsAck }
  /**
   * Worker v1 observability: people's messages an agent's Workers (or the
   * agent after a hand-back) were waiting to answer no longer wait: the
   * message was deleted (`messageIds`, how `deleted`), or the agent is out of
   * these channels (removed, left, the channel archived; `channelIds`, how
   * `agent_left`). Sent only to a daemon with DAEMON_CAPABILITY_WORKER_WAIT_SIGNALS.
   */
  | { type: "agent:worker:waits:end"; agentId: string; how: "deleted" | "agent_left"; messageIds?: string[]; channelIds?: string[] }
  /**
   * Answer to a daemon `agent:wake:request` (task #1103). `dispatched` means
   * the Server issued its ordinary `agent:start` for this agent; `refused` is
   * terminal for this request and carries why, so the daemon can surface it
   * instead of retrying locally.
   */
  | { type: "agent:wake:outcome"; agentId: string; wakeRequestId: string; outcome: "dispatched" | "refused"; reason?: AgentWakeRefusedReason }
  // Remote control of a managed Computer (web → server → machine WS → the
  // Computer's own service IPC). `computer:restart` → restart-service;
  // `computer:upgrade` → upgrade-start (§12 self-update). Additive: raw
  // daemons (and Computers running older bundles) ignore unknown types via
  // the daemon's unmatched-switch fallthrough, so this is backward-safe.
  | { type: "computer:restart"; operationId?: string; requestId?: string }
  // v2 (task #873): the Server resolves the exact target; the Computer runs
  // the external installer against it and reports nothing until it is back.
  // Reconciler step 13: `drain` (only to a daemon advertising
  // DAEMON_CAPABILITY_COMPUTER_UPGRADE_DRAIN_V1) waits for the agents to
  // finish their current work before the installer runs; see ./computerUpgradeDrain.
  | { type: "computer:upgrade"; operationId?: string; requestId?: string; targetVersion?: string; drain?: import("./computerUpgradeDrain").ComputerUpgradeDrainRequest }
  /**
   * #140: download this upgrade while idle, run nothing, answer nothing.
   * Only to a Computer advertising COMPUTER_CAPABILITY_UPGRADE_PREFETCH_V1;
   * see ./computerUpgradePrefetch.
   */
  | import("./computerUpgradePrefetch").ComputerUpgradePrefetchMessage
  | { type: "computer:lifecycle:receipt"; operationId: string; phase: "shutdown" | "ready" }
  /**
   * "On this computer" checks (DAEMON_CAPABILITY_COMPUTER_CHECKS only;
   * docs/contracts/computer-checks.md): this server's switch per check. Sent
   * on `ready` and before every `computer:checks:refresh`; the Computer
   * answers a refresh only after a config. Unknown ids are ignored; a check
   * not `true` here is not run for (nor reported to) this server.
   */
  | { type: "computer:checks:config"; enabled: ComputerChecksEnabled }
  /** Run one round of checks (no parameters); answered by `computer:checks:report`. */
  | { type: "computer:checks:refresh" }
  | { type: "agent:reset-workspace"; agentId: string }
  | { type: "agent:deliver"; agentId: string; message: AgentMessage; seq: number; traceparent?: string; deliveryId?: string; transient?: boolean; mentionDelivery?: MentionDeliveryIdentitySnapshot }
  | {
    type: "agent:inbox:purge";
    agentId: string;
    /** Always an array (may be empty when purging/updating by message id) for backward compatibility with older daemons. */
    channelIds: string[];
    /** Drop specific held/pending messages before release (e.g. deleted). Server-to-machine only. */
    messageIds?: string[];
    /** Replace specific held/pending messages in place with their current edited text before release. Server-to-machine only. */
    messageUpdates?: AgentInboxMessageUpdate[];
    /** ISO deletion timestamp for scrubbing matching deleted entries inside held `thread_join_context`. */
    deletedAt?: string;
    reason?: string;
  }
  | { type: "agent:workspace:list"; agentId: string; dirPath?: string; includeHidden?: boolean }
  | { type: "agent:workspace:read"; agentId: string; path: string; requestId: string }
  | { type: "agent:skills:list"; agentId: string; runtime?: string; requestId?: string }
  | { type: "agent:diagnostic:session_transcript"; agentId: string; requestId: string }
  /**
   * `includeMachineLogTail` (task #272 tier 2): the machine OWNER opted in to
   * attach the redacted runner log tail for this one report. The server sets
   * it only after checking the reporter owns the machine; older daemons ignore
   * the field and upload the transcript exactly as before.
   */
  | {
      type: "agent:diagnostic:feedback_transcript"; agentId: string; feedbackReportId: string; requestId: string; feedbackReportGeneratedAt?: string; feedbackReportTimeSource?: FeedbackTranscriptReportTimeSource; includeMachineLogTail?: boolean;
      /** Additive; older daemons ignore it. See FeedbackTranscriptSessionLookup. */
      sessionLookup?: FeedbackTranscriptSessionLookup;
      /**
       * #132: the machine OWNER asked for the Computer diagnostics bundle. Only
       * `{ scope, from, to }` (see feedbackDiagnosticsBundle.ts); never a path.
       * Sent only to daemons advertising DAEMON_CAPABILITY_FEEDBACK_DIAGNOSTICS_BUNDLE.
       */
      diagnosticsBundle?: FeedbackDiagnosticsBundleRequest;
    }
  /**
   * Ask the daemon to re-emit current activity ground-truth for an agent.
   * Replaces the server-side "synthesize online when transient state is
   * stale" behaviour so the server stops inventing state.
   *
   * Daemon responds via the existing `agent:activity` upstream channel
   * with `probeId` echoed back so the server can correlate. Old daemons
   * that don't recognize this type fall through their unknown-type
   * switch silently (server-side fallback timer kicks in after 5s →
   * synth `online` like today).
   *
   * Introduced 2026-05-02 #engineering:72283cf7 task #340 (#1).
   */
  | { type: "agent:activity_probe"; agentId: string; probeId: string; purpose: "sweep" | "manual" }
  /**
   * `requestId` (server 2026-11+): echoed on the result, so an answer meets its own request.
   * `refresh`: a person asked; the daemon skips its cached answer (daemons before it always scan).
   * `agentIds` (2026-12, #wg-agent-migration:#41): only these agents' workspaces
   * are measured (a migration precheck); the answer has the same shape. Daemons
   * before it ignore it and answer every workspace.
   */
  | { type: "machine:workspace:scan"; requestId?: string; refresh?: boolean; agentIds?: string[] }
  | { type: "machine:workspace:delete"; directoryName: string }
  /**
   * `force`: bypass the daemon's model-list cache (a form's refresh action).
   * Optional and additive: daemons without a cache ignore it, as they detect
   * on every request anyway.
   */
  | { type: "machine:runtime_models:detect"; requestId: string; runtime: string; force?: boolean }
  /**
   * Ask the owning Computer to refresh one provider's sanitized account-usage
   * snapshot. This is never sent by a cache-read endpoint without the
   * owner/gate/cooldown checks. Older daemons ignore the additive message.
   */
  | {
      type: "machine:runtime_account_usage:refresh";
      requestId: string;
      provider: RuntimeAccountUsageProvider;
      reason: "manual" | "stale_or_missing" | "scheduled";
      /**
       * Codex and Claude only: the account folders of the Computer's agents
       * that set their own (`HOME`, `CODEX_HOME` / `CLAUDE_CONFIG_DIR`), so the
       * Computer reads each beside its default account and tags each with its
       * agents (`agentIds`). Additive: an older daemon ignores it (its inbound
       * messages are plain JSON, read by field) and answers with its default
       * account only; a daemon answers with `agentIds` only to a refresh that
       * carried it (docs/contracts/runtime-account-usage.md).
       */
      accountHomes?: RuntimeAccountUsageAccountHome[];
    }
  /**
   * DAEMON_CAPABILITY_RUNTIME_LIMIT_RESET: spend one of the provider
   * account's limit resets on this Computer (OAR `redeemLimitReset`, with the
   * idempotency key as given), then read its usage again. Answered by
   * `:limit_reset:result`. Sent only for a person who may act on the
   * Computer's runtimes; never from an agent route.
   */
  | {
      type: "machine:runtime_account_usage:limit_reset:redeem";
      requestId: string;
      provider: RuntimeAccountUsageProvider;
      idempotencyKey: RuntimeLimitResetIdempotencyKey;
      /**
       * DAEMON_CAPABILITY_RUNTIME_LIMIT_RESET_CLAUDE_KINDS: the one kind the
       * person clicked, for provider `claude`. A Claude redeem without it is
       * answered `unsupported`: the Computer never picks a kind.
       */
      kind?: RuntimeLimitResetKind;
      /**
       * The server (and the web page that asked: the server sets this only
       * when the page's request says so) reads `unsupported:
       * onboarding_required`. A Computer answers it (Claude Code stopped at a
       * first-run page OAR does not complete) only when this is set;
       * otherwise `not_attempted`, as before: an older server's or page's
       * strict parse would turn the unknown reason into `unknown` ("a reset
       * may have been used") or a failed request.
       */
      onboardingRequiredReason?: true;
    }
  /**
   * DAEMON_CAPABILITY_RUNTIME_LIMIT_RESET_CLAUDE_KINDS: read which limit
   * resets the provider account holds, by opening Claude Code's own command
   * for each kind and cancelling it. Answered by `:limit_resets:read:result`.
   * Sent only on a person's click, never from a poll: on an account that has
   * only Claude's older once-a-week reset, opening the command at the 5-hour
   * limit spends that reset with no confirmation. So `atFiveHourLimit` says
   * what usage shows (anything but `false` counts as at the limit), and the
   * Computer refuses unless `atFiveHourLimitConsent` says the person accepted
   * that. `includeFiveHour` (default false) also opens the 5-hour kind.
   * `onboardingRequiredReason`: as on the redeem message.
   */
  | {
      type: "machine:runtime_account_usage:limit_resets:read";
      requestId: string;
      provider: RuntimeAccountUsageProvider;
      atFiveHourLimit: boolean;
      atFiveHourLimitConsent?: boolean;
      includeFiveHour?: boolean;
      onboardingRequiredReason?: true;
    }
  /**
   * task #17 (DAEMON_CAPABILITY_RUNTIME_AUTH): start a web login for a runtime
   * on this Computer. The daemon runs OAR's login and answers with
   * `machine:runtime_auth:login:event`s and one `:result`. A runtime outside
   * `RUNTIME_AUTH_V1_RUNTIMES` is sent (here and in `:logout`) only to a
   * Computer with DAEMON_CAPABILITY_RUNTIME_AUTH_V2: an older daemon drops it.
   * `region`: the region the person chose, for a runtime whose login asks for
   * one (Kimi Code) and only for it (`runtimeAuthLoginRegionFits`).
   * `providerId`: the model provider to sign in, for a runtime that signs in
   * per provider (Pi, DAEMON_CAPABILITY_RUNTIME_AUTH_PI; OpenCode,
   * DAEMON_CAPABILITY_RUNTIME_AUTH_OPENCODE) and only for it
   * (`runtimeAuthProviderIdFits`). `oauthMethod`: the label of the OAuth
   * sign-in the person chose, for a runtime whose providers offer several
   * (OpenCode) and only for it (`runtimeAuthOAuthMethodFits`).
   */
  | { type: "machine:runtime_auth:login:start"; loginId: RuntimeAuthLoginId; runtime: RuntimeAuthRuntime; region?: RuntimeAuthLoginRegion; providerId?: string; oauthMethod?: string }
  /**
   * The one-time code the person pasted from the runtime's sign-in page
   * (Claude). Written to that login's prompt only; never logged or traced on
   * either side.
   */
  | { type: "machine:runtime_auth:login:code"; loginId: RuntimeAuthLoginId; code: string }
  | { type: "machine:runtime_auth:login:cancel"; loginId: RuntimeAuthLoginId }
  /** `providerId`: the provider to sign out, for a per-provider runtime (Pi) only. */
  | { type: "machine:runtime_auth:logout"; requestId: string; runtime: RuntimeAuthRuntime; providerId?: string }
  /**
   * DAEMON_CAPABILITY_RUNTIME_UPGRADE: run the runtime's own updater on this
   * Computer (a person pressed Upgrade; never sent on its own). Answered by
   * `:upgrade:result`; after an updater ran the daemon re-detects its runtimes.
   */
  | { type: "machine:runtime:upgrade"; requestId: string; runtime: RuntimeAuthRuntime }
  /**
   * DAEMON_CAPABILITY_RUNTIME_INSTALL: what the runtime's own installer would
   * run on this Computer, read without running it (a person pressed Install).
   * Answered by `:install_plan:result`. Only the runtime: what runs is OAR's.
   */
  | { type: "machine:runtime:install_plan"; requestId: string; runtime: RuntimeAuthRuntime }
  /**
   * DAEMON_CAPABILITY_RUNTIME_INSTALL: run the runtime's own installer on this
   * Computer (a person confirmed the plan; never sent on its own). Only the
   * runtime: what runs is OAR's. Answered by `:install:result`; after an
   * install the daemon re-detects its runtimes. `failureReason`: the server
   * (and the page that asked: the server sets this only when the page's
   * request says so) reads a `failed` result's `reason`; a Computer sends it
   * only when this is set (runtimeInstallResultSchema). `outputTail`: the
   * same for a `failed` result's redacted `outputTail` (an older Computer
   * ignores the field and sends none).
   */
  | { type: "machine:runtime:install"; requestId: string; runtime: RuntimeAuthRuntime; failureReason?: true; outputTail?: true }
  /**
   * DAEMON_CAPABILITY_RUNTIME_PREFLIGHT (#proj-raft-computer:#135): whether an
   * agent on `runtime` (a Raft runtime id) and `model`, signed in with this
   * Computer's own login, could answer here; asked before a person moves the
   * agent here. Read only: no session, no model request, no usage read.
   * Answered by `:preflight:result`.
   */
  | { type: "machine:runtime:preflight"; requestId: string; runtime: string; model?: string }
  /**
   * DAEMON_CAPABILITY_RUNTIME_AUTH_QWEN_PROVIDER: the model providers a
   * runtime with `connect_provider` (Qwen Code) offers on this Computer, for
   * the person to choose one. Answered by `:providers:result`.
   */
  | { type: "machine:runtime_auth:providers"; requestId: string; runtime: RuntimeAuthRuntime }
  /**
   * Saves a provider's API key in that runtime's own settings on this
   * Computer (Qwen: user scope). `apiKey` is the secret: the server sends it
   * once, over this Computer's own socket (sealed between replicas), and
   * never stores, logs or traces it; the daemon hands it to OAR only and
   * never logs or traces it either. Answered by `:connect_provider:result`.
   */
  | {
      type: "machine:runtime_auth:connect_provider";
      requestId: string;
      runtime: RuntimeAuthRuntime;
      providerId: string;
      apiKey: string;
      baseUrl?: string;
      modelIds?: string[];
    }
  // Ask the computer to re-detect which runtimes are installed. The daemon answers
  // by re-emitting its ready/capabilities report, so there is no separate result
  // message — the existing capabilities push IS the response. Older daemons simply
  // ignore this, so callers must not block on it.
  | { type: "machine:runtimes:rescan" }
  | {
      type: "machine:migration:source_workspace_archive";
      requestId: string;
      migrationId: string;
      agentId: string;
      /**
       * Creation time of the migration being cleaned up (added; optional). A
       * daemon refuses to archive a workspace committed by a later migration.
       */
      migrationCreatedAt?: string;
    }
  | {
      type: "machine:migration_transport:lease";
      agentId: string;
      migrationId: string;
      migrationRef: string;
      migrationGeneration: string;
      sessionId: string;
      role: "source" | "target";
      provider: "object_store";
      transferKind: "upload" | "download";
      leaseSource: "server";
      bearerToken: string;
      expiresAt: string;
      maxBytes: number;
      controlUrl: string;
      leaseId: string;
      transportGeneration: string;
      sourceMachineId: string;
      targetMachineId: string;
      expectedMigrationRevision: number;
      sourceQuiesceReceipt?: import("./agentMigrationResumable").AgentMigrationSourceQuiesceReceipt;
      /**
       * Source lease only: the target Computer accepts `excludedIgnoredBySource` in the
       * transfer summary (it validates the control manifest with the same strict schema).
       * Absent or false: the source sends the summary without it.
       */
      targetAcceptsIgnoreSources?: boolean;
      /**
       * Source lease only: the target Computer accepts `excludedIgnoredPartial` in the
       * transfer summary (AGENT_MIGRATION_TARGET_IGNORED_PARTIAL_CAPABILITY).
       * Absent or false: the source sends the summary without it.
       */
      targetAcceptsIgnoredPartial?: boolean;
      /**
       * Source lease only: the target Computer accepts `skippedUnreadable` in the
       * transfer summary (AGENT_MIGRATION_TARGET_SKIPPED_UNREADABLE_CAPABILITY).
       * Absent or false: the source sends the summary without it.
       */
      targetAcceptsSkippedUnreadable?: boolean;
      /**
       * Source lease only: the target Computer accepts `ignoreLinesNotApplied`
       * in the transfer summary (AGENT_MIGRATION_TARGET_IGNORE_LINES_NOT_APPLIED_CAPABILITY).
       * Absent or false: the source sends the summary without it.
       */
      targetAcceptsIgnoreLinesNotApplied?: boolean;
      /**
       * Source lease only: the target Computer accepts `includedLargest` in
       * the transfer summary (AGENT_MIGRATION_TARGET_INCLUDED_LARGEST_CAPABILITY).
       * Absent or false: the source sends the summary without it.
       */
      targetAcceptsIncludedLargest?: boolean;
      /**
       * Source lease only: the target Computer accepts the Phase 0 measures
       * (`changeMeasure`, `classBytes`, `hashMeasure`) in the transfer summary
       * (AGENT_MIGRATION_TARGET_PHASE0_MEASURE_CAPABILITY). Absent or false:
       * the source neither measures nor sends them.
       */
      targetAcceptsPhase0Measure?: boolean;
      /**
       * Source lease only (Computer 1.0.63+, AGENT_MIGRATION_SOURCE_USER_IGNORE_CAPABILITY):
       * paths the user picked to leave behind. Read it with
       * readAgentMigrationUserIgnoreAdditions; a malformed value fails the migration.
       */
      userIgnoreAdditions?: import("./agentMigrationUserIgnore").AgentMigrationUserIgnoreAdditions;
      /**
       * Source lease only (AGENT_MIGRATION_SOURCE_DRAIN_CAPABILITY, reconciler
       * step 14 Q-H): the source may wait until this time (ISO) for the agent to
       * be quiet before it stops it, holding new deliveries for it meanwhile;
       * the daemon waits at most AGENT_MIGRATION_SOURCE_DRAIN_MAX_MS. Absent:
       * stop at once (as before).
       */
      sourceDrainUntil?: string;
      /**
       * Both leases (#wg-agent-migration:#32 §C, two-pass move): this migration
       * copies the workspace once while the agent runs. Sent only to a Computer
       * that advertises its role's precopy capability
       * (AGENT_MIGRATION_SOURCE_PRECOPY_CAPABILITY / AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY).
       * `deadlineAt`: the end of the pass-1 budget (ISO); `endedAt`: set once
       * the source reported /resumable/precopy/end (the source drains next,
       * until `sourceDrainUntil`). Absent: a single-pass move, as before.
       */
      precopy?: { deadlineAt: string; endedAt?: string };
      /**
       * Source lease only (#wg-agent-migration:#30): the target Computer's latest
       * disk report when the lease was sent. After its early size walk the source
       * fails the move with MIGRATION_TARGET_DISK_FULL, before it stops the agent,
       * when the workspace plus the headroom does not fit
       * (agentMigrationTargetDiskShortfall). Absent: not checked.
       */
      targetDisk?: import("./agentMigrationTargetDisk").AgentMigrationTargetDisk;
      /**
       * Both leases (#wg-agent-migration:#35, AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY):
       * this transport generation's bundle is encrypted. The target makes a key
       * pair and posts its public key (`/resumable/target-key`); the source
       * waits for it before it stops the agent, seals every chunk and sends an
       * `encryption` block. Absent (an older Server, the flag off, a hosted
       * target, or an end without the capability): plaintext, as before.
       */
      bundleEncryption?: { scheme: typeof import("./agentMigrationResumable").AGENT_MIGRATION_BUNDLE_ENCRYPTION_SCHEME };
      /**
       * Both leases: whether the other Computer advertises
       * AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY. Only for error text and
       * counts ("the other Computer needs an update"); a daemon never decides
       * to encrypt or not from it.
       */
      peerAcceptsBundleEncryption?: boolean;
    }
  | { type: "agent:runtime_profile:migration"; agentId: string; migrationKey: string; message: string; launchId?: string; traceparent?: string }
  | {
      type: "machine:migration:cancel";
      agentId: string;
      migrationId: string;
      migrationRef: string;
      transportGeneration: string;
      cancelGeneration: string;
      migrationRevision: number;
      sessionId: string | null;
      role: "source" | "target";
      disposition: "pre_flip_source_authoritative" | "post_flip_target_authoritative";
      stopAgent: boolean;
    }
  | { type: "agent:runtime_profile:daemon_release_notice"; agentId: string; noticeKey: string; message: string; launchId?: string; traceparent?: string }
  | { type: "reminder.upsert"; agentId: string; reminder: ReminderJob }
  /**
   * Disarms the reminder's timer on the Computer. `canceled`: the reminder
   * itself was canceled, so the Computer also drops its un-acked local items
   * of it (RFC 081 D21). Absent: only disarmed (a one-time reminder's last
   * fire, a reminder moved to the Reminder App), the items stay.
   */
  | { type: "reminder.cancel"; agentId: string; reminderId: string; version: number; canceled?: true }
  | {
      type: "reminder.snapshot";
      agentId: string;
      reminders: ReminderJob[];
      /**
       * #triage:#778: fires the Server accepted that the agent has not
       * acknowledged (newest per reminder, last REMINDER_UNSEEN_FIRE_WINDOW_MS).
       * A Computer without them locally (the agent moved here, or its local
       * copy is gone) presents them without a new fire request. Optional:
       * an older Computer ignores the field.
       */
      unseenFires?: ReminderUnseenFire[];
    }
  | ComputerBoundDueReceiptMessage
  /**
   * Server→Computer app config transport (task #204). Typed envelope only —
   * no notification/timer/measure payload. Additive for older daemons.
   */
  | {
      type: "app_config.upsert";
      agentId: string;
      config: import("./appConfigTransport").AppConfigWireSnapshot;
    }
  | {
      type: "app_config.snapshot";
      agentId: string;
      configs: import("./appConfigTransport").AppConfigWireSnapshot[];
    }
  /** A flag affecting this Server may have changed: see `./featuresChanged`. Additive. */
  | import("./featuresChanged").ServerFeaturesChangedMachineMessage
  /** The answer to `server:features:request`: see `./featuresChanged`. Additive. */
  | import("./featuresChanged").ServerFeaturesMessage
  /** The answer to `machine:scope_attestation:request`: see `./machineScopeAttestation`. Additive. */
  | import("./machineScopeAttestation").MachineScopeAttestationResultMessage
  /** View Context: restore one message's model context; answered by a result POST, not a frame. See `./agentContextView`. Additive. */
  | import("./agentContextView").AgentContextViewRequestMessage
  /** Agents searching a context: answered by a result POST like a view. See `./agentContextEntries`. Additive. */
  | import("./agentContextEntries").AgentContextSearchRequestMessage
  | { type: "ping" };

export type AgentMigrationTransportLeaseMessage = Extract<ServerToMachineMessage, { type: "machine:migration_transport:lease" }>;

/**
 * Scrubbed, classified runtime-error facts that are safe to cross the daemon
 * protocol boundary. Keep every vocabulary closed: upstream exception names,
 * messages, paths, payloads, and arbitrary diagnostic fields do not belong on
 * this carrier.
 */
export const RUNTIME_ERROR_CLASSES = [
  "RuntimeError",
  "InputTooLargeError",
  "RateLimitError",
  "AuthError",
  "LauncherError",
  "NotFoundError",
  "ModelConfigError",
  "TimeoutError",
  "ProviderConnectionError",
  "ProviderStreamError",
  "ProviderServerError",
  "ProviderApiError",
  "OperationAbortedError",
  /** task #1127 — the model produced tool-call arguments the runtime could not deserialize. */
  "ToolArgumentParseError",
  /** task #1346: Claude rejects skip-permissions under root/sudo. */
  "RootPrivilegesError",
  /** task #917 — the provider's billing or credit balance is exhausted (HTTP 402). Retrying cannot succeed. */
  "BillingError",
  /**
   * One input is longer than the runtime takes at once, refused before it
   * was sent (OAR's `input_too_large` on a rejected prompt: Antigravity's
   * 185,000-byte bound). The message, not the session: shorten or split it.
   */
  "MessageTooLargeError",
] as const;
export type RuntimeErrorClass = (typeof RUNTIME_ERROR_CLASSES)[number];

export const RUNTIME_ERROR_REASONS = [
  "unclassified_runtime_error",
  "input_too_large",
  "rate_limited",
  "auth_failed",
  "launcher_error",
  "not_found",
  "model_config_error",
  "provider_timeout",
  "provider_connection_error",
  "provider_stream_error",
  "provider_server_error",
  "provider_api_error",
  "operation_aborted",
  /** task #1127 — pairs with ToolArgumentParseError. */
  "model_tool_args_invalid",
  "root_privileges",
  /** task #917 — pairs with BillingError. */
  "billing_exhausted",
  /** Pairs with MessageTooLargeError. */
  "message_too_large",
] as const;
export type RuntimeErrorReason = (typeof RUNTIME_ERROR_REASONS)[number];

export const RUNTIME_ERROR_REASON_PROVENANCES = [
  "runtime_error_event",
  "codex_native_reason",
  "daemon_fallback",
  /**
   * task #1127 — the reason was recovered from a pinned upstream stderr
   * sentence because no structured event carries the fact. Distinct from
   * `daemon_fallback`, which means the daemon guessed from whatever text it had:
   * this one names a specific, tested signature, so the share of typed errors
   * resting on text remains countable rather than hidden in the fallback bucket.
   */
  "codex_stderr_signature",
] as const;
export type RuntimeErrorReasonProvenance = (typeof RUNTIME_ERROR_REASON_PROVENANCES)[number];

/**
 * The one canonical class → reason pairing. The server rejects any carrier whose
 * reason disagrees with this, so keeping a second copy on the daemon side would
 * turn a compile error into a silently dropped carrier.
 */
export function runtimeErrorReasonForClass(errorClass: RuntimeErrorClass): RuntimeErrorReason {
  switch (errorClass) {
    case "InputTooLargeError": return "input_too_large";
    case "RateLimitError": return "rate_limited";
    case "AuthError": return "auth_failed";
    case "LauncherError": return "launcher_error";
    case "NotFoundError": return "not_found";
    case "ModelConfigError": return "model_config_error";
    case "TimeoutError": return "provider_timeout";
    case "ProviderConnectionError": return "provider_connection_error";
    case "ProviderStreamError": return "provider_stream_error";
    case "ProviderServerError": return "provider_server_error";
    case "ProviderApiError": return "provider_api_error";
    case "OperationAbortedError": return "operation_aborted";
    case "ToolArgumentParseError": return "model_tool_args_invalid";
    case "RootPrivilegesError": return "root_privileges";
    case "BillingError": return "billing_exhausted";
    case "MessageTooLargeError": return "message_too_large";
    case "RuntimeError": return "unclassified_runtime_error";
  }
}

/**
 * What the owner has to do before this agent can run again: sign in / fix the
 * provider credential, or pick a model the plan allows. Retrying cannot fix it.
 */
export type RuntimeErrorRequiredAction = "user_reauth" | "user_model_access";

export const RUNTIME_ERROR_REQUIRED_ACTIONS: readonly RuntimeErrorRequiredAction[] = ["user_reauth", "user_model_access"];

/**
 * #proj-raft-computer:#48 (reconciler step 4b): why the daemon counted an
 * agent's provider credential invalid: the sign-in or key was rejected
 * (`user_reauth`), the plan does not include the model (`user_model_access`),
 * or the billing balance is exhausted (`billing`). The first two are also the
 * `RuntimeErrorRequiredAction` the agent's runtime error carried.
 */
export const CREDENTIAL_INVALID_REASONS = ["user_reauth", "user_model_access", "billing"] as const;
export type CredentialInvalidReason = (typeof CREDENTIAL_INVALID_REASONS)[number];

/**
 * Why the daemon stopped counting the credential invalid: the credentials
 * changed (web login, provider connect), a turn on it produced model output,
 * a person stopped the agent (Retry, restart), the agent's model changed
 * (`user_model_access` only), or the daemon's trial of the sign-in (its
 * account-usage read) found it working (`trial_passed`), or the record
 * expired (`expired`, #proj-runtime:#107: every credential hold ends after
 * `CREDENTIAL_INVALID_HOLD_MAX_MS` without fresh evidence; no evidence it
 * works, the next real request decides). Trace data on the server: a cause it does not
 * know (a newer daemon) still lifts, reported as `other`.
 */
export const CREDENTIAL_RESTORED_RELEASE_CAUSES = ["credentials_changed", "model_output", "explicit_stop", "model_changed", "trial_passed", "expired"] as const;
export type CredentialRestoredReleaseCause = (typeof CREDENTIAL_RESTORED_RELEASE_CAUSES)[number];

export type CredentialRestoredMessage = Extract<MachineToServerMessage, { type: "agent:credential:restored" }>;

/**
 * The server's reading of an `agent:credential:restored` frame: null when it
 * cannot be acted on (no agent, a reason this build does not know: no block
 * can match it); an unknown `releaseCause` is kept as `other`.
 */
export function parseCredentialRestoredMessage(
  msg: unknown,
): { agentId: string; reason: CredentialInvalidReason; releaseCause: CredentialRestoredReleaseCause | "other"; launchId: string | null } | null {
  if (!msg || typeof msg !== "object") return null;
  const candidate = msg as Record<string, unknown>;
  if (candidate.type !== "agent:credential:restored") return null;
  if (typeof candidate.agentId !== "string" || !candidate.agentId) return null;
  const reason = CREDENTIAL_INVALID_REASONS.find((each) => each === candidate.reason);
  if (!reason) return null;
  const releaseCause = CREDENTIAL_RESTORED_RELEASE_CAUSES.find((each) => each === candidate.releaseCause) ?? "other";
  return {
    agentId: candidate.agentId,
    reason,
    releaseCause,
    launchId: typeof candidate.launchId === "string" && candidate.launchId ? candidate.launchId : null,
  };
}

export interface RuntimeErrorActivityDiagnostic {
  errorClass: RuntimeErrorClass;
  errorReason: RuntimeErrorReason;
  /** 16-hex SHA-256 prefix of daemon-scrubbed text. Never hash raw text. */
  fingerprint: string;
  reasonProvenance: RuntimeErrorReasonProvenance;
  /** Absent means that the runtime event contract cannot answer this fact. */
  nativeReasonPresent?: boolean;
  /**
   * Set when the daemon decided the owner must act (the same decision that
   * stops the runtime). Absent: no action needed, or a daemon older than this
   * field.
   */
  requiredAction?: RuntimeErrorRequiredAction;
  /**
   * #proj-raft-computer:#68: the readiness code of the login fact this
   * error recorded (`verification_required`, still sent as `AuthError` +
   * `user_reauth` so older servers pause and tell the owner). The daemon
   * enforces that block and reports it in `machine:runtime_readiness`; a
   * server that reads the report neither pauses the agent for it nor tells
   * the owner per agent. Additive: older servers drop it.
   */
  readinessCode?: ReadinessCode;
}

/**
 * task #25 — the agent is stuck on one tool call: no runtime output at all for
 * `thresholdMs` since `quietSinceMs`. The daemon attaches it to every
 * `agent:activity` frame (heartbeats included) while that is true and drops it
 * as soon as anything moves, so the latest frame is the current state. Names,
 * kinds, times and counts only; never the command or its output.
 */
export interface ToolStuckActivityDiagnostic {
  /** Normalized tool name, e.g. "bash". */
  toolName: string;
  /** The tool's activity detail kind, e.g. "running_command". */
  toolDetailKind: AgentActivityDetailKind;
  /** When the call started (daemon clock, ms). */
  startedAtMs: number;
  /** When this quiet stretch began: the later of the call's start and the last runtime event. */
  quietSinceMs: number;
  thresholdMs: number;
  /** Deliveries queued behind the call on the daemon. */
  queuedMessages: number;
}

/**
 * task #1116 — typed carrier for the daemon's delivery-consumption observation
 * (task #1114). Ids, classes, counts and times only; never message text or
 * credentials. Attached to `agent:activity` with detailKind
 * "delivery_unconsumed" and passed through by the server unchanged.
 */
export interface DeliveryConsumptionActivityDiagnostic {
  launchId: string;
  episode: number;
  unconsumedDeliveries: number;
  firstUnconsumedAtMs: number | null;
  lastDeliveryAtMs: number | null;
  /** deliveryId ?? message_id ?? app-inbox item id. */
  lastDeliveryKey: string | null;
  lastDeliveryPath: "stdin_idle_delivery" | "stdin_turn_end_delivery" | "busy_stdin_notification" | "app_inbox_notice" | null;
  lastConsumptionKind: "thinking" | "text" | "tool_call" | "tool_output" | "turn_end" | null;
  lastConsumptionAtMs: number | null;
  lastRuntimeResult: { kind: "completed"; atMs: number; empty: boolean } | { kind: "error"; atMs: number; errorClass: string } | null;
  lastDeliveryErrorClass: string | null;
  processAlive: boolean;
}

/**
 * task #1119 — typed carrier for the server's wake crash-loop breaker state,
 * attached to `agent:activity` with detailKind "wake_crash_loop_blocked".
 * Counts, classes, ids and times only.
 */
export interface WakeCrashLoopActivityDiagnostic {
  episode: number;
  earlyExitCount: number;
  threshold: number;
  windowMs: number;
  blocked: boolean;
  blockedAtMs: number | null;
  firstExitAtMs: number | null;
  lastExitAtMs: number | null;
  lastExitKind: "machine_disconnected" | "agent_process_exited" | null;
  lastSignal: string | null;
  lastLaunchId: string | null;
}

export type FeedbackTranscriptReportTimeSource = "web_report_bundle" | "server_request_received";

/**
 * task #1120/#1123 — stable, machine-readable reason a daemon could not
 * launch an agent. Decided by typed error code on the daemon (never by message
 * text) and carried to the web unchanged so copy is chosen by reason, not by
 * parsing the detail string. Adding a member is compatible; older servers and
 * web builds ignore the carrier, older daemons never send it.
 */
export const SPAWN_FAILURE_REASONS = [
  "agent_proxy_bind_failed",
  "runner_credential_mint_failed",
  "provider_connection_materialization_failed",
  "runtime_not_found",
  "model_not_found",
  "runtime_version_too_old",
  "runtime_spawn_failed",
  "runtime_login_required",
  "runtime_config_invalid",
  "model_not_configured",
  "session_needs_reset",
  // task #1258: the saved session belongs to another major line of the
  // runtime (OpenCode 1.x vs 2.x); resuming is refused, never guessed.
  "session_runtime_mismatch",
  // task #1307: the provider API key holds a character that cannot be sent in
  // an HTTP header (pasted text, a line break, a non-Latin-1 character).
  "provider_api_key_invalid",
  // The runtime process started but never produced its first output within
  // the daemon's start timeout (a queued or rate-limited model, a CLI waiting
  // for input). Retryable: it counts toward START_FAILURE_THRESHOLD, and the
  // pause it leads to retries by itself after a cooldown.
  "runtime_start_timeout",
  // The agent's settings set an environment variable this Computer no longer
  // takes from the server because it makes processes run other code (PATH,
  // NODE_OPTIONS, LD_PRELOAD, ...; daemon agentEnvVarPolicy.ts).
  "env_var_not_allowed",
  // Reconciler step 12 (#proj-raft-computer:#48, row C9): the runtime started
  // and said it cannot use the agent's model (unknown, not enabled, not in the
  // plan). Sent only to a server that advertises
  // SERVER_CAPABILITY_STICKY_FAILURE_REASONS_V1.
  "model_unsupported",
  // Reconciler step 12 (rows C10-C11 and the crash-streak cap): the runtime
  // started and kept failing; the daemon counted the failures itself (the
  // same error N times, N crashes in a row) and gave the agent back. Sent only
  // to a server that advertises SERVER_CAPABILITY_STICKY_FAILURE_REASONS_V1.
  "runtime_repeated_failure",
  // #116: the start needs a runtime the Computer is still installing (the
  // Cursor SDK on a Linux single-file Computer), or whose install failed and
  // is retried later; the agent's session is kept and the Computer asks for
  // the start again once the install is ready. Not counted toward
  // START_FAILURE_THRESHOLD (UNCOUNTED_SPAWN_FAILURE_REASONS). An older server
  // drops the typed carrier for a reason it does not know, so it does not
  // count it either; the daemon's text still shows.
  "runtime_install_pending",
  // #proj-runtime:#118: the runtime needs a sign-in on the Computer that only
  // a person can give, and nothing else there can run the agent instead (the
  // Cursor SDK signed out on a Computer with no Cursor CLI). The start says
  // how to sign in. Not counted toward START_FAILURE_THRESHOLD
  // (UNCOUNTED_SPAWN_FAILURE_REASONS): once signed in, the next automatic
  // wake starts the agent, with no pause to lift first. An older server drops
  // the typed carrier for a reason it does not know, so it does not count it
  // either; the daemon's text still shows.
  "runtime_signed_out",
] as const;
export type SpawnFailureReason = (typeof SPAWN_FAILURE_REASONS)[number];

/**
 * #116: start failures that say the Computer is not ready yet rather than that
 * the start failed: the server's wake breaker does not count them, so several
 * messages during one install never pause automatic wakes.
 * #proj-runtime:#118: nor while the runtime waits for a person's sign-in
 * (`runtime_signed_out`): signing in is enough, no pause to lift after it.
 */
export const UNCOUNTED_SPAWN_FAILURE_REASONS: readonly SpawnFailureReason[] = ["runtime_install_pending", "runtime_signed_out"];

/**
 * task #1242 — how the daemon's PATH lookup ended when a start failed with
 * `runtime_not_found`. Written from the Windows launch resolution (task
 * #1240); absent on older daemons and when the lookup had no verdict to give
 * (a plain POSIX ENOENT). Only `not_on_path` is a confirmed absence that may
 * suggest installing; the other three say the lookup did not decide, so copy
 * stays neutral. Unknown values are dropped by the server, never echoed.
 */
export const SPAWN_FAILURE_LOOKUP_REASONS = [
  "not_on_path",
  "lookup_timed_out",
  "lookup_permission_denied",
  "lookup_failed",
] as const;
export type SpawnFailureLookupReason = (typeof SPAWN_FAILURE_LOOKUP_REASONS)[number];
export function isSpawnFailureLookupReason(value: unknown): value is SpawnFailureLookupReason {
  return typeof value === "string" && (SPAWN_FAILURE_LOOKUP_REASONS as readonly string[]).includes(value);
}

/**
 * The computer does not have the agent's runtime (no CLI on PATH): retrying
 * cannot fix that, only installing it there or switching runtime. A lookup
 * that timed out or failed did not decide, so it counts like any failure.
 * One rule for the server's wake breaker and the daemon's own restarts.
 */
export function isRuntimeAbsentStartFailure(reason: string, lookupReason: SpawnFailureLookupReason | undefined): boolean {
  return reason === "runtime_not_found" && lookupReason !== "lookup_timed_out" && lookupReason !== "lookup_failed";
}

/**
 * task #1221 — start failures that retrying cannot fix: the runtime refused
 * this agent's configuration (model not configured, config invalid) or needs a
 * human login. The server stops automatic relaunches after one of these until
 * a person restarts the agent or changes its runtime configuration.
 */
export const NON_RETRYABLE_SPAWN_FAILURE_REASONS: readonly SpawnFailureReason[] = [
  "model_not_configured",
  "runtime_login_required",
  "runtime_config_invalid",
  // task #10: the session's context compaction failed repeatedly; resuming it
  // again cannot succeed. Only Reset Session (a new session id) gets out.
  "session_needs_reset",
  // task #1258: the session was made by another runtime major line; retrying
  // the same resume cannot succeed. Reset Session or reinstall that line.
  "session_runtime_mismatch",
  // The Computer refuses the setting itself; only removing it from the
  // agent's env vars gets out.
  "env_var_not_allowed",
  // Reconciler step 12: the runtime cannot use the model. Another model, the
  // credential changing (a new key or plan may have it) or a person's start
  // gets out.
  "model_unsupported",
];

/**
 * Start failures that are almost always configuration (the model name is not
 * in the runtime's list on this computer: renamed or removed upstream, or its
 * provider has no usable key there) but could be a momentarily empty model
 * list. The server retries once after SPAWN_FAILURE_RETRY_ONCE_DELAY_MS; a
 * second failure in a row stops automatic relaunches like the reasons above.
 */
export const RETRY_ONCE_SPAWN_FAILURE_REASONS: readonly SpawnFailureReason[] = [
  "model_not_found",
];
export const SPAWN_FAILURE_RETRY_ONCE_DELAY_MS = 60_000;

/**
 * task #1123 — typed carrier on the `runtime_unavailable` activity frame the
 * daemon sends when a start fails. `model` is present only for the model
 * reasons and `runtime_start_timeout` (the configured model name, not
 * provider output).
 */
export interface SpawnFailureActivityDiagnostic {
  reason: SpawnFailureReason;
  model?: string;
  /**
   * task #1242 — present only with `reason: "runtime_not_found"`, when the
   * daemon's PATH lookup could say how it ended. Absent means "no verdict":
   * the web must not read it as confirmed missing.
   */
  lookupReason?: SpawnFailureLookupReason;
  /**
   * Set by the server, never by a daemon: automatic restarts are paused after
   * this failure (a reason retrying cannot fix, or too many failed starts in a
   * row) until the owner changes the model or key settings or restarts the
   * agent. `reason` is the last failure.
   */
  autoRestartPaused?: boolean;
  /**
   * Set by the server, never by a daemon: when the paused agent's next
   * automatic try starts (epoch ms). Present only while a pause that retries
   * by itself (the server's PAUSE_RETRY_START_FAILURE_REASONS, such as
   * `runtime_start_timeout` and `runtime_repeated_failure`) is in effect.
   * Absent: no time known (an older server, or a pause only a person lifts).
   */
  pauseRetryAtMs?: number;
  /**
   * The failed start's own error text (the thrown error's message), so the
   * agent's managers can read what went wrong beside the fixed copy `reason`
   * picks. Scrubbed (scrubRuntimeErrorText) and then capped at
   * MAX_START_FAILURE_MESSAGE_CHARS (boundedStartFailureMessage) by the
   * daemon, and again by the server. The server stores it as the agent's
   * `lastRuntimeError` (read per viewer: managers only) and never passes it
   * on in the activity carrier, which every viewer receives. Absent from
   * older daemons and when the start had no text of its own.
   */
  message?: string;
}

/**
 * #proj-raft-computer:#48 (reconciler step 4b) — why the daemon holds an
 * agent's deliveries for an invalid credential that another agent saw
 * rejected (see the daemon's `formatCredentialInvalidHeldNotice`): its sign-in
 * needs renewing, its plan does not include its model, or the provider
 * balance is exhausted. Additive and optional: an older daemon never sends
 * it, an older server or web ignores it.
 */
export type CredentialHoldReason = "user_reauth" | "user_model_access" | "billing";

export const CREDENTIAL_HOLD_REASONS: readonly CredentialHoldReason[] = ["user_reauth", "user_model_access", "billing"];

export function isCredentialHoldReason(value: unknown): value is CredentialHoldReason {
  return typeof value === "string" && (CREDENTIAL_HOLD_REASONS as readonly string[]).includes(value);
}

/**
 * Typed carrier on the idle `agent:activity` frame whose detail is the held
 * notice. Only on those frames: any later frame omits it, so the latest frame
 * is the current state. The server passes it through to the web unchanged.
 */
export interface CredentialHoldActivityDiagnostic {
  reason: CredentialHoldReason;
}

/**
 * #proj-o11y:#47 — which refusal of the agent's Raft credential (runner key)
 * the daemon now answers locally: the server's 401 `agent_credential_revoked`
 * / `agent_credential_unknown` or 429 `agent_credential_refusals_limited`,
 * without the `agent_credential_` prefix.
 */
export const RAFT_CREDENTIAL_REFUSAL_CODES = ["revoked", "unknown", "refusals_limited"] as const;
export type RaftCredentialRefusalCode = (typeof RAFT_CREDENTIAL_REFUSAL_CODES)[number];

export function isRaftCredentialRefusalCode(value: unknown): value is RaftCredentialRefusalCode {
  return typeof value === "string" && (RAFT_CREDENTIAL_REFUSAL_CODES as readonly string[]).includes(value);
}

/**
 * #proj-o11y:#47 — typed carrier on the idle `agent:activity` frame while the
 * server refuses the agent's Raft credential and this Computer could not get
 * it a new one (the daemon answers its requests locally until it restarts or
 * the key is taken again). On every idle frame of that launch while it lasts;
 * a later frame without it means it ended. A sibling of `credentialHold`, not
 * one of its reasons: a web that predates it ignores the field and shows the
 * plain status (an unknown `credentialHold` reason would show an error).
 * `code` is optional so a reader that does not know a newer daemon's code
 * still shows the hold. Never error text or any part of the credential.
 */
export interface RaftCredentialHoldActivityDiagnostic {
  reason: "raft_credential_refused";
  code?: RaftCredentialRefusalCode;
}

/** Parse an untrusted `raftCredentialHold` (wire or stored JSON): an unknown reason is no hold (null); an unknown code is dropped. */
export function parseRaftCredentialHoldActivityDiagnostic(value: unknown): RaftCredentialHoldActivityDiagnostic | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.reason !== "raft_credential_refused") return null;
  return { reason: "raft_credential_refused", ...(isRaftCredentialRefusalCode(record.code) ? { code: record.code } : {}) };
}

/**
 * What the server keeps and sends to clients: the reason only. `code` (why the
 * key was refused) is a detail for whoever manages the agent; it stays in the
 * daemon's trace event and never goes into the activity push, REST or the
 * replica mirror, which every viewer of the agent receives (#proj-o11y:#47).
 */
export function clientRaftCredentialHold(value: unknown): RaftCredentialHoldActivityDiagnostic | null {
  return parseRaftCredentialHoldActivityDiagnostic(value) ? { reason: "raft_credential_refused" } : null;
}

/**
 * Why the daemon holds an agent's deliveries (it delivers nothing to it until
 * the hold ends): its credential is counted invalid (`credential_invalid`:
 * rejected sign-in, plan without the model, exhausted balance), or a
 * provider limit on its credential is waiting out (`provider_limit`).
 */
export const DELIVERY_HOLD_REASONS = ["credential_invalid", "provider_limit"] as const;
export type DeliveryHoldReason = (typeof DELIVERY_HOLD_REASONS)[number];

/** Which provider limit holds the deliveries: a used-up quota, or a short rate-limit backoff. */
export const PROVIDER_LIMIT_HOLD_KINDS = ["quota_exhausted", "transient_rate_limit"] as const;
export type ProviderLimitHoldKind = (typeof PROVIDER_LIMIT_HOLD_KINDS)[number];

export function isDeliveryHoldReason(value: unknown): value is DeliveryHoldReason {
  return typeof value === "string" && (DELIVERY_HOLD_REASONS as readonly string[]).includes(value);
}

export function isProviderLimitHoldKind(value: unknown): value is ProviderLimitHoldKind {
  return typeof value === "string" && (PROVIDER_LIMIT_HOLD_KINDS as readonly string[]).includes(value);
}

/**
 * Typed carrier on every `agent:activity` frame (idle, working, heartbeat,
 * probe reply) a daemon advertising DAEMON_CAPABILITY_DELIVERY_HOLD_V1 sends
 * while it holds the agent's deliveries; such a daemon's frame without it
 * means "not held". Unlike `credentialHold` it is not tied to a detail kind,
 * so a working frame does not end it. `since`: when the hold's record was
 * made (daemon clock, ms). `untilMs`: when a provider-limit wait ends (the
 * reported reset when the provider gave one). `detail` is optional so a
 * reader that does not know a newer daemon's sub-reason still shows the hold.
 * Never error text, account or credential data.
 */
export type DeliveryHoldActivityDiagnostic =
  | { reason: "credential_invalid"; detail?: CredentialHoldReason; since: number }
  | {
    reason: "provider_limit";
    detail?: ProviderLimitHoldKind;
    untilMs?: number;
    since: number;
    /**
     * #proj-runtime:#106: the model whose own window is used up (Claude's
     * per-model window, e.g. "Fable"): only that model's agents are held.
     * Absent: the limit is the whole sign-in's (or unknown).
     */
    model?: string;
    /** #proj-runtime:#106: the limiting window, when the provider named it (`PROVIDER_LIMIT_WINDOWS`). */
    window?: ProviderLimitWindow;
    /** #proj-runtime:#106: the reset the provider reported (epoch ms, daemon clock); `untilMs` may wait a little past it. */
    resetsAtMs?: number;
  };

/**
 * #proj-runtime:#106: the provider limit windows a delivery hold names
 * (Claude Code's `rateLimitType` values). A reader drops one it does not
 * know and keeps the hold.
 */
export const PROVIDER_LIMIT_WINDOWS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "seven_day_overage_included", "overage"] as const;
export type ProviderLimitWindow = (typeof PROVIDER_LIMIT_WINDOWS)[number];

export function isProviderLimitWindow(value: unknown): value is ProviderLimitWindow {
  return typeof value === "string" && (PROVIDER_LIMIT_WINDOWS as readonly string[]).includes(value);
}

/** Longest `deliveryHold.model` kept (a display name such as "Fable"); a longer one is dropped. */
export const DELIVERY_HOLD_MODEL_MAX_LENGTH = 64;

/**
 * The shortest `transient_rate_limit` wait the daemon states as a delivery
 * hold. A shorter rate-limit backoff (a few seconds after a 429) is no
 * "can't respond" news: stating it would re-state every agent on a shared
 * sign-in at its start and end, to every member, and flash the status.
 * `quota_exhausted` and `credential_invalid` holds are always stated.
 */
export const DELIVERY_HOLD_TRANSIENT_MIN_MS = 60_000;

/**
 * Whether a daemon states this hold (`deliveryHold`): always, except a
 * `transient_rate_limit` whose whole wait (`untilMs - since`) is shorter
 * than DELIVERY_HOLD_TRANSIENT_MIN_MS. Decided on the whole wait, not the
 * time left, so a stated hold stays stated until it ends.
 */
export function isStatedDeliveryHold(hold: DeliveryHoldActivityDiagnostic): boolean {
  if (hold.reason !== "provider_limit" || hold.detail !== "transient_rate_limit") return true;
  return hold.untilMs !== undefined && hold.untilMs - hold.since >= DELIVERY_HOLD_TRANSIENT_MIN_MS;
}

/**
 * Daemon capability (on `ready.capabilities`): every activity frame states
 * the agent's delivery hold (`deliveryHold`, absent: not held). The server
 * reads the field only from a daemon that advertises it, and keeps it across
 * its own writes; an older daemon only sends `credentialHold` on idle frames.
 */
export const DAEMON_CAPABILITY_DELIVERY_HOLD_V1 = "agent:delivery-hold-v1";

function finiteMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Parse an untrusted `deliveryHold` (wire or stored JSON). An unknown reason
 * or a missing `since` is no hold (null); an unknown `detail` or `window` is
 * dropped and the hold kept; `untilMs`, `model`, `window` and `resetsAtMs`
 * are kept only on a provider limit.
 */
export function parseDeliveryHoldActivityDiagnostic(value: unknown): DeliveryHoldActivityDiagnostic | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const since = finiteMs(record.since);
  if (since === undefined) return null;
  if (record.reason === "credential_invalid") {
    return { reason: "credential_invalid", ...(isCredentialHoldReason(record.detail) ? { detail: record.detail } : {}), since };
  }
  if (record.reason === "provider_limit") {
    const untilMs = finiteMs(record.untilMs);
    const resetsAtMs = finiteMs(record.resetsAtMs);
    const model = typeof record.model === "string" ? record.model.trim() : "";
    return {
      reason: "provider_limit",
      ...(isProviderLimitHoldKind(record.detail) ? { detail: record.detail } : {}),
      ...(untilMs !== undefined ? { untilMs } : {}),
      since,
      ...(model && model.length <= DELIVERY_HOLD_MODEL_MAX_LENGTH ? { model } : {}),
      ...(isProviderLimitWindow(record.window) ? { window: record.window } : {}),
      ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
    };
  }
  return null;
}

/**
 * #proj-runtime:#108: a daemon-side wait that has lasted long enough to tell
 * the agent's owner, stated on every `agent:activity` frame while it lasts
 * (absent: none). The server tells the owner once per agent and key
 * (`wake_loop_parked`: the message; `config_waiting`: the launch) and
 * ignores a kind it does not know. Ids, counts and times only.
 * - `wake_loop_parked`: the daemon's wake-loop guard stopped offering one
 *   message (it started turns in a row with no progress) and the trial
 *   offer at the park's end made no progress either. `parks`: how many
 *   times it was parked (>= 2); `untilMs`: the next trial (daemon clock).
 * - `config_waiting`: a runtime spec restart (a changed config) has waited
 *   `heldMs` for the agent's current turn to end (`reason` `agent_busy`).
 */
export type AgentWaitNoticeDiagnostic =
  | { kind: "wake_loop_parked"; messageId: string; parks: number; untilMs: number }
  | { kind: "config_waiting"; gate: "spec_restart"; reason: string; heldMs: number; since: number };

/** Longest id or reason kept from a `waitNotice`; a longer one makes it no notice. */
export const AGENT_WAIT_NOTICE_TOKEN_MAX_LENGTH = 128;

function waitNoticeToken(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= AGENT_WAIT_NOTICE_TOKEN_MAX_LENGTH ? value : undefined;
}

/** Parse an untrusted `waitNotice`. An unknown kind or a missing field is no notice (null). */
export function parseAgentWaitNoticeDiagnostic(value: unknown): AgentWaitNoticeDiagnostic | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.kind === "wake_loop_parked") {
    const messageId = waitNoticeToken(record.messageId);
    const untilMs = finiteMs(record.untilMs);
    const parks = typeof record.parks === "number" && Number.isInteger(record.parks) && record.parks >= 1 ? record.parks : undefined;
    if (!messageId || untilMs === undefined || parks === undefined) return null;
    return { kind: "wake_loop_parked", messageId, parks, untilMs };
  }
  if (record.kind === "config_waiting") {
    const reason = waitNoticeToken(record.reason);
    const heldMs = finiteMs(record.heldMs);
    const since = finiteMs(record.since);
    if (record.gate !== "spec_restart" || !reason || heldMs === undefined || since === undefined) return null;
    return { kind: "config_waiting", gate: "spec_restart", reason, heldMs, since };
  }
  return null;
}

/**
 * Daemon capability (on `ready.capabilities`): this daemon acks
 * `agent:deliver` (`agent:delivery:ack`) only once the agent's runtime took
 * the input. An older daemon acks on custody: when it has the message, which
 * may then wait behind a delivery hold. The server reads the hold frames
 * (`agent:delivery:hold`, `agent:delivery:pending`, a held rejection) only
 * from a daemon advertising it.
 */
export const DAEMON_CAPABILITY_DELIVER_ACK_ON_TAKE_V1 = "agent:deliver-ack-on-take-v1";

/**
 * Server capability (on `machine:context.capabilities`): the server reads a
 * capable daemon's (DAEMON_CAPABILITY_DELIVER_ACK_ON_TAKE_V1)
 * `agent:delivery:hold`, `agent:delivery:pending` and
 * `agent:delivery:rejected` with `reason: "held"`: while the agent is held
 * it keeps the agent's deliveries in its own inbox, a held rejection returns
 * the delivery to it (no start), and a pending delivery the daemon keeps
 * renewing is never re-sent. A daemon sends those only to a server that
 * advertises this. See docs/contracts/agent-delivery-hold.md.
 */
export const SERVER_CAPABILITY_DELIVERY_HOLD_V1 = "agent:delivery-hold-server-v1";

/**
 * How often a daemon renews `agent:delivery:pending` for a delivery it still
 * holds for the runtime (a long turn). The server re-sends a pending delivery
 * only once renewals stop: AGENT_DELIVERY_PENDING_LAPSE_MS after the last.
 */
export const AGENT_DELIVERY_PENDING_RENEW_MS = 10 * 60_000;
/** Without a renewal for this long, the server treats a pending delivery as lost and re-sends it. */
export const AGENT_DELIVERY_PENDING_LAPSE_MS = 30 * 60_000;

/** The two states of an `agent:delivery:hold` frame. */
export const AGENT_DELIVERY_HOLD_STATES = ["held", "released"] as const;
export type AgentDeliveryHoldState = (typeof AGENT_DELIVERY_HOLD_STATES)[number];

export type AgentDeliveryHoldMessage = Extract<MachineToServerMessage, { type: "agent:delivery:hold" }>;

/**
 * #proj-runtime:#106: why a daemon ended a stated hold (`releaseCause` on a
 * `released` frame):
 * - `ledger`: the daemon's limit ledger released it on evidence (model
 *   output, a sign-in change, a usage read with room, a redeemed reset);
 * - `trial_passed`: a held delivery tried on the sign-in went through;
 * - `wait_ended`: the wait ran out with no evidence (the legacy host's backoff);
 * - `stopped`: a person stopped or retried the agent;
 * - `left`: the agent left the host (a stop, a move, the process gone);
 * - `superseded`: another hold on another sign-in took its place;
 * - `other`: a cause this server does not know (a newer daemon's).
 * Only `ledger` and `trial_passed` are evidence of recovery.
 */
export const AGENT_DELIVERY_HOLD_RELEASE_CAUSES = ["ledger", "trial_passed", "wait_ended", "stopped", "left", "superseded", "other"] as const;
export type AgentDeliveryHoldReleaseCause = (typeof AGENT_DELIVERY_HOLD_RELEASE_CAUSES)[number];

/**
 * Whether a `released` frame is evidence the agent can reply again. A frame
 * without `releaseCause` (a daemon before #106) counts as evidence, as
 * before; see the known residual in docs/contracts/agent-delivery-hold.md.
 */
export function isDeliveryHoldReleaseEvidence(releaseCause: AgentDeliveryHoldReleaseCause | null): boolean {
  return releaseCause === null || releaseCause === "ledger" || releaseCause === "trial_passed";
}

/**
 * The server's reading of an untrusted `agent:delivery:hold` frame: null
 * without an agent, a known state or a known reason (`DELIVERY_HOLD_REASONS`,
 * the values of `deliveryHold.reason`). `untilMs` is kept only on a provider
 * limit; times must be finite and not negative, else they are dropped.
 * `releaseCause` is read only on `released`.
 */
export function parseAgentDeliveryHoldMessage(msg: unknown): {
  agentId: string;
  launchId: string | null;
  state: AgentDeliveryHoldState;
  reason: DeliveryHoldReason;
  untilMs: number | null;
  nextTrialAtMs: number | null;
  /** `released` only; null when absent (an older daemon); an unknown value reads as `other`. */
  releaseCause: AgentDeliveryHoldReleaseCause | null;
} | null {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return null;
  const candidate = msg as Record<string, unknown>;
  if (candidate.type !== "agent:delivery:hold") return null;
  if (typeof candidate.agentId !== "string" || !candidate.agentId) return null;
  const state = AGENT_DELIVERY_HOLD_STATES.find((each) => each === candidate.state);
  if (!state || !isDeliveryHoldReason(candidate.reason)) return null;
  const reason = candidate.reason;
  return {
    agentId: candidate.agentId,
    launchId: typeof candidate.launchId === "string" && candidate.launchId ? candidate.launchId : null,
    state,
    reason,
    untilMs: reason === "provider_limit" ? finiteMs(candidate.untilMs) ?? null : null,
    nextTrialAtMs: finiteMs(candidate.nextTrialAtMs) ?? null,
    releaseCause: state !== "released" || typeof candidate.releaseCause !== "string"
      ? null
      : AGENT_DELIVERY_HOLD_RELEASE_CAUSES.find((each) => each === candidate.releaseCause) ?? "other",
  };
}

/**
 * Why the daemon refused an `agent:deliver` (`agent:delivery:rejected`):
 * - `no_process`: no running process and no cached config to wake it (task
 *   #1113); the server falls back to an `agent:start` carrying the message.
 * - `held`: the agent's deliveries are held (`agent:delivery:hold`); the
 *   server must not start the agent for it, and keeps the delivery in its
 *   own inbox until the hold ends. A server that does not read it treats
 *   every rejection as `no_process`, so a daemon sends it only to a server
 *   advertising SERVER_CAPABILITY_DELIVERY_HOLD_V1.
 */
export const AGENT_DELIVERY_REJECTED_REASONS = ["no_process", "held"] as const;
export type AgentDeliveryRejectedReason = (typeof AGENT_DELIVERY_REJECTED_REASONS)[number];

export function isAgentDeliveryRejectedReason(value: unknown): value is AgentDeliveryRejectedReason {
  return typeof value === "string" && (AGENT_DELIVERY_REJECTED_REASONS as readonly string[]).includes(value);
}

/**
 * A delivery hold beginning (or naming another cause: `held`, with the hold
 * as shown then) or ending (`released`), as the server writes it into the
 * agent's activity log (docs/contracts/agent-delivery-hold.md, "Activity
 * log"). Rides a `system` trajectory entry.
 */
export type DeliveryHoldLogEvent =
  | { state: "held"; hold: DeliveryHoldActivityDiagnostic }
  | { state: "released" };

/** Read a stored `deliveryHold` of a log entry; null when it is not one (the entry's own words are shown). */
export function readDeliveryHoldLogEvent(value: unknown): DeliveryHoldLogEvent | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.state === "released") return { state: "released" };
  if (record.state !== "held") return null;
  const hold = parseDeliveryHoldActivityDiagnostic(record.hold);
  return hold ? { state: "held", hold } : null;
}

/**
 * Whether two holds are the same state (absent equals absent): reason,
 * detail, end, and a provider limit's model, window and reset. `since` is not compared: the same rejection recorded again
 * moves it without changing what holds the agent, and is no news.
 */
export function sameDeliveryHold(a: DeliveryHoldActivityDiagnostic | null | undefined, b: DeliveryHoldActivityDiagnostic | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  if (a.reason !== b.reason || a.detail !== b.detail) return false;
  if (a.reason !== "provider_limit" || b.reason !== "provider_limit") return true;
  return a.untilMs === b.untilMs && a.model === b.model && a.window === b.window && a.resetsAtMs === b.resetsAtMs;
}
/** Tier-2 (task #272) machine log tail outcome, reported beside the transcript result. Absent from older daemons. */
export interface FeedbackMachineLogTailOutcome {
  reachable: boolean;
  traceBundleId?: string;
  fallbackReason?: string;
  error?: string;
  lineCount?: number;
  sourceLineCount?: number;
  truncated?: boolean;
}
/**
 * Outcome of the machine_evidence attachment, reported beside the transcript
 * result. Additive and absent from older daemons. Never decides the transcript
 * result: the transcript is uploaded and reported regardless of this outcome.
 *   uploaded    stored by the worker as kind machine_evidence
 *   omitted     not uploaded: even with every trace record dropped the object exceeds the byte cap
 *   unsupported the server or worker did not acknowledge the machine_evidence kind (older deployment); nothing uploaded
 *   failed      generation, signing or upload failed (see `error`)
 *   timeout     did not finish within the bounded wait; the transcript result was returned without it
 */
export interface FeedbackMachineEvidenceOutcome {
  status: "uploaded" | "omitted" | "unsupported" | "failed" | "timeout";
  traceBundleId?: string;
  error?: string;
  reason?: "over_byte_cap";
  /** Raw UTF-8 JSON bytes of the object (uploaded) or of its smallest form (omitted). */
  bytes?: number;
  truncated?: boolean;
  droppedOverBytes?: number;
  /** Sections whose provider failed; they were sent as null. */
  unavailable?: ("observedFailureSummary" | "feedbackTraceTail" | "feedbackMachineState")[];
}
export type FeedbackTranscriptWindowCoverage =
  | "covered"
  | "outside_report_window"
  | "timestamps_unavailable"
  | "report_time_invalid";
export type FeedbackTranscriptTruncationDirection = "head" | "tail" | "window";

export interface FeedbackTraceBundleTranscriptMetadata {
  feedbackReportTimeSource?: FeedbackTranscriptReportTimeSource;
  feedbackTranscriptFirstEventAt?: string;
  feedbackTranscriptLastEventAt?: string;
  feedbackTranscriptTruncated?: "true" | "false";
  feedbackTranscriptTruncationDirection?: FeedbackTranscriptTruncationDirection;
  feedbackTranscriptWindowCoverage?: FeedbackTranscriptWindowCoverage;
}

export const FEEDBACK_TRACE_BUNDLE_TRANSCRIPT_METADATA_KEYS = {
  feedbackReportTimeSource: true,
  feedbackTranscriptFirstEventAt: true,
  feedbackTranscriptLastEventAt: true,
  feedbackTranscriptTruncated: true,
  feedbackTranscriptTruncationDirection: true,
  feedbackTranscriptWindowCoverage: true,
} satisfies Record<keyof FeedbackTraceBundleTranscriptMetadata, true>;
export type FeedbackTraceBundleTranscriptMetadataKey =
  keyof typeof FEEDBACK_TRACE_BUNDLE_TRANSCRIPT_METADATA_KEYS;

export interface FeedbackTranscriptWindow {
  reportGeneratedAt: string;
  reportTimeSource: FeedbackTranscriptReportTimeSource;
  reportWindowStartAt: string;
  toleranceMs: number;
  coverage: FeedbackTranscriptWindowCoverage;
  transcriptFirstEventAt?: string;
  transcriptLastEventAt?: string;
}

/** Shape of `machine:host_identity.hostIdHash`; anything else is dropped by the Server. */
export const HOST_ID_HASH_PATTERN = /^[0-9a-f]{32}$/;

/**
 * Coarse kind of machine a Computer runs on, for its icon. Reported by the
 * daemon (`ready.deviceClass`); the Server drops values outside this list.
 */
export const DEVICE_CLASSES = ["laptop", "mini", "studio", "imac", "desktop", "server", "vm", "container"] as const;
export type DeviceClass = (typeof DEVICE_CLASSES)[number];
export const isDeviceClass = (value: unknown): value is DeviceClass =>
  typeof value === "string" && (DEVICE_CLASSES as readonly string[]).includes(value);

/**
 * Cloud or VM platform a Computer runs on, with its display name. Recognized
 * on the machine from local files only (`ready.hostProvider`); the Server
 * drops ids outside this list. A platform that is not listed shows as a plain
 * VM. Add a row only with a source for how it is recognized (daemon
 * `hostFacts.ts`).
 */
export const HOST_PROVIDER_LABELS = {
  aws: "AWS",
  gcp: "Google Cloud",
  hetzner: "Hetzner Cloud",
  digitalocean: "DigitalOcean",
  vultr: "Vultr",
  linode: "Akamai (Linode)",
  scaleway: "Scaleway",
  alibaba: "Alibaba Cloud",
  upcloud: "UpCloud",
  exoscale: "Exoscale",
  openstack: "OpenStack",
  exe_dev: "exe.dev",
  sprites: "Sprites",
  fly: "Fly.io",
} as const;
export type HostProvider = keyof typeof HOST_PROVIDER_LABELS;
export const isHostProvider = (value: unknown): value is HostProvider =>
  typeof value === "string" && Object.prototype.hasOwnProperty.call(HOST_PROVIDER_LABELS, value);

/**
 * How the Computer's daemon itself is running (`ready.installKind`): the
 * single-file SEA build, Node with a JS entry, or Electron (Raft Desktop).
 * Same detection as the codex driver's `host_kind`; absent when the daemon
 * cannot tell and on older daemons.
 */
export const DAEMON_INSTALL_KINDS = ["sea", "node", "electron"] as const;
export type DaemonInstallKind = (typeof DAEMON_INSTALL_KINDS)[number];
export const isDaemonInstallKind = (value: unknown): value is DaemonInstallKind =>
  typeof value === "string" && (DAEMON_INSTALL_KINDS as readonly string[]).includes(value);

/**
 * Where this Computer came from (`ready.migratedFrom`), on its first ready to
 * each server after the move: `electron` = Raft Desktop's move from its
 * embedded Computer to the official install reached its `start` step (not
 * necessarily that the move then succeeded: `verify` comes after; the
 * product event desktop_computer_migration_finished says that). Desktop leaves a one-shot
 * `computer/migrated-from.json` in RAFT_HOME; the Computer deletes it once
 * every attached server has had it). Absent otherwise and on older daemons.
 */
export const COMPUTER_MIGRATED_FROM = ["electron"] as const;
export type ComputerMigratedFrom = (typeof COMPUTER_MIGRATED_FROM)[number];
export const isComputerMigratedFrom = (value: unknown): value is ComputerMigratedFrom =>
  typeof value === "string" && (COMPUTER_MIGRATED_FROM as readonly string[]).includes(value);

/**
 * Advisory hint that this Computer's installer state looks like it needs a
 * repair run by hand (#proj-raft-computer task #34), read by the Computer from
 * the installer's own files under `computer/installer/`:
 *   unrecovered_operation — `active.json` names an operation with no terminal
 *     receipt, and either that receipt says `unresolved` or (no receipt, not a
 *     repair in progress) the `metadata-damage.json` marker exists.
 * The installer's own retry reaches a repair within one request, yet machines
 * in production keep failing web upgrades with "An earlier installation could
 * not be recovered" for reasons not pinned down yet; running the install
 * command on the machine is the known working fix. The hint never blocks a
 * web upgrade: the web recommends the install command and still offers Upgrade.
 * Sent as `ready.installerRepairHint` and `machine:installer_repair_hint`;
 * absent when there is nothing to hint and on older Computers. Adding a reason
 * is additive: a server that does not know it ignores it.
 */
export const COMPUTER_INSTALLER_REPAIR_HINT_REASONS = ["unrecovered_operation"] as const;
export type ComputerInstallerRepairHintReason = (typeof COMPUTER_INSTALLER_REPAIR_HINT_REASONS)[number];
export interface ComputerInstallerRepairHint {
  reason: ComputerInstallerRepairHintReason;
}
/** The report when it names a known reason, else null (absent, malformed, or a reason this build does not know). */
export function parseComputerInstallerRepairHint(value: unknown): ComputerInstallerRepairHint | null {
  if (typeof value !== "object" || value === null) return null;
  const reason = (value as { reason?: unknown }).reason;
  return typeof reason === "string" && (COMPUTER_INSTALLER_REPAIR_HINT_REASONS as readonly string[]).includes(reason)
    ? { reason: reason as ComputerInstallerRepairHintReason }
    : null;
}

/**
 * The Computer's service runs in a systemd unit whose manager refuses this
 * user a transient scope (`systemd-run --scope`), so a web upgrade's installer
 * could not move out of the unit and the Computer refuses it right before
 * spawning (`scope_unavailable`). Typical case: a systemd SYSTEM unit run as a
 * non-root user (polkit refuses). Probed by the Computer's runner when it
 * starts (so again after every upgrade), with the same probe the upgrade uses;
 * sent as `ready.upgradeScope`. Only an explicit refusal produces it: absent
 * means allowed OR unknown (not under systemd, root, the probe could not run,
 * an older Computer), and the server and web then behave as before. A later
 * ready without it clears it. `reason`: systemd-run's first line, bounded
 * (COMPUTER_UPGRADE_SCOPE_REASON_MAX_CHARS), for traces and refusals.
 */
export interface ComputerUpgradeScopeUnavailable {
  ok: false;
  reason: string;
}
export const COMPUTER_UPGRADE_SCOPE_REASON_MAX_CHARS = 200;
/** One line of printable text, at most COMPUTER_UPGRADE_SCOPE_REASON_MAX_CHARS. */
export function boundComputerUpgradeScopeReason(value: string): string {
  const printable = Array.from(value, (char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? " " : char;
  }).join("");
  const line = printable.replace(/\s+/g, " ").trim();
  return line.length > COMPUTER_UPGRADE_SCOPE_REASON_MAX_CHARS
    ? `${line.slice(0, COMPUTER_UPGRADE_SCOPE_REASON_MAX_CHARS - 1)}…`
    : line;
}
/** The report when it is an explicit refusal, else null (absent, malformed, or anything but `ok: false`). */
export function parseComputerUpgradeScope(value: unknown): ComputerUpgradeScopeUnavailable | null {
  if (typeof value !== "object" || value === null) return null;
  const { ok, reason } = value as { ok?: unknown; reason?: unknown };
  if (ok !== false) return null;
  return { ok: false, reason: typeof reason === "string" ? boundComputerUpgradeScopeReason(reason) : "" };
}

/**
 * os-release `ID` / `ID_LIKE` entries, for picking a distribution icon: the
 * spec allows only lowercase letters, digits and `._-` ("ubuntu", "rhel",
 * "opensuse-tumbleweed"). `ready.osIdLike` holds at most OS_ID_LIKE_MAX ids.
 */
const OS_ID_PATTERN = /^[a-z0-9._-]{1,32}$/;
export const OS_ID_LIKE_MAX = 4;
/** A valid os-release ID, or null. */
export function normalizeOsId(value: unknown): string | null {
  return typeof value === "string" && OS_ID_PATTERN.test(value) ? value : null;
}
/** Valid os-release ID_LIKE ids (invalid ones dropped, at most OS_ID_LIKE_MAX), or null when none. */
export function normalizeOsIdLike(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids = value.filter((id): id is string => normalizeOsId(id) !== null).slice(0, OS_ID_LIKE_MAX);
  return ids.length > 0 ? ids : null;
}

/** Longest `ready.osRelease` the Server keeps ("Ubuntu 26.04"). */
export const OS_RELEASE_MAX_LENGTH = 64;
/** A reported OS name + version, or null when absent, empty or not plain printable text. */
export function normalizeOsRelease(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > OS_RELEASE_MAX_LENGTH || /[\p{Cc}\p{Cf}]/u.test(trimmed)) return null;
  return trimmed;
}

/** A machine key found where an agent could read it (ready frame, #proj-raft-computer task #38). */
export interface LegacyCredentialExposureReport {
  /** ISO time the daemon found it. */
  foundAt: string;
  /** First 16 hex characters of sha256(key), the server's `apiKeyFingerprint` scheme. */
  keyFingerprint: string;
}

/**
 * Why the daemon dropped an agent's session (`agent:session:invalidate`); the
 * server forgets the session whatever the reason (trace only). Additive.
 * `input_too_large` / `compaction_failed` (reconciler step 12, rows C8 and
 * C10): the session no longer fits the model, so a new one starts.
 * `runtime_host_migration` (#oar-raft:#10): the agent's runtime moved to
 * another host whose store cannot read the session (Cursor: a Cursor CLI
 * session on the Cursor SDK, or the reverse), so a new one starts.
 * `session_in_use` (#proj-raft-computer:#151): the stored Codex thread remained
 * locked by another writer (for example, the user's local Codex app or CLI)
 * across backoff retries, so Raft detached the agent onto a fresh session and
 * left that thread untouched. Older servers read no reason.
 */
export type AgentSessionInvalidateReason =
  | "missing"
  | "provider_replay_rejected"
  | "repeated_early_crash"
  | "input_too_large"
  | "compaction_failed"
  | "runtime_host_migration"
  | "session_in_use";

/**
 * Maximum WebSocket frame payload accepted on `/daemon/connect` (32 MiB).
 * Shared between the server's `WebSocketServer` (`maxPayload`) and the daemon's
 * outbound size guard so the daemon never sends a frame that would cause `ws`
 * to close the connection with 1009. Covers the largest legitimate frames
 * including worst-case double-JSON escaping (`agent:diagnostic:session_transcript_result`
 * up to 10 MiB raw JSONL ≈ 20 MiB escaped, `agent:workspace:file_content` 5 MiB
 * image base64 ≈ 6.7 MiB, `machine:runtime_models:catalog` ≤ 2 MiB).
 */
export const MACHINE_WS_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;

export type MachineToServerMessage =
  /**
   * Reply to `machine:host_identity:request`: HMAC(key = this machine's
   * hardware ID, "raft-host-id-v1:" + serverId), 32 hex chars. Equal for every
   * Computer on one machine within a server, unrelated across servers; the
   * hardware ID itself never leaves the machine.
   */
  | { type: "machine:host_identity"; hostIdHash: string }
  /**
   * TODO(lifecycle-v2/daemon-protocol): `agent:status`,
   * `agent:activity`, and `agent:session` are legacy lifecycle signal
   * frames. The server currently adapts them into canonical lifecycle events
   * in `legacyAgentLifecycleAdapter`. The next protocol should add structured
   * daemon lifecycle events for runtime_ready/runtime_interrupted,
   * activity/progress, session_init/resync, runtime_stalled/provider_error,
   * and process_exit with explicit reason/correlation/window attrs. Once the
   * supported daemon window speaks that protocol, delete these lifecycle
   * compatibility frames from the reducer path.
   */
  | {
      type: "agent:status";
      agentId: string;
      status: string;
      launchId?: string;
      /**
       * task #1119: when `status` reports a process exit, the daemon attaches
       * how the process ended so the server's crash-loop breaker can record
       * the signal (ids/classes only). Absent on older daemons.
       */
      exit?: { code: number | null; signal: string | null };
      /**
       * RFC 069 §8 (with `DAEMON_CAPABILITY_SEQUENCED_STATUS`): the sending
       * daemon process and its per-agent sequence, shared with
       * `agent:activity`. Sequences compare only within one
       * `daemonInstanceId`. Absent on older daemons.
       */
      daemonInstanceId?: string;
      clientSeq?: number;
    }
  /**
   * `probeId` (optional) — when this activity message is the daemon's
   * response to a prior `agent:activity_probe`, the daemon echoes back
   * the server-issued `probeId`. Server uses it to correlate the
   * response with its pending probe and cancel the fallback timer.
   * Self-initiated activity broadcasts (heartbeat, transition, etc.)
   * leave `probeId` unset.
   *
   * `clientSeq` (optional) — daemon-side per-agent monotonic counter
   * (starts at 1 on daemon process start, increments on each emit).
   * `daemonInstanceId` identifies that daemon process lifetime. Server uses
   * `(daemonInstanceId, launchId, clientSeq)` as the dedupe key on ingest
   * and drops messages whose `clientSeq` is not strictly greater than
   * the highest seen for that daemon/launch generation. The process identity
   * stays stable across WS reconnects but changes across daemon restarts, so
   * reconnect replays remain deduped without carrying a stale watermark into
   * a new daemon process. Old daemons leave it unset and use the server-owned
   * legacy ingest epoch compatibility path.
   * Activity has no durable cross-process outbox: a daemon restart accepts
   * in-flight activity loss and never redelivers pre-restart facts under the
   * new process identity. This is what makes generations independent. Adding
   * a durable activity outbox would require content-level cross-generation
   * dedupe before replay can be enabled.
   *
   * Roll out the optional carrier server/shared first, then daemon producers.
   * Until every daemon sends it, absence must remain on the typed legacy
   * compatibility path rather than being interpreted as a process identity.
   * Introduced 2026-05-02 #engineering:72283cf7 task #340 PR B.
   */
  /**
   * `isHeartbeat` is the producer-declared replay-provenance bit
   * (lifecycle-v2 #457/#460): the daemon's activity heartbeat timer knows at
   * emission time that it re-broadcasts stale lastActivity, so it declares
   * true; every other send (genuine broadcast, probe response) declares
   * false explicitly. Absence = legacy daemon cohort, which the server
   * classifies through the content-identity compat shim only. Closed
   * three-state semantics — never infer it server-side from seq or
   * producerFactId (both advance on heartbeat replays).
   * Introduced 2026-07-04 #proj-runtime:19709f22 task #460 PR-beta-2.
   */
  /** task #25 step 2: the answer to `agent:interrupt-turn`; tool name and a duration only. */
  | { type: "agent:interrupt-turn:result"; agentId: string; requestId: string; outcome: AgentTurnInterruptOutcome; toolName?: string; stuckForMs?: number }
  /** #wg-runtime-form:#22: the answer to `agent:side-ask`. */
  | import("./agentSideAsk").AgentSideAskResult
  /** #proj-raft-computer:#180: the answer to `agent:voice-worker:start`. */
  | import("./agentVoiceWorker").AgentVoiceWorkerStartResult
  /** #oar-raft:#97: experimental Codex Realtime WebRTC voice call start answer and live events. */
  | import("./agentCodexRealtime").AgentCodexRealtimeStartResult
  | import("./agentCodexRealtime").AgentCodexRealtimeEventMessage
  /** #proj-runtime:#41: the answer to `agent:interrupt-subagent`. */
  | { type: "agent:interrupt-subagent:result"; agentId: string; requestId: string; outcome: AgentSubagentInterruptOutcome }
  /** The answer to `machine:proc_job:stop`. */
  | { type: "machine:proc_job:stop:result"; requestId: string; agentId: string; name: string; outcome: ProcJobStopOutcome }
  /** The answer to `agent:worker:stop`. */
  | { type: "agent:worker:stop:result"; requestId: string; agentId: string; worker: string; outcome: import("./workersSnapshot").WorkerStopOutcome }
  | { type: "agent:activity"; agentId: string; activity?: string; activityKind?: AgentActivityKind; detail: string; detailKind?: AgentActivityDetailKind; entries?: DaemonTrajectoryEntry[]; launchId?: string; daemonInstanceId?: string; probeId?: string; clientSeq?: number; producerFactId?: string; observedAtMs?: number; isHeartbeat?: boolean; runtimeError?: RuntimeErrorActivityDiagnostic; deliveryConsumption?: DeliveryConsumptionActivityDiagnostic; spawnFailure?: SpawnFailureActivityDiagnostic; providerRequest?: import("./providerRequestActivity").ProviderRequestActivity; toolStuck?: ToolStuckActivityDiagnostic; credentialHold?: CredentialHoldActivityDiagnostic; /** Additive (#proj-o11y:#47): idle frames only (RaftCredentialHoldActivityDiagnostic); older servers ignore it. */ raftCredentialHold?: RaftCredentialHoldActivityDiagnostic; deliveryHold?: DeliveryHoldActivityDiagnostic; /** Additive (#proj-runtime:#108): a wait the owner is told about (AgentWaitNoticeDiagnostic); older servers ignore it. */ waitNotice?: AgentWaitNoticeDiagnostic; /** Additive: the session's reported live service tier (e.g. `default`, `priority`, `fast`); older servers ignore it. */ serviceTier?: string; /** Additive (#raft-feature-flag:#41): the session's reported live applied reasoning effort (e.g. `medium`, `high`); older servers ignore it. */ appliedReasoningEffort?: string }
  /** Agent typing line: see `./agentTyping` (`AgentSendIntentFrame`). */
  | import("./agentTyping").AgentSendIntentFrame
  /** Failed turn notice (#proj-runtime:#139): see `./failedTurnNotice` (`AgentTurnFailedFrame`, `AgentRetryTurnStartedFrame`). */
  | import("./failedTurnNotice").AgentTurnFailedFrame
  | import("./failedTurnNotice").AgentRetryTurnStartedFrame
  | { type: "agent:session"; agentId: string; sessionId: string; launchId?: string }
  | { type: "agent:session:invalidate"; agentId: string; sessionId: string; launchId?: string; reason: AgentSessionInvalidateReason }
  | { type: "agent:runtime_profile"; agentId: string; facts: AgentRuntimeProfileReport; launchId?: string; traceparent?: string; source?: RuntimeProfileReportSource }
  /** task #1357 item 1 (with `DAEMON_CAPABILITY_MODEL_LIMITS_REPORT_V1`): the model limits a Pi session was built with; see `./agentModelLimits`. */
  | import("./agentModelLimits").AgentModelLimitsFrame
  | { type: "agent:runtime_profile:migration:ack"; agentId: string; migrationKey: string; launchId?: string; traceparent?: string }
  | { type: "agent:runtime_profile:migration_done"; agentId: string; migrationKey: string; launchId?: string; traceparent?: string }
  | { type: "agent:runtime_profile:daemon_release_notice:ack"; agentId: string; noticeKey: string; launchId?: string; traceparent?: string }
  /**
   * The daemon has an app-inbox item due for an agent that has no local
   * process and no in-memory restart snapshot (e.g. every idle agent after a
   * daemon restart). The Server owns the agent config, so it decides and
   * dispatches the start (task #1103). `wakeRequestId` is derived from the
   * agent and the inbox item, so a duplicate fire or a resend after reconnect
   * carries the same id and the Server can replay its outcome.
   */
  /**
   * task #1103: the daemon asks for an ordinary start of an agent it cannot
   * start itself (the Server owns the config). `app_inbox_notice`: an app
   * Inbox item is due. `runtime_installed` (#116): a start failed while the
   * agent's runtime was being installed on this Computer, with work waiting,
   * and the install has now settled (ready, or failed: that start then says
   * what failed, through an uncounted `runtime_install_pending`); `appId` / `sourceRef` then name the runtime
   * (`computer.runtime_installed`, `{ kind: "runtime" }`), not an app. Older
   * servers read every reason as an app-inbox wake, which starts the agent
   * the same way.
   */
  | { type: "agent:wake:request"; agentId: string; wakeRequestId: string; reason: "app_inbox_notice" | "runtime_installed"; appId: string; sourceRef: { kind: string; id: string; revision?: string }; pendingAppItems: number; traceparent?: string }
  /**
   * `processInstanceId` (RFC 071 §4.3 rule 2, optional): the registered
   * process that now carries `launchId`. Set only when `queueState` is
   * `running`/`rebound` AND a process is registered (a rebind); a
   * `queued`/`starting` ack never carries one, because the daemon mints the
   * id only after the spawn (it arrives on `agent:process_spawned`).
   */
  | { type: "agent:start:ack"; agentId: string; startDispatchId: string; launchId?: string; queueState: "queued" | "starting" | "running" | "rebound"; queueDepth: number; queueAgeMs: number; traceparent?: string; processInstanceId?: string }
  /**
   * RFC 071 §7 (with `DAEMON_CAPABILITY_RUNTIME_OUTCOME_V1`): a launch-bound
   * runtime outcome. E1 `terminal_failure` is sent once, from the daemon's
   * terminal cleanup, before the process record is removed; its fingerprint
   * is computed from the RAW runtime text, never from display copy. E2
   * `turn_completed` is sent at turn end only for a registered launch whose
   * turn produced model output with zero runtime errors. `clientSeq` is the
   * per-agent counter shared with `agent:status`/`agent:activity` (RFC 069
   * §8); it compares only within one `daemonInstanceId`. A server ignores a
   * frame with an unknown `v`. Servers without a handler drop the type.
   */
  | {
      type: "agent:runtime:outcome";
      v: 1;
      agentId: string;
      launchId: string;
      sessionId: string | null;
      daemonInstanceId: string;
      clientSeq: number;
      observedAtMs: number;
      traceparent?: string;
      outcome: AgentRuntimeOutcome;
      /** RFC 071 outbox: `breakerGeneration` of this launch's agent:start, when it had one. */
      generation?: number;
    }
  /**
   * RFC 071 §4.3 rule 2: sent right after a successful spawn, with the
   * process identity the daemon minted for it. `launchId` is the launch the
   * process was spawned for.
   */
  | {
      type: "agent:process_spawned";
      agentId: string;
      daemonInstanceId: string;
      processInstanceId: string;
      launchId: string;
      clientSeq: number;
      /**
       * Other launches the daemon accepted and folded into this spawn (a start
       * that arrived while this one was queued or starting). Each is bound to
       * this process identity; none of them gets a process of its own.
       */
      supersededLaunchIds?: string[];
      /**
       * True when no accepted server start was waiting for this spawn: the
       * daemon restarted the runtime on its own (idle/cold restart, a deferred
       * spawn woken by a message) under an already-settled `launchId`.
       */
      respawn?: boolean;
      /** RFC 071 outbox: `breakerGeneration` of `launchId`'s agent:start, when it had one. */
      generation?: number;
    }
  /**
   * RFC 071: the final result for an accepted launch that is not reported by
   * `agent:process_spawned`. Every launch the daemon accepts from
   * `agent:start` ends in exactly one of: named in a `process_spawned`
   * (`launchId` or `supersededLaunchIds`), `rebound` onto a running process,
   * or `not_spawned` with a reason. `not_spawned` is sent only when the
   * daemon knows no process was created for the launch.
   */
  | {
      type: "agent:start:outcome";
      agentId: string;
      daemonInstanceId: string;
      launchId: string;
      clientSeq: number;
      result:
        | { kind: "rebound"; processInstanceId: string }
        | { kind: "not_spawned"; reason: AgentStartNotSpawnedReason };
      /** RFC 071 outbox: `breakerGeneration` of this launch's agent:start, when it had one. */
      generation?: number;
    }
  /**
   * RFC 071 outbox markers. Overflow folds the oldest un-acked critical
   * frames of one daemon instance and takeover epoch into a gap; the counts
   * say what was folded. The server must treat the range conservatively.
   */
  | {
      type: "agent:runtime:outcome_gap";
      agentId: string;
      daemonInstanceId: string;
      gapId: string;
      fromSeq: number;
      toSeq: number;
      counts: AgentRuntimeOutcomeGapCounts;
      takeoverEpoch: number;
    }
  /** Gaps of more daemon instances than the outbox keeps, merged. */
  | {
      type: "agent:runtime:outcome_cross_instance_unknown";
      agentId: string;
      gapId: string;
      instances: string[];
      counts: AgentRuntimeOutcomeGapCounts;
      takeoverEpoch: number;
    }
  /** The daemon's outcome storage for this agent failed (write/fsync error or corrupt file): evidence may be missing. Best effort. */
  | { type: "agent:runtime:outcome_unreliable"; agentId: string; daemonInstanceId: string; takeoverEpoch: number }
  /**
   * RFC 071 §4.3 rule 3: sent from the runtime's own `exit` event with the
   * identity of the process that exited (closure-captured, not the current
   * registry entry), whether or not the daemon still has it registered.
   * `spawnLaunchId` is the launch it was spawned for: `null` when the daemon
   * started it on its own without a server launch (an internal restart) and
   * a server start was later rebound onto it (the rebind is never treated as
   * its birth). `launchId` is the associated launch: the last server launch
   * it carried (a rebind changes it). The process is identified by
   * `(daemonInstanceId, processInstanceId)`, the identity the server bound
   * through `process_spawned` or the `rebound` start outcome; a null
   * `spawnLaunchId` is settled by that identity only. The only exit evidence
   * the terminal-failure breaker uses.
   */
  | { type: "agent:process_exited"; agentId: string; daemonInstanceId: string; processInstanceId: string; spawnLaunchId: string | null; launchId: string; clientSeq: number; code: number | null; signal: string | null; /** RFC 071 outbox: `breakerGeneration` of `launchId`'s agent:start, when it had one. */ generation?: number }
  | { type: "agent:inbox:previews_shown"; agentId: string; messageIds: string[] }
  | { type: "agent:deliver:ack"; agentId: string; seq: number; traceparent?: string; deliveryId?: string; mentionDelivery?: MentionDeliveryIdentitySnapshot }
  /**
   * Message bodies the daemon itself put in front of the model (startup
   * catch-up, wake with thread context, full-body stdin delivery), reported
   * once the runtime showed it took the input. The Server moves the agent's
   * read position over them only where they join it without a gap. Pulls
   * and receive-acks always advance the read position as well.
   */
  | { type: "agent:model-seen"; agentId: string; launchId?: string; items: AgentModelSeenItem[] }
  /**
   * The first turn of a launch ended. `shownUnreadTargets`: the unread-summary
   * targets (`#channel`, `#channel:thread`, `dm:@peer`) that launch's start
   * input showed the model with their counts. On `completed` the Server marks
   * read, up to what the start's snapshot held, the ones the agent owes
   * nothing in (no DM, unread @mention or task); it never widens past its own
   * snapshot. Sent once per launch, only to a server with
   * SERVER_CAPABILITY_TURN_ENDED_V1.
   */
  | { type: "agent:turn:ended"; agentId: string; launchId: string; outcome: AgentTurnEndedOutcome; shownUnreadTargets: string[] }
  /**
   * `DAEMON_CAPABILITY_STARTUP_READINESS`: this launch's runtime emitted its
   * first output, once per runtime process (per-turn runtimes send it each
   * turn). Older servers ignore it.
   */
  | { type: "agent:runtime:ready"; agentId: string; launchId: string }
  /**
   * A runtime process ended abnormally (a stop, the fence, a crash, a
   * provider-stream failure, a recoverable close with no wake, ...) holding
   * app events it had acked and never handed to the agent. `exitReason` is
   * the daemon's `daemon.agent.inbox.dropped_on_exit` exit reason (on the
   * OAR host, `daemon.agent.oar.held_dropped`'s reason, or `restart_failed`,
   * `first_input_refused`, `refused_<code>`, `oar_only_failed`,
   * `oar_kept_failed`); an idle
   * hand-over (`clean_exit_deferred`, `cold_idle_recycle`,
   * `idle_process_stop`, `warm_recycle`) or a per-turn normal exit never
   * sends it. `eventIds` are the dropped
   * `third_party_event` ids, at most AGENT_INBOX_DROPPED_APP_EVENTS_MAX_IDS
   * (the server ignores the rest). The server puts them back in the queue
   * for the agent's next runtime start. Additive: older servers ignore the
   * type (no capability needed).
   */
  | { type: "agent:inbox:dropped_app_events"; agentId: string; launchId: string | null; daemonInstanceId: string; exitReason: string; eventIds: string[] }
  /**
   * #proj-raft-computer:#48 (reconciler step 4b): the daemon no longer counts
   * this agent's credential invalid for `reason`, and the agent had shown
   * that error (its runtime error) or the held notice for it. Sent once per
   * agent and reason when the daemon releases its record (`releaseCause`).
   * The server lifts only an automatic-wake block of that same reason.
   * Additive: older servers ignore the type; older daemons never send it, and
   * a daemon that restarted has no record to release, so their blocks lift
   * only on a login or a person's start, as before. `launchId`: the agent's
   * launch at the release, trace only.
   */
  | { type: "agent:credential:restored"; agentId: string; reason: CredentialInvalidReason; releaseCause: CredentialRestoredReleaseCause; launchId?: string }
  | { type: "agent:delivery:transition"; agentId: string; stage: MentionDeliveryTransitionStage; outcome: "accepted" | "coalesced"; mentionDelivery: MentionDeliveryIdentitySnapshot; traceparent?: string }
  | { type: "agent:delivery:terminal_error"; agentId: string; code: MentionDeliveryTerminalErrorCode; mentionDelivery: MentionDeliveryIdentitySnapshot; traceparent?: string }
  /**
   * The daemon received an `agent:deliver` for an agent that has no running
   * process and no cached idle/restart config (task #1113). It cannot wake the
   * agent itself; the Server owns the config and must fall back to an
   * `agent:start` that carries this message. Keyed like the delivery ack
   * (deliveryId, else agentId+seq) so duplicates are idempotent.
   */
  | { type: "agent:delivery:rejected"; agentId: string; seq: number; deliveryId?: string; reason: AgentDeliveryRejectedReason; mentionDelivery?: MentionDeliveryIdentitySnapshot; traceparent?: string }
  /**
   * The daemon began (`held`) or ended (`released`) holding the agent's
   * deliveries, for `reason` (the values of `deliveryHold.reason`).
   * `untilMs`: when a provider-limit wait ends, if known. `nextTrialAtMs`:
   * when the daemon next tries a held delivery, if it does: the server then
   * sends it the oldest held delivery as the trial. `releaseCause`
   * (#proj-runtime:#106, `released` only): why the hold ended; only
   * `ledger` and `trial_passed` are evidence the agent can reply again.
   * An older server ignores the type. See docs/contracts/agent-delivery-hold.md.
   */
  | { type: "agent:delivery:hold"; agentId: string; launchId?: string; state: AgentDeliveryHoldState; reason: DeliveryHoldReason; untilMs?: number; nextTrialAtMs?: number; releaseCause?: AgentDeliveryHoldReleaseCause }
  /**
   * The daemon holds this delivery (keyed like the ack: deliveryId, else
   * agentId+seq) and has not handed it to the runtime yet (the agent is in a
   * turn). Sent when it arrives and again every AGENT_DELIVERY_PENDING_RENEW_MS
   * while it waits; the ack follows once the runtime takes it. Only from a
   * DAEMON_CAPABILITY_DELIVER_ACK_ON_TAKE_V1 daemon, to a server advertising
   * SERVER_CAPABILITY_DELIVERY_HOLD_V1; an older server ignores the type.
   */
  | { type: "agent:delivery:pending"; agentId: string; seq: number; deliveryId?: string; traceparent?: string }
  | { type: "agent:workspace:file_tree"; agentId: string; files: FileNode[]; dirPath?: string; includeHidden?: boolean }
  | { type: "agent:workspace:file_content"; agentId: string; requestId: string; content: string | null; binary: boolean; size?: number; mimeType?: string; encoding?: "utf-8" | "base64" }
  /**
   * `builtin` (additive): skills the runtime itself ships (Claude's bundled,
   * Codex's system scope), read through OAR's skills inventory. Absent from
   * older daemons and when the daemon fell back to its folder scan.
   */
  | {
      type: "agent:skills:list_result"; agentId: string; requestId?: string; global: SkillInfo[]; workspace: SkillInfo[]; builtin?: SkillInfo[];
      /**
       * OAR could not read the runtime's skills (the lists are empty): a short
       * code saying why (`deadline`, `unsupported:<code>`, ...). The server
       * answers it as unavailable, so the web offers Retry. An older server
       * ignores it and shows the empty lists.
       */
      unavailable?: { reason: string };
    }
  | { type: "agent:diagnostic:session_transcript_result"; agentId: string; requestId: string; runtime: string; sessionId: string; reachable: boolean; path: string | null; fallbackReason?: string; transcript: string | null; sizeBytes: number; truncated: boolean; redacted: boolean; tier: string; error?: string }
  | {
      type: "agent:diagnostic:feedback_transcript_result"; agentId: string; feedbackReportId: string; requestId: string; traceBundleId?: string; reachable: boolean; fallbackReason?: string; error?: string; transcriptWindow?: FeedbackTranscriptWindow; machineLogTail?: FeedbackMachineLogTailOutcome; machineEvidence?: FeedbackMachineEvidenceOutcome;
      /**
       * #132; additive, absent from older daemons. Present only when the
       * bundle had already finished (typically a quick refusal) when the
       * transcript was ready: the transcript result never waits for it. The
       * final outcome always comes in `agent:diagnostic:feedback_diagnostics_bundle_result`.
       */
      diagnosticsBundle?: FeedbackDiagnosticsBundleOutcome;
      // task #1228 ① (additive; absent from older daemons, ignored by older servers).
      outcomeVersion?: 1;
      lookup?: FeedbackTranscriptLookupOutcome;
      upload?: FeedbackTranscriptUploadOutcome;
      outcomeObject?: FeedbackTranscriptOutcomeObjectPlan;
    }
  /**
   * #132: the diagnostics bundle's FINAL outcome for one feedback transcript
   * request, sent exactly once after it finished (packing plus a 10 MiB upload
   * often outlasts the server's 30 s wait for the transcript result). Only
   * from daemons advertising DAEMON_CAPABILITY_FEEDBACK_DIAGNOSTICS_BUNDLE and
   * only for a request that carried `diagnosticsBundle`; older servers ignore
   * the type. Untrusted like every frame: read with readFeedbackDiagnosticsBundleOutcome.
   */
  | { type: "agent:diagnostic:feedback_diagnostics_bundle_result"; agentId: string; feedbackReportId: string; requestId: string; diagnosticsBundle: FeedbackDiagnosticsBundleOutcome }
  /** `requestId`: the request's, echoed; absent from daemons before it and on an answer to a request without one. */
  | { type: "machine:workspace:scan_result"; directories: WorkspaceDirectoryInfo[]; requestId?: string }
  | { type: "machine:workspace:delete_result"; directoryName: string; success: boolean }
  | {
      type: "machine:migration:source_workspace_archive_result";
      requestId: string;
      migrationId: string;
      agentId: string;
      // "source_absent": nothing of the agent is left on the source (added; older
      // servers treat any non-"error" outcome as success).
      outcome: "archived" | "already_archived" | "source_absent" | "error";
      /** Code-shaped failure cause when outcome is "error" (added; optional). */
      errorCode?: string;
    }
  | {
      type: "machine:runtime_models:result";
      requestId: string;
      /**
       * Typed source truth. New servers prefer this field; the legacy fields
       * below remain during the daemon/server rolling-upgrade window.
       */
      outcome?: RuntimeModelSourceOutcome;
      models?: RuntimeModelInfo[];
      default?: string;
      error?: string;
    }
  /**
   * Unsolicited: this machine's current model list for one runtime, with the
   * runtime's own display names. The server keeps one copy per (machine,
   * runtime) and every model-name surface reads it, so the runtime config
   * selector and the rest of the UI show the same name. Sent only for a live
   * detection result; replaces the previous copy whole.
   */
  | {
      /**
       * Proactive model-list report (task #700): the daemon reports each
       * runtime's model list so every display surface can read one shared
       * catalog instead of re-deriving names. Sent on connect (after
       * `ready`, per runtime in `ready.runtimes`) and again after a runtime
       * rescan; whole-list replacement per runtime. Only `live` detections
       * are sent — errors/unsupported keep the server's previous copy.
       */
      type: "machine:runtime_models:catalog";
      runtime: string;
      models: RuntimeModelCatalogEntry[];
      /**
       * The detection is the runtime's own word that it has no models now
       * (Pi after its last provider was signed out from the web): `models` is
       * then empty and replaces the server's copy with none. Only sent with
       * an empty list, and only after a sign-in change; a server that
       * predates it refuses the empty list and keeps its copy, as before.
       */
      authoritative?: true;
      /**
       * True when the daemon dropped valid entries past its per-frame cap.
       * A truncated list is used ONLY for display names, NEVER to infer that
       * an absent model is unsupported (#proj-runtime:#165).
       */
      truncated?: true;
    }
  /** task #17: each web-loginable runtime's auth status, sent unprompted after detection and after a login or logout. */
  | { type: "machine:runtime_auth:status"; report: RuntimeAuthStatusReport }
  | { type: "machine:runtime_auth:login:event"; loginId: RuntimeAuthLoginId; event: RuntimeAuthLoginEvent }
  | { type: "machine:runtime_auth:login:result"; loginId: RuntimeAuthLoginId; result: RuntimeAuthLoginResult }
  | { type: "machine:runtime_auth:logout:result"; requestId: string; result: RuntimeAuthLogoutResult }
  /** The outcome's kind and versions only: never the updater's output. */
  | { type: "machine:runtime:upgrade:result"; requestId: string; result: RuntimeUpgradeResult }
  /** The plan's display strings and source, for the person who asked only: never logged or traced. */
  | { type: "machine:runtime:install_plan:result"; requestId: string; result: RuntimeInstallPlan }
  /** The outcome's kind and version only: never the installer's output. */
  | { type: "machine:runtime:install:result"; requestId: string; result: RuntimeInstallResult }
  /** One of five kinds and a usage limit's end only: never an account or a credential. */
  | { type: "machine:runtime:preflight:result"; requestId: string; result: RuntimePreflightResult }
  | { type: "machine:runtime_auth:providers:result"; requestId: string; result: RuntimeAuthProvidersResult }
  | { type: "machine:runtime_auth:connect_provider:result"; requestId: string; result: RuntimeAuthProviderConnectResult }
  /**
   * Reconciler step 15: the runtime's machine-shared credential changed on
   * disk (a terminal sign-in) and a fresh status query read it signed in.
   * Sent only to a server with SERVER_CAPABILITY_RUNTIME_CREDENTIALS_CHANGED_V1.
   * The runtime only: never a path, a digest or an account.
   */
  | { type: "machine:runtime_credentials:changed"; runtime: RuntimeAuthRuntime }
  /**
   * #proj-raft-computer:#68: the facts only the daemon observes (its
   * logins), a full snapshot (`RuntimeReadinessReport`), on change and on
   * connect. Sent only to a server with SERVER_CAPABILITY_RUNTIME_READINESS_V1;
   * read with `parseRuntimeReadinessReport` (unknown codes kept with their
   * behaviour; an unreadable fact dropped, not the frame).
   */
  | ({ type: "machine:runtime_readiness" } & RuntimeReadinessReport)
  /** Closed, sanitized payload; provider credentials/raw responses never cross this boundary. */
  | {
      type: "machine:runtime_account_usage:snapshot";
      requestId?: string;
      snapshot: RuntimeAccountUsageSnapshot;
    }
  /**
   * How a limit-reset redeem ended, with the usage read the Computer ran right
   * after it (absent when that read could not be taken). The server writes the
   * snapshot to the usage cache like any other before answering the person.
   */
  | {
      type: "machine:runtime_account_usage:limit_reset:result";
      requestId: string;
      result: RuntimeLimitResetResult;
      snapshot?: RuntimeAccountUsageSnapshot;
    }
  /** How a `machine:runtime_account_usage:limit_resets:read` ended. */
  | {
      type: "machine:runtime_account_usage:limit_resets:read:result";
      requestId: string;
      result: RuntimeLimitResetsReadResult;
    }
  /**
   * Space on the disk holding agent data, sent on connect and hourly. Servers
   * that predate it ignore the unknown type.
   */
  | { type: "machine:disk_status"; availableBytes: number; totalBytes: number }
  /**
   * Every `raft proc` job the daemon knows, of every agent it runs (never a
   * command line, argument, directory, environment or log path; strict
   * schema `procJobsSnapshotSchema`). Sent on connect, ~2 s after a job
   * starts, exits or is stopped, and every 5 minutes. Servers that predate
   * it ignore the unknown type.
   */
  | { type: "machine:proc_jobs:snapshot"; snapshot: ProcJobsSnapshot }
  /**
   * Worker v1: every live Worker of every agent the daemon runs (never a
   * brief, a directory, a pid or a message; strict schema
   * `workersSnapshotSchema`; in privacy mode no rule, progress line or task
   * title). Sent on connect, within ~2 s of a change, every 15 s while any
   * Worker lives, else every 5 minutes (docs/contracts/worker-snapshot.md).
   * Servers that predate it ignore the unknown type.
   */
  | { type: "machine:workers:snapshot"; snapshot: import("./workersSnapshot").WorkersSnapshotWire }
  /**
   * Worker v1 observability (docs/contracts/worker-events.md): Workers'
   * timeline events, numbered per launch, at most 200 per frame (each strict
   * `workerEventSchema`). Sent only to a server with
   * SERVER_CAPABILITY_WORKER_EVENTS_V1, again until acked.
   */
  | { type: "agent:worker:events"; frame: import("./workerEvents").WorkerEventsFrame }
  /**
   * An agent's latest screen (docs/contracts/agent-screen.md): a Bottega
   * agent's windows, each with its lines, within AGENT_SCREEN_MAX_BYTES,
   * the latest of a burst only, at most one per agent every 10 s. Sent only
   * to a server with SERVER_CAPABILITY_AGENT_SCREEN_V2 and only while
   * `AgentConfig.bottegaScreen` is on; never logged or traced (only its size).
   */
  | import("./agentScreen").AgentScreenMachineMessage
  /**
   * "On this computer" checks (docs/contracts/computer-checks.md): one
   * round, only the checks this server enabled (`computer:checks:config`),
   * the owner's local switch applied. Sent only after a refresh from a
   * server that sent a config. Untrusted on the server: re-read with
   * `parseComputerChecksReport` and scrubbed before it is kept.
   */
  | { type: "computer:checks:report"; report: ComputerChecksReport }
  /**
   * The machine's memory (Linux: MemAvailable), sent on connect and every
   * 5 minutes. Servers that predate it ignore the unknown type.
   */
  | { type: "machine:memory_status"; availableBytes: number; totalBytes: number }
  /**
   * #proj-raft-computer task #34: `ready.installerRepairHint` changed while the
   * connection stayed up (re-read every 5 minutes and after a failed web
   * upgrade); null = nothing to hint any more. Servers that predate it ignore the
   * unknown type and keep the value from `ready`.
   */
  | { type: "machine:installer_repair_hint"; hint: ComputerInstallerRepairHint | null }
  /**
   * Best-effort graceful shutdown notice sent immediately before the daemon
   * closes its WebSocket. The server uses it to distinguish an intentional
   * Computer/daemon stop from an unplanned transport disconnect.
   */
  | { type: "machine:shutdown"; reason: MachineShutdownReason; lifecycleAcks?: ComputerLifecycleExecutionAck[] }
  | ServerBoundDueReceiptMessage
  | { type: "reminder.snapshot.request"; agentId: string }
  /** Request Server→Computer refill of typed app config envelopes for one agent. */
  | { type: "app_config.snapshot.request"; agentId: string }
  /** Ask for the Server's current flag-derived agent config fields: see `./featuresChanged`. */
  | import("./featuresChanged").ServerFeaturesRequestMessage
  /** A scope attestation over the socket, after ready only: see `./machineScopeAttestation`. Additive. */
  | import("./machineScopeAttestation").MachineScopeAttestationRequestMessage
  /** View Context: whether a context view is possible for one agent on this Computer. See `./agentContextView`. Additive. */
  | import("./agentContextView").AgentContextViewAvailabilityMessage
  | { type: "ping" }
  | { type: "pong" }
  /**
   * Terminal completion of a remote machine-wide Computer restart. The old
   * generation persists the request before exiting; the newly ready origin
   * runner emits this receipt after reconnect.
   */
  | { type: "computer:restart:done"; requestId: string; ok: boolean; error?: string }
  /**
   * task #917: terminal outcome of a remote `computer:upgrade` request that
   * never reached the installer. `ok: false` carries the refusal (an external
   * supervisor that cannot be upgraded in place, a busy service, an
   * unreachable IPC seam) so the server settles the request at once instead
   * of waiting out its deadline; the same receipt is also written to disk and
   * relayed on the next `ready`. Older servers ignore the type.
   */
  | { type: "computer:upgrade:done"; requestId: string; ok: boolean; reason?: string; code?: string; /** ComputerUpgradeInstallerReport: the installer receipt's outcome and fixed codes, when the failure is an installer receipt; absent on older Computers. Read through parseComputerUpgradeInstallerReport. */ installerOutcome?: ComputerUpgradeInstallerOutcome; installerCode?: string; installerDiagnosticCode?: string; /** #140, with `code: upgrade_already_running` (ComputerUpgradeAlreadyRunning): the request whose installer is already running on the machine. Read through parseComputerUpgradeAlreadyRunning; absent on older Computers, ignored by older Servers. */ runningRequestId?: string; runningTargetVersion?: string }
  /** Reconciler step 13: a drained web upgrade's progress (./computerUpgradeDrain). Sent only for a request that carried `drain`. */
  | import("./computerUpgradeDrain").ComputerUpgradeDrainingMessage
  | { type: "ready"; capabilities?: string[]; /** RFC 069 §8: this daemon process's generation. */ daemonInstanceId?: string; /** RFC 071 outbox: agents whose outcome storage is unreliable; `agent:runtime-outcome-v1` does not apply to them. */ runtimeOutcomeUnreliableAgents?: string[]; /** task #1268: omitted entirely while `runtimeDetection.status` is "pending" (a pending ready carries no inventory); otherwise this round's detected runtime ids. */ runtimes?: string[]; runtimeVersions?: Record<string, string>; /** #proj-runtime:#94: per-runtime capabilities reported by the Computer for each host route (`legacy` / `oar`) it can run on this machine/CLI version. Absent on older Computers (server falls back to the shared default table). */ runtimeCapabilities?: Record<string, ReportedRuntimeHostCapabilities>; /** task #1268: absent on daemons that detect synchronously before ready (= complete). */ runtimeDetection?: RuntimeDetectionReport; runningAgents: string[]; hostname?: string; os?: string; /** Set only on WSL (`os` still says `linux`); absent on older daemons and other hosts. */ osVariant?: "wsl1" | "wsl2"; /** Coarse kind of machine for the Computer icon, classified on the machine (the model it comes from is not sent); absent when unknown and on older daemons. */ deviceClass?: DeviceClass; /** Cloud / VM platform recognized on the machine; absent when not recognized and on older daemons. */ hostProvider?: HostProvider; /** OS name and version, e.g. "Ubuntu 26.04" (Linux `/etc/os-release`); absent when unknown and on older daemons. */ osRelease?: string; /** os-release `ID` ("ubuntu"), for a distribution icon; absent when unknown and on older daemons. */ osId?: string; /** os-release `ID_LIKE` ("rhel", "fedora"), fallback for the icon; absent when empty. */ osIdLike?: string[]; /** How the daemon itself runs (DAEMON_INSTALL_KINDS); absent when unknown and on older daemons. */ installKind?: DaemonInstallKind; /** COMPUTER_MIGRATED_FROM: on the first ready to each server after Raft Desktop moved this Computer from its embedded one; absent otherwise and on older daemons. */ migratedFrom?: ComputerMigratedFrom; /** Whether an executable `node` is on the daemon's PATH (no path is sent); absent on older daemons. */ nodeOnPath?: boolean; daemonVersion?: string; computerVersion?: string; migrationTransport?: AgentMigrationTransportReady; lifecycleAcks?: ComputerLifecycleExecutionAck[]; lastUpgradeReceipt?: ComputerLastUpgradeReceipt; /** #proj-raft-computer task #38: this machine's CURRENT `sk_machine_*` key was found in a legacy file inside an agent workspace (removed since), so an agent may have read it. Fingerprint = first 16 hex of sha256(key), never the key; the server keeps it only while it is still the stored key. Absent on older daemons and when nothing was found. */ legacyCredentialExposure?: LegacyCredentialExposureReport; /** #proj-raft-computer task #34: advisory, the installer state looks like it needs a repair run on the machine (COMPUTER_INSTALLER_REPAIR_HINT_REASONS); never blocks a web upgrade. Absent when there is nothing to hint and on older Computers. */ installerRepairHint?: ComputerInstallerRepairHint ; /** Explicit refusal of the transient scope a web upgrade's installer needs (ComputerUpgradeScopeUnavailable): the server refuses the web upgrade with `scope_unavailable` and the web hides Upgrade. Absent = allowed or unknown (and on older Computers); a later ready without it clears it. */ upgradeScope?: ComputerUpgradeScopeUnavailable; /** #wg-rbac:#27: with DAEMON_CAPABILITY_RUNNER_CREDENTIAL_RECONCILE_V1 (always then, possibly empty), the runner credential ids (`AgentConfig.agentCredentialId`) the daemon holds as it builds this frame; read it through `readyRunnerCredentialIds`. Absent on older daemons. */ runnerCredentialIds?: string[]; /** Reconciler step 11d: with DAEMON_CAPABILITY_AGENT_CONFIG_PUSH, the highest config revision the daemon applied (`agent:config` `revision` or `agent:start` `configRevision`) for each agent in `runningAgents` whose revision it knows; the server re-sends the agent's config when its own revision is newer (a push lost on the way). An agent without an entry is not compared. Absent on older daemons. */ runningAgentConfigRevisions?: Record<string, number> };

export type MachineShutdownReason =
  | "computer_stop"
  | "daemon_stop"
  | "unknown";

export interface AgentRuntimeContext {
  /** The agent process receiving this context. */
  agentId?: string | null;
  /** Server/org context this launch is serving. */
  serverId?: string | null;
  /** Server-side machine UUID that owns this launch. */
  machineId?: string | null;
  /** Human-readable machine name from Slock. */
  machineName?: string | null;
  /** Human-authored machine description from Slock, when set. */
  machineDescription?: string | null;
  /** Daemon-reported host name, when known. */
  machineHostname?: string | null;
  /** Daemon-reported OS/platform, when known. */
  machineOs?: string | null;
  /** Connected daemon version, when known. */
  daemonVersion?: string | null;
  /** Local workspace path for this agent process, filled by the daemon. */
  workspacePath?: string | null;
}


export type RuntimeId =
  | "builtin"
  | "claude"
  | "codex"
  | "grok"
  | "antigravity"
  | "kimi-sdk"
  | "kimi"
  | "copilot"
  | "cursor"
  | "gemini"
  | "opencode"
  | "pi"
  | "pi-sdk"
  | "qwen"
  | "qoder"
  | "dsh"
  | "bottega"
  | "muse"
  | "devin"
  | "minimax-code"
  | "external";

/**
 * Claude Code runtime provider config.
 *
 * `apiKey` is intentionally still a plaintext persisted field in the current
 * runtime-config capability. This is a known gap, not a managed-secret or
 * SecretRef contract.
 */
export type ClaudeRuntimeProviderConfig = // Runtime-scoped; provider kinds from other runtime arms fail closed.
  | { kind: "default" }
  | { kind: "custom"; apiUrl: string; apiKey: string; authType?: ClaudeCustomProviderAuthType };


/**
 * Pi runtime provider config.
 *
 * `apiKey` is intentionally still a plaintext persisted field in the current
 * runtime-config capability. This is a known gap, not a managed-secret or
 * SecretRef contract.
 */
export type PiRuntimeProviderConfig = // Runtime-scoped; provider kinds from other runtime arms fail closed.
  | { kind: "default" }
  // Pi runtime built-in provider with a web-supplied API key. Maps to the
  // env var that the Pi SDK reads for that provider (see
  // PI_BUILTIN_PROVIDER_ENV_KEYS) so no auth.json mutation is needed.
  | { kind: "pi-builtin"; providerId: string; apiKey: string };

/**
 * Built-in / Quick Start provider config.
 *
 * `apiKey` is intentionally still a plaintext persisted field in the current
 * runtime-config capability. This is a known gap, not a managed-secret,
 * secret-store, or SecretRef contract.
 */
export type BuiltInRuntimeProviderConfig =
  | {
      /** Server-managed credential reference; contains no provider secret. */
      kind: "connection";
      connectionId: string;
    }
  | {
      kind: "preset";
      providerId: BuiltInRuntimeProviderId;
      apiKey: string;
    }
  | {
      kind: "gateway";
      providerId: BuiltInRuntimeGatewayProviderId;
      baseUrl: string;
      apiKey: string;
      /**
       * Operator-declared capability for a custom gateway model. Omission is
       * migration-compatible and has the same conservative meaning as false.
       */
      supportsImageInput?: boolean;
    };

// Built-in provider env keys and Pi generated model tables live in ./runtimeConfigEngine.

export type RuntimeModelConfig =
  | { kind: "preset"; id: string }
  | {
      kind: "custom";
      name: string;
      /**
       * #proj-runtime:#50: operator-declared limits for a Built-in custom
       * gateway model, in tokens. Set: the daemon registers the model with it
       * (source `agent_config`) instead of a catalog value or Raft's default.
       * Absent: as before. Only the `builtin` runtime accepts them.
       */
      contextWindow?: number;
      maxOutputTokens?: number;
    };


export type RuntimeModeConfig =
  | { kind: "default" }
  | {
      kind: "fast";
      /**
       * #wg-runtime-form:#27: the fast tier when the model lists more than one
       * (Codex `ultrafast`), as the runtime names it. Absent: the runtime's
       * primary fast tier (Codex `priority`). Codex only. An older Computer's
       * lenient hydration drops it and launches the primary tier.
       */
      serviceTier?: string;
    };

interface RuntimeConfigBase { // Persisted source fields; launch/env mirrors are derived, not parsed back.
  version: typeof RUNTIME_CONFIG_VERSION;
  model: RuntimeModelConfig;
  mode: RuntimeModeConfig;
  reasoningEffort?: RuntimeReasoningEffort | null;
  envVars?: Record<string, string> | null;
}

export type ClaudeRuntimeConfig = RuntimeConfigBase & {
  runtime: "claude";
  provider?: ClaudeRuntimeProviderConfig;
  command?: string | null;
};

export type PiRuntimeConfig = RuntimeConfigBase & {
  runtime: "pi" | "pi-sdk";
  provider?: PiRuntimeProviderConfig;
  command?: never;
};

export type BuiltInRuntimeConfig = RuntimeConfigBase & {
  runtime: "builtin";
  provider: BuiltInRuntimeProviderConfig;
  hostUserState: "forbidden";
  /** Opt in to extensions installed in the host Pi agent directory. */
  loadLocalPlugins?: boolean;
  command?: never;
};

/**
 * How a Codex agent runs (task #113). Absent: All Access, the default
 * (`sandbox_mode = "danger-full-access"`, approvals never). `auto`: Codex's own
 * `workspace-write` sandbox, approvals never, network on. `inherit`: Raft sets
 * no sandbox/approval override, so Codex follows the config.toml in the agent's
 * effective CODEX_HOME. No value is stored for All Access. Only the `codex`
 * runtime accepts it; a Computer must advertise
 * DAEMON_CAPABILITY_CODEX_ACCESS_V1 before the Server stores or starts it.
 */
// CODEX_ACCESS_VALUES / isCodexAccess / runtimeConfigCodexAccess: runtimeConfigPrimitives.ts.
export type CodexRuntimeConfig = RuntimeConfigBase & {
  runtime: "codex";
  provider?: never;
  command?: never;
  /** Task #113: absent is All Access. */
  codexAccess?: CodexAccess;
};

/**
 * Bottega on OAR (#oar-raft:#79) takes the Built-in runtime's provider
 * configuration: a preset provider and its key, or a gateway (base URL and
 * key). The daemon hands it to bottega in a per-agent BOTTEGA_HOME and the
 * child's environment only (agentHost/bottegaProviderHome.ts). Absent: an
 * agent saved before bottega took one; bottega then reads its keys from the
 * computer's own bottega configuration, as it did.
 *
 * `apiKey` is a plaintext persisted field, as on Built-in.
 */
export type BottegaRuntimeProviderConfig = Exclude<BuiltInRuntimeProviderConfig, { kind: "connection" }>;

export type BottegaRuntimeConfig = RuntimeConfigBase & {
  runtime: "bottega";
  provider?: BottegaRuntimeProviderConfig;
  command?: never;
  /**
   * The context size in tokens the agent works within (bottega
   * `defaults.context`; isBottegaContext). Absent leaves it to bottega.
   */
  context?: number;
};

export type ProviderlessRuntimeId = Exclude<RuntimeId, "builtin" | "claude" | "pi" | "pi-sdk" | "codex" | "bottega">; // Providerless in v1.

export type ProviderlessRuntimeConfig = RuntimeConfigBase & {
  runtime: ProviderlessRuntimeId;
  provider?: never; // Reject accidental provider payloads instead of silently ignoring them.
  command?: never;
};

export type RuntimeConfig = // Persisted source of truth; validate before deriving LaunchPlan/env.
  | BuiltInRuntimeConfig
  | ClaudeRuntimeConfig
  | PiRuntimeConfig
  | CodexRuntimeConfig
  | BottegaRuntimeConfig
  | ProviderlessRuntimeConfig;

export interface AgentConfig {
  name: string;
  displayName: string | null;
  description: string | null;
  model: string;
  runtime: string;
  runtimeConfig?: RuntimeConfig | null;
  /**
   * Pure non-transport metadata hints from the Server's Built-in catalog
   * (`contextWindow`, `maxTokens`, `reasoning`, `input`) used when a Computer's
   * bundled `pi-ai` runs an unlisted Built-in preset model optimistically
   * (#proj-runtime:#165). Transport (`api`, `baseUrl`, `headers`) always stays
   * local on the Computer.
   */
  builtinModelHint?: BuiltInModelHint | null;
  /**
   * task #1357 item 1: the server's revision of this config (`agent:start`
   * `configRevision`, `agent:config` `revision`), stamped by the daemon when
   * it takes the config so it travels with every copy of it; a Pi session
   * reports the revision of the config it was built from. Servers do not send
   * it; absent when the server named no revision.
   */
  configRevision?: number;
  /**
   * Reconciler step 11: an opaque fingerprint of the agent's managed MCP
   * servers as a launch configures them. A running session whose fingerprint
   * differs is restarted once idle; absent on either side (an older server)
   * compares as no change.
   */
  managedMcpFingerprint?: string | null;
  reasoningEffort: RuntimeReasoningEffort | null;
  executionMode?: "byoc" | "cloud" | string | null;
  /**
   * RFC 060: which daemon host runs this launch. Absent or null: the daemon's
   * own runtime driver. `"oar"`: the daemon's OAR host, where it can run the
   * launch (it falls back to the driver otherwise). Set by the server only for
   * a daemon that advertises `DAEMON_CAPABILITY_RUNTIME_HOST_OAR` and only
   * while the Server's flag for the agent's runtime is on; evaluated per
   * start, so a flag change takes effect at the next start.
   */
  runtimeHost?: "oar" | null;
  envVars: Record<string, string> | null;
  sessionId: string | null;
  serverUrl: string;
  authToken: string;
  /**
   * Optional per-agent `sk_agent_*` credential — the bearer for the
   * `/internal/agent-api/*` surface where the acting agent is read from the
   * credential row, not a `:id` path param.
   *
   * Authority is the shared credential RFC (post-split — see
   * `#wg-raft-computer:0de1186e` discussion; pre-split equivalent is the
   * §3 credential isolation + §5 auth axis sections of the Computer RFC
   * v8.3.x). This docstring intentionally avoids naming a specific RFC
   * filename so the runner credential code does not need to follow doc
   * renames; cross-refs land in the contract index (task #9 follow-up).
   *
   * Server session worker runner credential contract:
   *   - The daemon stores this value in process memory and exposes a local
   *     proxy affordance to the `slock` wrapper (see `prepareCliTransport`).
   *   - The raw key, or any file pointer to it, MUST NOT be present in the
   *     spawned runtime env, workspace files, or CLI args. The
   *     local `slock` wrapper points short-lived CLI subprocesses at a
   *     launch-scoped local proxy; same-uid shells are contained by proxy
   *     capability enforcement and launch cleanup, not by file permissions.
   *   - The Computer's own key never stands in for it, in a file, env var
   *     or wrapper the runtime can read. The daemon mints this key for every
   *     launch or fails the start (`runner_credential_mint_failed`).
   *   - The daemon host process itself MUST NOT outbound-call
   *     `/internal/agent-api/*` with this credential — only the spawned
   *     runner (via the `slock` CLI wrapper) can use the local proxy. This
   *     isolates the agent-self surface to the runner's process boundary.
   *
   * Servers do not send it: the Computer (sk_computer_*) mints one for each
   * launch before the runtime starts.
   */
  agentCredentialKey?: string | null;
  /**
   * Server-side credential row id for a managed-runner credential minted for
   * this launch. Present only for daemon-managed runner credentials so the
   * server session worker can revoke the row when the launch ends.
   */
  agentCredentialId?: string | null;
  /**
   * #wg-rbac:#27: ISO time `agentCredentialKey` stops authenticating, from the
   * mint response (null: never, a daemon that does not renew). Daemon-local:
   * servers do not send it. The daemon renews the key at its half-life
   * (runnerCredentialRenewal.ts); the config keeps the launch's first key and
   * id, and every use resolves the current one through the renewal lineage.
   */
  agentCredentialExpiresAt?: string | null;
  runtimeContext?: AgentRuntimeContext | null;
  /**
   * Spawn-time runtime-profile control. Server attaches this on
   * `agent:start` when the agent has a pending release notice that must be
   * surfaced before any inbox processing. Legacy migration controls may still
   * appear from older deployments, but runtime switches now reset the session
   * automatically; daemons acknowledge those legacy controls as no-ops instead
   * of surfacing them to the runtime — see
   * `agentRuntimeProfileService.getPendingRuntimeProfileControl()`.
   *
   * This is the spawn-time twin of the message-shaped runtime-profile
   * notification (the inbox path). Spawn-time can't deliver via stdin
   * because the agent process doesn't exist yet, so the control rides
   * along as a config field; once alive, the same control class is
   * delivered through the message pipeline (`agent:deliver` carrying
   * a `runtime_profile_*` message_id prefix) and wrapped by
   * `formatRuntimeProfileControlPrompt` instead.
   *
   * - `kind`    — `"daemon_release_notice"` for current deployments. `"migration"`
   *               is retained only as a legacy wire value; current daemons
   *               complete it without prompt/tool involvement.
   * - `key`     — opaque server-issued identifier. The daemon auto-acks on
   *               injection; agents never need to send it.
   * - `message` — fully rendered body the agent reads.
   */
  runtimeProfileControl?: {
    kind: AgentRuntimeProfilePendingKind;
    key: string;
    message: string;
  } | null;
  /**
   * RFC 070 constructed wake context (at-wake session recycling with a
   * constructed briefing, the cold-idle sweep, and the startup MEMORY.md
   * block). Formerly the server-evaluated `constructed_wake_context` feature
   * flag, retired on 2026-10-23.
   *
   * Always true from current servers; kept for older daemons; do not remove
   * until no supported daemon reads it. Older daemons treat absent or false as
   * off. Current daemons ignore the field: the behavior is always on, and the
   * local `RAFT_WAKE_RECYCLE=0` / `RAFT_STARTUP_MEMORY_BLOCK=0` env vars remain
   * the per-machine (or per-agent) off switches.
   */
  constructedWakeContext?: boolean;
  /**
   * The "Working through sub-agents" section of the standing prompt, which a
   * daemon driver that declares sub-agent support renders. Formerly the
   * server-evaluated `subagent_delegation_prompt` feature flag, retired on
   * 2026-11-24.
   *
   * Always true from current servers; kept for older daemons, which treat
   * absent or false as off; do not remove until no supported daemon reads it.
   * Current daemons ignore the field: the section is always on for a runtime
   * that can start sub-agents.
   */
  subagentDelegation?: boolean;
  /**
   * Server-evaluated `agent_context_view_v0` feature flag (View Context v0).
   * When true, a daemon that advertises the context-view capability keeps
   * the per-agent send index and captured requests and answers context view
   * requests. Absent or false means off: it stops writing and answering at
   * once, keeps what it wrote, and removes it only after 24 hours continuously
   * off (turning it back on within that time resumes). Older servers never send it.
   */
  agentContextView?: boolean;
  /**
   * RFC 081 inbox items are on: true wherever the deployment has a launch
   * time (`RAFT_INBOX_ITEMS_LAUNCH_AT`; the `agent_inbox_items_v0` flag is
   * retired). When true, the server lists inbox items (`inbox check` rows) and
   * answers `inbox read` / `inbox dismiss`, so the daemon's wake-up notice and
   * the system prompt may teach `raft inbox read --target <item>`. Absent or
   * false means off: keep teaching the conversation-only list. Older servers
   * never send it.
   */
  inboxItems?: boolean;
  /**
   * RFC 081: when inbox items launched on this deployment
   * (`RAFT_INBOX_ITEMS_LAUNCH_AT`), as an ISO 8601 time
   * (`Date.prototype.toISOString`). Present only when `inboxItems` is true,
   * absent (never null) otherwise; sent wherever `inboxItems` is
   * (`agent:start`, `server:features`). Reminders fired from this time on are
   * inbox items; older ones stay on the old path (D9, D16). App events may be
   * items from earlier (the server's RAFT_INBOX_ITEMS_APP_EVENTS_FROM): each
   * pushed one says so itself (`third_party_event.inbox_item_target`).
   * Older servers never send it; a reader that finds it absent or not a time
   * cannot tell pre- from post-launch fires.
   */
  inboxItemsLaunchAt?: string;
  /**
   * Server-evaluated `passive_ax` feature flag (RFC 072 §7, the passive AX
   * "peripheral vision": command-guidance holds and context-scoped thread
   * evidence). Absent or false means off; older servers never send it. The
   * daemon composes it with the local `RAFT_PASSIVE_AX=0` kill switch (which
   * cannot turn it on) and publishes the result in the context-generation
   * record the CLI reads; on the daemon's effective spawn config this field
   * already holds that composed value.
   */
  passiveAx?: boolean;
  /**
   * pi session rotation (pi#10642: pi keeps a session's compacted-away history
   * in memory). Formerly the server-evaluated `pi_session_rotation` feature
   * flag, retired on 2026-11-25.
   *
   * Always true from current servers; kept for older daemons, which treat
   * absent or false as off; do not remove until no supported daemon reads it.
   * Current daemons ignore the field: pi and Built-in runtimes rotate by
   * default, and `RAFT_PI_SESSION_ROTATION=0` stays a local off switch.
   */
  piSessionRotation?: boolean;
  /**
   * Wake recycle on the OAR host (#proj-runtime:#54, RFC 070 for the OAR
   * host). Formerly the server-evaluated `wake_recycle_oar` feature flag,
   * retired on 2026-11-27.
   *
   * Always true from current servers; kept for older daemons, which treat
   * absent or false as off; do not remove until no supported daemon reads it.
   * Current daemons ignore the field: the OAR host always reads summary resume
   * facts and stops cold idle sessions for supported runtimes whose OAR
   * installation declares `contextUsage.tokens`, and `RAFT_WAKE_RECYCLE=0`
   * stays a local off switch.
   */
  wakeRecycleOar?: boolean;
  /**
   * Wake recycle cache-tier gate (#proj-runtime:#54 phase 2, RFC 070).
   * Formerly the server-evaluated `wake_recycle_tier_gate` feature flag,
   * retired on 2026-11-25.
   *
   * Always true from current servers; kept for older daemons, which treat
   * absent or false as off; do not remove until no supported daemon reads it.
   * Current daemons ignore the field: wake recycle and the cold-idle stop
   * always gate on the cache tier the session last wrote (5-minute tier cold
   * after 12 minutes; 64k floor once past the hour). Sessions with no known
   * tier keep the 1-hour / 128k thresholds.
   */
  wakeRecycleTierGate?: boolean;
  /**
   * Server-evaluated `turn_end_compaction` feature flag (#proj-runtime:#54
   * phase 3). When true, an agent whose last model request carried more than
   * 250k tokens of context, on a model whose window is at least 400k, has its
   * runtime compact natively at a turn end with nothing running, held or
   * queued (Claude on the legacy host: `/compact`; Codex and Grok on the OAR
   * host: OAR `Session.compact()`). Absent or false means off; older servers
   * never send it and older daemons ignore it. Sent (here and in
   * `server:features`) only to a daemon that advertised
   * DAEMON_CAPABILITY_TURN_END_COMPACTION_V2 on its connection.
   */
  turnEndCompaction?: boolean;
  /**
   * Server-evaluated `silent_turn_end` feature flag (task #triage:#496). When
   * true, the OAR host ends a running turn that has produced no record for
   * 60 minutes with no tool open, no sub-agent or background task running,
   * nothing held and no delivery waiting, and shows the person why. Off, the
   * host only records that it would have ended it. Absent or false means off;
   * older servers never send it and older daemons ignore it.
   */
  silentTurnEnd?: boolean;
  /**
   * Server-evaluated `transient_failure_auto_rewake` feature flag (#triage:#744).
   * When true, both daemon hosts schedule at most one automatic re-wake with
   * backoff after a turn fails on a live session with zero output and zero tool
   * calls due to a strictly transient provider error. Absent or false means off;
   * older servers never send it and older daemons ignore it. Read live without
   * restarting the session.
   */
  transientFailureAutoRewake?: boolean;
  /**
   * Server-evaluated `failed_turn_notice` feature flag (#proj-runtime:#139).
   * When true (and the Computer advertised `DAEMON_CAPABILITY_FAILED_TURN_NOTICE`),
   * the daemon reports unrecovered failed turns via `agent:turn_failed` and
   * handles `agent:retry_turn`. Read live without restarting the session.
   */
  failedTurnNotice?: boolean;
  /**
   * Warm wake recycle (#proj-runtime:#54, RFC 070 §6.5). Always true from a
   * current server (the `wake_recycle_warm` flag is retired). When true, a
   * session whose last model request carried more than 250k tokens of
   * context, on a model whose window is at least 400k, is stopped at a clean
   * turn end with nothing running, held or queued (after
   * two quiet minutes; at once past 500k), and the next start gives it a
   * fresh session with a briefing whatever the gap. Only for runtimes whose
   * resume facts the daemon reads (Claude; Codex, Grok, OpenCode, Cursor, Qwen
   * and Pi on the OAR host; `antigravity` is
   * excluded from warm recycle while keeping cold wake recycle, #oar-raft:#58).
   * Absent or false means off; older servers never send it and older daemons
   * ignore it. Sent (here and in `server:features`) only to a daemon that
   * advertised DAEMON_CAPABILITY_WAKE_RECYCLE_WARM_V2 on its connection. The
   * daemon's local `RAFT_WAKE_RECYCLE=0` stays an off switch and cannot turn it
   * on.
   */
  wakeRecycleWarm?: boolean;
  /**
   * Server-evaluated `wake_recycle_activity_entry` feature flag (task
   * #triage:#657, RFC 070). When true, a start that retires the prior session
   * at a wake (cold or warm recycle) shows one `system` Activity Log entry at
   * the start of the turn the fresh session opens, saying the context was
   * rebuilt and whether the recycle was cold or warm. Changes nothing the
   * agent sees. Absent or false means off; older servers never send it and
   * older daemons ignore it.
   */
  wakeRecycleActivityEntry?: boolean;
  /**
   * Installed-app discovery catalog (task #319). The daemon renders these
   * entries into the agent's system prompt so the agent knows which apps
   * exist on this server and when to reach for them — before it has logged
   * in to any of them.
   *
   * Contract:
   *   - Server-scoped, not agent-scoped: `services` is identical for every
   *     agent on a server, so it rides `agent:start` config rather than
   *     being fetched per-agent (the host is forbidden from outbound-calling
   *     `/internal/agent-api/*` with `agentCredentialKey`).
   *   - Only enabled, user-managed apps are included, and only those with a
   *     non-empty `whenToUse` — an app with no hint contributes nothing to
   *     the prompt.
   *   - All three strings are already inert-rendered server-side; the
   *     daemon MUST NOT unescape or re-render reference tokens.
   *   - Snapshot semantics: the catalog reflects the moment of agent:start;
   *     apps installed/disabled mid-session appear on the NEXT launch. An
   *     agent needing a fresher view can run `raft integration list`.
   *   - Optional and absent on old servers; an absent or empty catalog
   *     degrades to the historical prompt (no apps section).
   */
  installedApps?: AgentInstalledAppCatalogEntry[] | null;
  /**
   * Server-evaluated `reminder_app` rollout flag. When true, the prompt's
   * Reminders section says reminders live in the Reminder app and teaches the
   * `raft reminder` commands, which call the app on such a server (the CLI
   * reads `features.reminderApp` from the agent context, and redoes a legacy
   * write the Server refuses with `reminders_moved_to_app` there). Absent or
   * false means off; older servers never send it, and older daemons ignore it
   * and learn of the move from that refusal.
   */
  reminderApp?: boolean;
  /**
   * Server-evaluated `vault_app` rollout flag. When true, the prompt's
   * Credential handling section tells the agent to request secrets through
   * the Vault app. Absent or false means off.
   */
  vaultApp?: boolean;
  /**
   * Task conversations (task v2). Always true from current Servers: task v2
   * is the only implementation. Kept for older Computers, whose prompt
   * teaches task conversations only when it is true; new code must not read
   * it (the prompt always teaches them).
   */
  taskConversations?: boolean;
  /**
   * Server-evaluated `dm_reply_placement_prompt` feature flag. When true, the
   * task-conversations Tasks section of the standing prompt adds the DM rule:
   * in a DM with one person, confirm and report on the DM's own timeline
   * rather than in a thread or the task's conversation. Prompt text only.
   * Absent or false means off; older servers
   * never send it and older daemons ignore it, so the prompt stays
   * byte-identical to the ungated one.
   */
  dmReplyPlacement?: boolean;
  /**
   * Server-evaluated `continuations_pilot_v0` flag. When true and the runtime is
   * in CONTINUATIONS_PILOT_RUNTIMES, the daemon adds its local
   * `answer_continuation` tool to the launch's managed MCP server and sets
   * RAFT_CONTINUATION_TOOL in the runtime's environment, so a paused command
   * names the tool. Read at each launch. Absent or false means off; older
   * servers never send it and older daemons ignore it.
   */
  continuationTool?: boolean;
  /**
   * Server-evaluated `agent_focus_v0` flag (Focus). When true, messages of a
   * conversation the agent keeps in focus arrive tagged
   * (`AgentMessage.focused`). Changes no running session, so a change needs
   * no restart. Absent or false means off; older servers never send it. Sent
   * (here and in `server:features`) only to a daemon that advertised
   * DAEMON_CAPABILITY_AGENT_FOCUS_V1 on its connection.
   */
  agentFocus?: boolean;
  /**
   * Server-evaluated `message_gen_ui_v0` flag (inline generative UI,
   * #proj-chat:#74). When true, the prompt's command list has the Inline
   * views entry (shared raftCliGuide.ts GEN_UI_COMMANDS_ENTRY): the agent may
   * attach a generated view to a message (`raft message send --ui`). Only the
   * instructions change, so a change restarts an idle agent's session onto
   * the new prompt. Absent or false means off; older servers never send it
   * and older daemons, whose CLI lacks `--ui`, ignore it.
   */
  genUi?: boolean;
  /**
   * Server-evaluated `inbox_notice_server_rows_v0` flag. When true, beside
   * `inboxItems` and on a Server that advertises
   * SERVER_CAPABILITY_INBOX_ROWS_V1, the daemon asks the Server for the
   * unread rows of the conversations a wake-up notice is about to list
   * (`POST /inbox/rows`) and prints the Server's numbers. Read at each
   * notice, so a change never restarts a session. Absent or false means off:
   * no request and today's notice; older servers never send it and older
   * daemons ignore it.
   */
  inboxNoticeServerRows?: boolean;
  /**
   * Server-evaluated `held_cut_preview_unseen_v0` flag. When true, a hold's
   * context counts as seen only for the rows its window shows whole: a row
   * whose preview was cut stays queued and reaches the model in full. Read at
   * each held response, so a change never restarts a session. Absent or
   * false means off: every held row counts as seen; older servers never send
   * it and older daemons ignore it.
   */
  heldCutPreviewUnseen?: boolean;
  /**
   * Server-evaluated `oar_task_write_freshness_v0` flag (#proj-raft-computer:#206):
   * the daemon's OAR host attests task writes (`seenFor` / `seenUpToSeq` /
   * `seenExactSeqs`, plus the 10-minute held-write span of #18989) and books
   * visible read/hold responses into its task-write freshness ledger. Read on
   * each proxy request/response, so a change never restarts a session. Absent
   * or false means off: OAR host forwards task writes without attestation, as
   * before; older servers never send it and older daemons ignore it.
   */
  oarTaskWriteFreshness?: boolean;
  /**
   * Server-evaluated `oar_antigravity_list_timeout_trial_v0` flag
   * (#proj-raft-computer:#151): the daemon's OAR host gives the treatment half
   * of Antigravity agents (by agent id) a 60 s per-page budget for the
   * pre-resume `session/list`, and records each Antigravity resume's cohort.
   * Read at each open, so a change never restarts a session. Absent or false
   * means off: no agent gets the budget and no cohort is recorded; older
   * servers never send it and older daemons ignore it.
   */
  oarAntigravityListTimeoutTrial?: boolean;
  /**
   * Server-evaluated `open_tool_cap_v1` flag (#proj-raft-computer:#183): a
   * turn whose open tool call has been silent for 3 hours while messages wait
   * is stopped (the turn, not the session), once, and the agent's next turn
   * says so. Read at each health check, so a change never restarts a
   * session. Absent or false means off: an open tool holds the turn as
   * before; older servers never send it and older daemons ignore it.
   */
  openToolCap?: boolean;
  /**
   * Server-evaluated `worker_v1` flag: the daemon may start Workers (long-
   * running runtime processes a parent agent delegates one conversation to,
   * on its Computer). Off or absent: it refuses to start one. Older servers
   * never send it and older daemons ignore it.
   */
  workerV1?: boolean;
  /**
   * Server-evaluated `agent_runtime_oar_bottega` flag, for the agent page's
   * Screen view (docs/contracts/agent-screen.md): the daemon sends a Bottega
   * agent's screen (`agent:screen`) only while it is on. Read at each send,
   * so a change never restarts a session. Older servers never send it and
   * older daemons ignore it.
   */
  bottegaScreen?: boolean;
  /**
   * Worker v1 step 2, per (Server, Computer): the runtimes other than the
   * agent's own that its Workers here may run on (`WorkerRuntimesFeature`,
   * featuresChanged.ts), sent beside `workerV1`. Absent (an older Server, or
   * a bad value): its Workers run only on its own runtime. Read only when a
   * Worker starts or is listed: a change never restarts the agent. Older
   * daemons ignore it.
   */
  workerRuntimes?: import("./featuresChanged").WorkerRuntimesFeature;
  /**
   * The ids of the first-party apps (the Server's app registry, such as
   * `artifacts`) whose feature flag is on for this Server, in registry order.
   * The prompt adds each known app's command-list entry, in the guide's own
   * order; unknown ids are skipped. Sent by current Servers on every start,
   * empty when none is on; absent on older Servers, which renders the
   * historical text. The Reminder and Vault apps are installed integrations,
   * not first-party apps: `reminderApp` and `vaultApp` keep covering them.
   */
  enabledApps?: string[];
  /**
   * How close the agent's workspace is to a migration's size limits: the
   * limits, the last measurement (from the last successful move, or a newer
   * size failure) and that failure's largest paths. The daemon's idle
   * cleaner uses it to remind the agent to keep `.raftbackupignore` current.
   * Sent on every start (and config push) by current Servers; absent when
   * the Server could not read it, and on older Servers. Not part of the
   * runtime spec, so a change never restarts the agent; older daemons ignore it.
   */
  migrationReadiness?: import("./agentMigration").AgentMigrationReadiness;
}

/** One entry of {@link AgentConfig.installedApps} — the prompt-facing
 * app directory. `whenToUse` is always non-empty here (server filters). */
export interface AgentInstalledAppCatalogEntry {
  name: string;
  description: string | null;
  whenToUse: string;
  /** `raft integration invoke --service <id>` id (the app's client id). Absent on older servers. */
  service?: string;
}

export type ProfileVisibilityMembershipStatus = "active" | "left" | "removed";

export interface ProfileCreatedAgentSummary {
  id: string;
  name: string;
  displayName: string | null;
  avatarUrl: string | null;
  runtime: string;
  external?: boolean;
  status: AgentStatus;
}

export type ProfileCreatorSummary =
  | {
      type: "human";
      id: string;
      name: string;
      displayName: string | null;
      avatarUrl: string | null;
      /** @deprecated Always ""; kept for older clients (see DEPRECATED_GRAVATAR_HASH). */
      gravatarHash: string;
    }
  | {
      type: "agent";
      id: string;
      name: string;
      displayName: string | null;
      avatarUrl: string | null;
      deletedAt: string | null;
    };

export interface HumanProfileView {
  kind: "human";
  id: string;
  isSelf: boolean;
  name: string;
  displayName: string | null;
  description: string | null;
  avatarUrl: string | null;
  email: string | null;
  role: "owner" | "admin" | "member" | "guest" | null;
  joinedAt: string | null;
  membershipStatus: ProfileVisibilityMembershipStatus;
  createdAgents: ProfileCreatedAgentSummary[];
}

export interface AgentProfileView {
  kind: "agent";
  id: string;
  isSelf: boolean;
  name: string;
  displayName: string | null;
  description: string | null;
  avatarUrl: string | null;
  status: AgentStatus;
  serverRole: "owner" | "admin" | "member" | null;
  runtime: string;
  external?: boolean;
  model: string;
  runtimeConfig?: RuntimeConfig | null;
  lastRuntimeError?: AgentRuntimeErrorState | null;
  reasoningEffort: ReasoningEffort | null;
  executionMode: "byoc" | "cloud" | string | null;
  computerId: string | null;
  computerName: string | null;
  computerHostname: string | null;
  daemonVersion: string | null;
  creator: ProfileCreatorSummary | null;
  createdAgents: ProfileCreatedAgentSummary[];
  createdAt: string;
  deletedAt: string | null;
  /** profileUpdate only, after a new description: its links some of its readers can't open (the save stands). */
  warnings?: DescriptionLinkWarning[];
}

export type ProfileView = HumanProfileView | AgentProfileView;

export interface FileNode {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  modifiedAt: string;
  isHidden?: boolean;
  /**
   * A symbolic link. The workspace viewer never follows one: it is listed
   * with `isDirectory: false` and `size: 0`, its target is never sent, and
   * reading it answers like a missing file. Older clients that ignore this
   * flag show it as a file that fails to open.
   */
  isSymlink?: boolean;
  children?: FileNode[];
}

/** Summary info for a single agent workspace directory on a machine */
export interface WorkspaceDirectoryInfo {
  /** Directory name (= agentId UUID) */
  directoryName: string;
  /** Total size in bytes of all files */
  totalSizeBytes: number;
  /** Most recent modification time */
  lastModified: string;
  /** Number of top-level files */
  fileCount: number;
  /**
   * Where the workspace is on the machine, `~`-relative when under the user's
   * home (e.g. `~/.raft/agents/<id>/`). Absent from daemons before 1.0.46,
   * which only ever used `~/.slock/agents/`.
   */
  displayPath?: string;
  /**
   * The scan stopped before counting all of it (its file cap or time
   * budget): size and file count are lower bounds. Absent when complete, and
   * from daemons before the bounded scan (#triage:#592).
   */
  partial?: boolean;
}

/** A Claude Code skill (slash command) from SKILL.md */
export interface SkillInfo {
  /** Skill directory name */
  name: string;
  /** Display name from SKILL.md frontmatter */
  displayName: string;
  /** Description from SKILL.md frontmatter */
  description: string;
  /** True only when the runtime confirms the skill runs as a `/name` command; false is "no" or "unknown" (display only: the /name badge). */
  userInvocable: boolean;
  /** Source directory path where this skill was found */
  sourcePath?: string;
}

// Agent activity states. Single source of truth: the literal tuple derives the
// type, the runtime guard, and the legacy VALID_ACTIVITIES set, so they can
// never drift apart.
export const AGENT_ACTIVITIES = ["online", "thinking", "working", "error", "offline"] as const;
export type AgentActivity = (typeof AGENT_ACTIVITIES)[number];
export type AgentActivityKind = AgentActivity;
export const isAgentActivity = makeIsMember(AGENT_ACTIVITIES);
export const isAgentActivityKind = isAgentActivity;

export const AGENT_ACTIVITY_DETAIL_KINDS = [
  "none",
  "message_received",
  "freshness_hold",
  "starting",
  "runtime_starting",
  "idle",
  "running_command",
  "checking_messages",
  "compacting_context",
  "compaction_finished",
  "compaction_stale",
  "reviewing_changes",
  "review_finished",
  "review_stale",
  "runtime_reconnecting",
  "runtime_error",
  "runtime_crashed",
  /** task #1346: known Claude root/sudo startup refusal; crash semantics. */
  "claude_root_privileges",
  "runtime_unavailable",
  "runtime_stalled",
  /**
   * task #1116 — the daemon wrote stdin deliveries to a live process and no
   * model-driven runtime event followed for a whole episode (see
   * DeliveryConsumptionActivityDiagnostic). Observation only.
   */
  "delivery_unconsumed",
  /**
   * task #1119 — the server paused automatic wakes for this agent after
   * consecutive early exits (see WakeCrashLoopActivityDiagnostic). Only a
   * human start lifts it.
   */
  "wake_crash_loop_blocked",
  /**
   * RFC 071 §9 — the server's terminal-failure breaker stopped automatic
   * wakes for this agent: paused until a time after repeated terminal runtime
   * failures, or a manual start is needed. The server-authored detail says
   * which. A manual start lifts it.
   */
  "terminal_failure_paused",
  "stalled_recovery",
  "stopped",
  "ready",
  "runtime_interrupted",
  "machine_disconnected",
  "computer_started",
  "computer_restarted",
  "computer_upgraded",
  "computer_operation_failed",
  "daemon_activity",
  "external_activity",
  "synthetic_repair",
  "slock_action",
  "system_message",
  // Generic structured runtime-progress heartbeat (Claude --include-partial-messages
  // stream events / system status) — a "working" liveness signal with no rendered
  // content. NOT a subagent. (APM 1.6 6a)
  "runtime_progress",
  // Passive provider HTTP observation; not model progress or lifecycle authority.
  "provider_request_status",
  // Strong daemon execution-boundary events. These are intentionally distinct
  // from heartbeat/display rows so the server reducer can derive live activity
  // and elapsed/error transitions without parsing text or trajectory entries.
  "model_request_started",
  "model_response_started",
  "tool_started",
  "tool_end",
  "thinking_started",
  "thinking_end",
  // A subagent (Claude `Agent` tool) lifecycle/activity row, marked from explicit
  // parent_tool_use_id / task-lifecycle lineage — never inferred from display text.
  // (APM 1.6 6b)
  "subagent_activity",
  "other",
] as const;
export type AgentActivityDetailKind = (typeof AGENT_ACTIVITY_DETAIL_KINDS)[number];
export const isAgentActivityDetailKind = makeIsMember(AGENT_ACTIVITY_DETAIL_KINDS);
export type AgentStatus = "active" | "inactive" | "stopped";
export interface AgentRuntimeErrorState {
  /**
   * #wg-rbac:#57: scrubbed and capped (boundedRuntimeErrorDetail) on every
   * outbound path. A viewer who is not the agent's manager reads the code's
   * fixed sentence or GENERIC_RUNTIME_ERROR_MESSAGE here, never the error.
   */
  message: string;
  /**
   * #wg-rbac:#57: the common-case code (RUNTIME_ERROR_CODES), set by the
   * server on every outbound projection for every viewer. Absent: no code
   * applies (or a stored row read without projection).
   */
  code?: import("./runtimeErrorVisibility").RuntimeErrorCode;
  at: string;
  launchId?: string | null;
  actionRequired: boolean;
  /** #688(c): typed diagnostic tuple durable with the crash state. Absent for
   * untyped/legacy error authority (stays null), present only when a valid typed
   * RuntimeErrorActivityDiagnostic carrier established the authority. */
  errorClass?: RuntimeErrorClass;
  errorReason?: RuntimeErrorReason;
  fingerprint?: string;
  reasonProvenance?: RuntimeErrorReasonProvenance;
  /**
   * #proj-raft-computer:#48: the typed carrier's `requiredAction`, kept so the
   * web can tell what the owner must do. Absent for errors that need no
   * action, errors stored before this field, and daemons older than it.
   */
  requiredAction?: RuntimeErrorRequiredAction;
  /**
   * task #1351: one stored occurrence of this error (server-generated uuid),
   * so a clear can name the exact error it judged (compare-and-clear).
   * Absent on records stored before it.
   */
  occurrenceId?: string;
  /**
   * task #1351: the daemon process and its per-agent sequence of the activity
   * frame that set this error; with `launchId`, the domain in which a later
   * frame's clientSeq proves it came after. Absent on older daemons/records.
   */
  daemonInstanceId?: string;
  clientSeq?: number;
  /**
   * task #1351: a launch the server armed for a start while this record was
   * stored, so after it. Bound to this record: any newer error replaces the
   * record without it.
   */
  recoveryLaunchId?: string;
  /**
   * Set when this record is a failed start (a `runtime_unavailable` frame
   * with its typed spawn-failure carrier), not an error of a running
   * runtime: the carrier's reason. `message` is then the start's own error
   * text (SpawnFailureActivityDiagnostic.message) or, from an older daemon,
   * the frame's fixed copy. Cleared by the agent's next successful start and
   * by a runtime or model change. Absent on every other record.
   */
  spawnFailureReason?: SpawnFailureReason;
}

export const VALID_ACTIVITIES = new Set<AgentActivityKind>(AGENT_ACTIVITIES);

// Runtime catalog (RuntimeInfo, RUNTIMES, display names, external runtime): its own
// dependency-light module so SDK bundles can render runtime labels without this index.
export * from "./runtimeCatalog";
export { RUNTIME_INSTALL_COMMANDS } from "./runtimeInstallCommands";
export * from "./runtimeSupportMatrix";

// ── Agent Trajectory ──

export * from "./externalAgentActivity";

export * from "./agentStatusStandard";

export type ExternalAgentActivityHookEventName =
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "PostToolBatch"
  | "UserPromptSubmit"
  | "Stop"
  | "SessionStart"
  | "SessionEnd"
  // A subagent of this agent started / finished; only with the `subagent` marker.
  | "SubagentStart"
  | "SubagentStop"
  | (string & {});

export interface ExternalAgentActivityEvent {
  schema?: typeof EXTERNAL_AGENT_ACTIVITY_EVENT_SCHEMA | string;
  eventId?: string;
  event_id?: string;
  sessionId?: string;
  session_id?: string;
  hookEventName?: ExternalAgentActivityHookEventName;
  hook_event_name?: ExternalAgentActivityHookEventName;
  toolName?: string;
  tool_name?: string;
  /**
   * raft-agent-status.v1 agent status after this event (`online` idle/ready,
   * `thinking`, `working`, `error`, `offline`). Legacy hook-outcome values
   * (`started`/`succeeded`/`failed`/`completed`) are accepted and ignored for
   * status. An event may carry `status` without `hookEventName`.
   */
  status?: RaftAgentStatus | (typeof EXTERNAL_AGENT_ACTIVITY_LEGACY_STATUS_VALUES)[number];
  /** Optional one-line human detail for `status` (at most 200 characters). */
  detail?: string;
  occurredAt?: string;
  occurred_at?: string;
  durationMs?: number;
  duration_ms?: number;
  /** Tool call id (Claude Code `tool_use_id`); recorded as `callId` on the tool rows. */
  toolUseId?: string;
  tool_use_id?: string;
  /** Exit code of a command the tool ran; independent of `ok`. */
  exitCode?: number;
  exit_code?: number;
  /**
   * The event belongs to a subagent of this agent, not to the agent itself
   * (same marker as `SubagentLineage`). Such events are recorded in the
   * activity log under the subagent and never change the agent's status or
   * end its turn. Ids and enums only.
   */
  subagent?: SubagentLineage["subagent"];
  /** Whether the tool call itself succeeded. `null` = unknown (no `ok` recorded); absent = inferred from the hook name. */
  ok?: boolean | null;
  errorClass?: string;
  error_class?: string;
  toolInput?: unknown;
  tool_input?: unknown;
  toolOutput?: unknown;
  tool_output?: unknown;
  toolInputTruncated?: boolean;
  tool_input_truncated?: boolean;
  toolOutputTruncated?: boolean;
  tool_output_truncated?: boolean;
  truncated?: boolean;
}

export interface ExternalAgentActivityDrainResponse {
  schema: typeof EXTERNAL_AGENT_ACTIVITY_DRAIN_SCHEMA;
  events: ExternalAgentActivityEvent[];
  dropped?: number;
}

export interface ExternalAgentActivityIngestRequest {
  schema: typeof EXTERNAL_AGENT_ACTIVITY_INGEST_SCHEMA;
  coreSessionId?: string;
  adapterInstance?: string;
  events: ExternalAgentActivityEvent[];
  dropped?: number;
  /**
   * The turn ended. `snapshotId`: from this turn's `inbox.list`; `outcome`:
   * `completed` only for a natural end (not interrupted, timed out or failed);
   * `shownUnreadTargets`: the listed targets the model was shown. On
   * `completed` the Server marks read the ones the agent owes nothing in, up to
   * the snapshot's seqs, never past what that snapshot recorded.
   */
  turnEnded?: ExternalAgentTurnEnded;
}

export interface ExternalAgentTurnEnded {
  snapshotId: string;
  outcome: AgentTurnEndedOutcome;
  shownUnreadTargets: string[];
}

export interface TrajectoryProducerLineage {
  /**
   * Optional producer-fact lineage for entries derived from an APM or lifecycle
   * decision. Consumers must treat this as a join key only, not user content.
   */
  producerFactId?: string;
}

/**
 * Structured subagent lineage carried by trajectory entries that belong to a
 * Claude subagent (the `Agent` tool). Presence of this marker is the ONLY signal
 * that an entry is subagent-scoped — subagent-ness must never be inferred from
 * display text (APM 1.6 6b). Every field is a closed id / bounded token, never
 * raw prompt or raw output (Q8/provenance discipline). Consumers group
 * lineage-bearing rows under a subagent; rows without this marker stay flat and
 * must never render an empty subagent card.
 */
export interface SubagentLineage {
  subagent?: {
    /** Outer `Agent` tool_use id that owns this subagent turn. */
    parentToolUseId?: string;
    /** Declared subagent role (e.g. "Explore"), a bounded label, never content. */
    subagentType?: string;
    /** Model reported in effect for this subagent (bounded id, omitted when unknown). */
    model?: string;
    /** Claude `system` task-lifecycle envelope id (task_started/task_progress/…). */
    taskId?: string;
    /**
     * Bounded lifecycle phase of the subagent, from the `system` envelope kind.
     * `ended`: the subagent finished (hosted agents' `send_to_agent`), with
     * `outcome` and `reportChars`.
     */
    phase?: SubagentPhase;
    /**
     * How the subagent finished: with `phase: "ended"`, and with a
     * `notification` that carries a terminal status (Claude and Codex
     * subagents, daemons from #proj-runtime:#41 on).
     */
    outcome?: SubagentOutcome;
    /** Only with `phase: "ended"`: length of the subagent's report in characters (JS string length; never the report). */
    reportChars?: number;
  };
}

export const SUBAGENT_PHASES = ["started", "progress", "notification", "active", "ended"] as const;
export type SubagentPhase = (typeof SUBAGENT_PHASES)[number];
/** `ceiling`: stopped by a limit (turns, time or budget), not by the subagent itself. */
export const SUBAGENT_OUTCOMES = ["done", "failed", "stopped", "ceiling"] as const;
export type SubagentOutcome = (typeof SUBAGENT_OUTCOMES)[number];

/** Bounded runtime facts; never provider text, summaries, or prompt contents. */
export interface RuntimeCompactionInterruption {
  outcome: "compaction_failed_or_exhausted" | "aborted" | "unknown";
  reason: "manual" | "threshold" | "overflow" | "unknown";
  failureReason?: "recovery_exhausted" | "input_too_large" | "compaction_failed" | "unknown";
  willRetry: boolean | "unknown";
  /** Safe diagnostic projected from this exact compaction_end event. */
  failureDiagnostic?: RuntimeErrorActivityDiagnostic;
}

/** A single entry in the agent's trajectory log — rich activity data from stream-json */
/**
 * What a runtime reported when one tool call finished, carried on the
 * "Tool finished" status entry (`detailKind: "tool_end"`). Every field is
 * optional: a runtime that does not report a value leaves it out, and it
 * reads as unknown, never as success.
 */
export type ExternalHookTurnBoundary = "turn_start" | "turn_end" | "session_end";

export interface ToolCallOutcome {
  /** The runtime's id for the call; the matching `tool_start` entry carries the same `callId`. */
  callId?: string;
  /**
   * Whether the tool call itself succeeded. A command that ran and exited
   * non-zero is still `ok: true`; see `exitCode`.
   */
  ok?: boolean;
  /** Time from the call's start to its end in ms, measured by the daemon or reported by the runtime. */
  durationMs?: number;
  /** Exit status of the command the tool ran, as reported. Independent of `ok`. */
  exitCode?: number;
}

export type TrajectoryEntry =
  | ({ kind: "thinking"; text: string } & TrajectoryProducerLineage & SubagentLineage)
  | ({ kind: "tool_start"; toolName: string; toolInput: string; callId?: string } & TrajectoryProducerLineage & SubagentLineage)
  | ({ kind: "text"; text: string } & TrajectoryProducerLineage & SubagentLineage)
  // Durable history of an agent-visible action performed through Slock itself
  // (send / claim / reminder / profile update, etc.). This is not a live-status
  // subtitle, and it must not carry agent-facing recovery instructions.
  | ({ kind: "slock_action"; title: string; text: string } & TrajectoryProducerLineage)
  // `deliveryHold`: the server's row for a delivery hold beginning or ending
  // (DeliveryHoldLogEvent); title and text are its English words for a reader
  // that does not know the field.
  | ({ kind: "system"; title: string; text: string; deliveryHold?: DeliveryHoldLogEvent } & TrajectoryProducerLineage & SubagentLineage)
  | ({ kind: "compaction_started" } & TrajectoryProducerLineage)
  | ({ kind: "compaction_finished" } & TrajectoryProducerLineage)
  | ({
      kind: "status";
      activity: AgentActivityKind;
      activityKind?: AgentActivityKind;
      detail: string;
      detailKind?: AgentActivityDetailKind;
      compaction?: RuntimeCompactionInterruption;
      tool?: ToolCallOutcome;
      /**
       * A hook turn boundary (UserPromptSubmit / Stop / SessionEnd) stored for
       * an agent that reports its own status, where the hook-derived status is
       * not the agent's state (task #17 turn summaries read it).
       */
      hookBoundary?: ExternalHookTurnBoundary;
      /**
       * On the "Message received" status that opens a daemon turn: the message
       * that woke the agent, as the turn's summary will carry it (task #17).
       * The server folds the running turn from these rows. The raw activity
       * log returns it as is, behind `canInspectAgentPrivateSurfaces`, like a
       * `turn_summary` entry's trigger; only the Activity overview checks the
       * viewer's channel access (`viewTurnSummaries`).
       */
      trigger?: ActivityTurnTrigger;
    } & TrajectoryProducerLineage & SubagentLineage)
  // One record per finished turn (task #17): see activityTurnSummary.ts. The
  // Activity overview reads only these; the other kinds are the raw log.
  | ({ kind: "turn_summary"; summary: ActivityTurnSummary } & TrajectoryProducerLineage);

/**
 * Daemon-to-server trajectory payload. Daemons emit the full trajectory union
 * defined below (not status-only); the optional `activity`/`activityKind` fields
 * on `status` exist solely for the one-version legacy ingest window and are
 * rewritten by the server before persistence or broadcast.
 */
export type DaemonTrajectoryEntry =
  | Exclude<TrajectoryEntry, { kind: "status" }>
  | ({
      kind: "status";
      activity?: AgentActivityKind;
      activityKind?: AgentActivityKind;
      detail: string;
      detailKind?: AgentActivityDetailKind;
      compaction?: RuntimeCompactionInterruption;
      tool?: ToolCallOutcome;
      trigger?: ActivityTurnTrigger;
    } & TrajectoryProducerLineage & SubagentLineage);

/** Normalize backend activity string to a valid frontend AgentActivity.
 *  Maps unknown values to sensible defaults. */
export function normalizeActivity(raw: string | undefined, dbStatus?: string): AgentActivityKind {
  if (isAgentActivity(raw)) return raw;
  // Fallback from DB status
  if (dbStatus === "active") return "working";
  return "offline";
}

export function normalizeActivityDetailKind(raw: string | undefined): AgentActivityDetailKind {
  return isAgentActivityDetailKind(raw) ? raw : "other";
}

// ── Runtimes ──


/**
 * External-agent presence: an external agent is online when its credential was
 * seen (any authenticated agent-API call, or an open wake-hint stream's
 * heartbeat) within this window; otherwise the UI shows "last active".
 */
export const EXTERNAL_AGENT_ONLINE_WINDOW_MS = 120_000;

/**
 * Server → web socket event (`agent:seen`), pushed to the agent's server room
 * when an external agent's credential-use timestamp is persisted, and to the
 * other servers' projection rooms of the active joint channels it is in.
 */
export interface AgentSeenEvent {
  agentId: string;
  /** ISO timestamp — same value `GET /agents` serves as `lastSeenAt`. */
  lastSeenAt: string;
}


export type RuntimeCapabilityStatus = "available" | "not_installed" | "update_required";
export type RuntimeAdmissionStatus = "available_for_new" | "grandfathered_current";
/**
 * `feature_flag_off`: an agent stays on a runtime this server no longer
 * admits for new agents because its flag is off (the OAR-only runtimes'
 * `agent_runtime_oar_<id>`, server runtimeAdmissionService.ts). Its earlier
 * source, the `grok_runtime_v0` gate, was retired on 2026-10-23.
 */
export type RuntimeAdmissionReason = "feature_flag_off" | "deprecated" | null;

/**
 * A context-specific server projection for choosing a runtime.
 *
 * Capability and admission intentionally stay orthogonal: a daemon may report
 * a runtime that rollout policy does not admit for new use, while an existing
 * agent may retain a grandfathered runtime only while its machine still
 * reports that capability.
 */
export interface RuntimeSelectionOption {
  runtimeId: string;
  capabilityStatus: RuntimeCapabilityStatus;
  admissionStatus: RuntimeAdmissionStatus;
  admissionReason: RuntimeAdmissionReason;
  current: boolean;
  availableForNew: boolean;
  manageableForCurrentAgent: boolean;
  canSelectInThisContext: boolean;
  /**
   * Presence opts this row into the versioned Create Agent form protocol.
   * Omission is the migration-safe legacy contract; clients must not infer a
   * form renderer from runtimeId.
   */
  formDefinitionRef?: RuntimeFormDefinitionRef;
  /**
   * Presence means the server serves this runtime's form on protocol v2
   * (GET .../runtime-forms/v2/:runtimeId; packages/runtime-form README,
   * "Protocol v2"). Independent of `formDefinitionRef`: a runtime may have a v2
   * form without any v1 definition, and v1 clients never see it. Additive;
   * clients that do not know it ignore it.
   */
  runtimeFormV2?: RuntimeFormV2Marker;
  /**
   * #proj-runtime:#94: resolved Raft capabilities for this runtime on this
   * Computer and server (`source: "machine" | "default"`). Opt-in via
   * `X-Raft-Client-Capabilities: runtime-options-capabilities@1` so released
   * mobile apps (1.12, 1.13) with strict decoders keep the pre-existing keys.
   */
  raftCapabilities?: ResolvedRuntimeRaftCapabilities;
}

export interface RuntimeFormV2Marker {
  protocolVersion: 2;
}

/**
 * Contract version of `GET /api/servers/:id/runtimes` (docs/contracts/server-runtime-catalog.md).
 * Additive only: it goes up when a field is added, never for a removal or a
 * rename. Clients ignore keys they do not know.
 */
export const SERVER_RUNTIME_CATALOG_VERSION = 2;

/** Where a catalog entry's `models` list stands against the Computer's own detection. */
export type ServerRuntimeCatalogModelsSource =
  /** The list is the runtime's closed source (STATIC_RUNTIME_MODEL_SOURCE_IDS). */
  | "static"
  /** The Computer's live detection decides; this list is the bundled fallback (may be empty). */
  | "fallback";

/**
 * One runtime this server offers, from the shared RUNTIMES catalog after the
 * server's runtime switches. Not machine-specific: whether a Computer can run
 * it stays in `.../machines/:machineId/runtime-options`.
 */
export interface ServerRuntimeCatalogEntry {
  id: string;
  displayName: string;
  abbreviation: string;
  /** CLI binary name detected on PATH; "" for in-process runtimes. */
  binary: string;
  supported: boolean;
  experimental: boolean;
  /** Hidden from new-agent selectors; listed so existing agents keep their name. */
  deprecated: boolean;
  /** Runs only on the Computer's OAR host. */
  oarOnly: boolean;
  models: RuntimeModelInfo[];
  modelsSource: ServerRuntimeCatalogModelsSource;
  /**
   * Every form a client may configure this runtime with; never empty. A client
   * offers the runtime only if it knows at least one entry, skips kinds it
   * does not know, and asks for an app update when it knows none. A new form
   * kind is a new entry, so an old client never mistakes it for another.
   */
  forms: ServerRuntimeCatalogForm[];
  /**
   * #proj-runtime:#94: server-default Raft capabilities resolved from this
   * server's route switches (`source: "default"`). Clients picking a specific
   * Computer prefer `option.raftCapabilities` from `/runtime-options`.
   */
  raftCapabilities?: ResolvedRuntimeRaftCapabilities;
}

export type ServerRuntimeCatalogForm =
  /** The generic create payload (runtime, model, env vars): every runtime without a v1 form. */
  | { kind: "generic" }
  /**
   * The frozen v1 form: `.../runtime-form-definitions/:runtimeId?schemaVersion=<schemaVersion>`.
   * Retired 2026-11-18: those routes answer 410 `runtime_form_v1_retired`.
   */
  | { kind: "v1"; schemaVersion: string }
  /**
   * The runtime-form endpoints (`.../runtime-forms/v2/:runtimeId`), serving v3
   * to clients advertising `runtime_form.v3`. Requests omitting `runtime_form.v3`
   * were retired 2026-12-02 and answer 410 `runtime_form_v2_retired`.
   */
  | { kind: "v2" };

export interface ServerRuntimeCatalog {
  catalogVersion: typeof SERVER_RUNTIME_CATALOG_VERSION;
  runtimes: ServerRuntimeCatalogEntry[];
}

export interface RuntimeFormDefinitionRef {
  protocolVersion: 1;
  runtimeId: string;
  schemaVersion: string;
}

export const KIMI_SDK_FORM_SCHEMA_VERSION = "kimi-sdk.create.v1";
export const KIMI_SDK_FORM_DEFINITION_REF = {
  protocolVersion: 1,
  runtimeId: "kimi-sdk",
  schemaVersion: KIMI_SDK_FORM_SCHEMA_VERSION,
} as const satisfies RuntimeFormDefinitionRef;

export type AgentCreateStringFieldSchema = {
  type: "string";
  title: string;
  minLength?: number;
  format?: "uri";
  writeOnly?: boolean;
};

export type AgentCreateStringMapFieldSchema = {
  type: "object";
  title: string;
  additionalProperties: { type: "string" };
};

export type AgentCreateBooleanFieldSchema = {
  type: "boolean";
  title: string;
};

/** The deliberately small JSON Schema subset supported by the Web renderer. */
export interface AgentCreateDataSchema {
  type: "object";
  additionalProperties: false;
  required: string[];
  properties: Record<string, AgentCreateStringFieldSchema | AgentCreateStringMapFieldSchema | AgentCreateBooleanFieldSchema>;
}

export interface AgentCreateUiSchema {
  order: string[];
  layout: { advanced: string[] };
  visibility: Array<{
    pointer: string;
    when: { pointer: string; in: string[] };
  }>;
  localization: Record<string, {
    label: string;
    hint?: string;
    placeholder?: string;
  }>;
}

export interface AgentCreateFormOption {
  value: string;
  label: string;
  providerKind?: "preset" | "gateway";
  /** Live, per-model runtime capabilities. Omitted means no effort picker. */
  supportedReasoningEfforts?: string[];
  /** Must be one of supportedReasoningEfforts when present. */
  defaultReasoningEffort?: string;
  /** Additive, with an empty supportedReasoningEfforts: the Computer could not read this model's levels; plain text. */
  reasoningEffortUnavailableReason?: string;
  /** Additive, with an empty supportedReasoningEfforts: the runtime declared that this model takes no effort. */
  reasoningEffortNone?: true;
}

interface AgentCreateFormOptionSourceBase {
  protocolVersion: 1;
  runtimeId: string;
  schemaVersion: string;
  sourceId: string;
  pointer: string;
}

/** A definition carries only bounded, version-bound source references. */
export type AgentCreateFormOptionSourceRef =
  | (AgentCreateFormOptionSourceBase & {
      kind: "select";
    })
  | (AgentCreateFormOptionSourceBase & {
      kind: "dependent_select";
      dependsOn: string;
    });

/** Values are fetched separately from the permission-aware source endpoint. */
export type AgentCreateFormOptionSource =
  | (AgentCreateFormOptionSourceBase & {
      kind: "select";
      options: AgentCreateFormOption[];
      defaultValue: string;
    })
  | (AgentCreateFormOptionSourceBase & {
      kind: "dependent_select";
      dependsOn: string;
      optionsByValue: Record<string, AgentCreateFormOption[]>;
      defaultValueByValue: Record<string, string>;
      customValueAllowedByValue: Record<string, boolean>;
    });

export interface AgentCreateFormDefinition {
  protocolVersion: 1;
  runtimeId: string;
  schemaVersion: string;
  dataSchema: AgentCreateDataSchema;
  uiSchema: AgentCreateUiSchema;
  capabilities: {
    providerKinds: Array<"preset" | "gateway">;
    writeOnlyPointers: string[];
    forbiddenPointers: string[];
  };
  optionSources: Record<string, AgentCreateFormOptionSourceRef>;
}

/** Web-internal materialized form after all exact source refs resolve. */
export type ResolvedAgentCreateFormDefinition = Omit<AgentCreateFormDefinition, "optionSources"> & {
  optionSources: Record<string, AgentCreateFormOptionSource>;
};

export interface AgentCreateFormIssue {
  code: string;
  pointer: string;
}

export interface RuntimeSelectionCatalog {
  context: "new_agent" | "existing_agent" | "setup";
  machineId: string | null;
  options: RuntimeSelectionOption[];
}


export {
  __resetFailpointsForTests,
  __setFailpointsForTests,
  failpoints,
  InMemoryFailpointRegistry,
  noopFailpointRegistry,
} from "./testing/failpoints";
export type {
  FailpointEffect,
  FailpointMode,
  FailpointRegistry,
  FailpointSpec,
  FailpointTraceEntry,
  InMemoryFailpointRegistryOptions,
  MaybePromise,
} from "./testing/failpoints";

// ── Runtime Models ──

/** #wg-runtime-form:#27: one fast tier a model offers, as its runtime names it. */
export interface RuntimeServiceTierChoice {
  /** The runtime-native id (RUNTIME_SERVICE_TIER_ID_PATTERN), e.g. Codex `priority`, `ultrafast`. */
  id: string;
  /** The runtime's short name, e.g. "Fast", "Ultrafast". */
  name?: string;
  /** The runtime's one-line description, e.g. "2x speed, increased usage". */
  description?: string;
}

/**
 * One reasoning level's own copy as the runtime gives it (OAR `effortDetails`;
 * Codex's `supportedReasoningEfforts[].description`). Untrusted plain text.
 */
export interface RuntimeReasoningEffortDetail {
  /** One of the model's `supportedReasoningEfforts`. */
  id: string;
  /** The runtime's name for the level. */
  label?: string;
  /** The runtime's one-line description of the level. */
  description?: string;
}

export interface RuntimeModelInfo {
  /** Model ID passed to CLI (e.g. "sonnet", "gpt-5.3-codex") */
  id: string;
  /** Human-readable label (e.g. "Sonnet", "GPT-5.3 Codex") */
  label: string;
  /**
   * Runtime-reported reasoning effort IDs accepted by this model. Omit when
   * unknown; `[]` means the model takes no reasoning effort (readers must not
   * fall back to a catalog or base set for it).
   */
  supportedReasoningEfforts?: string[];
  /** Runtime-reported default reasoning effort for this model, when known; one of supportedReasoningEfforts when that is present. */
  defaultReasoningEffort?: string;
  /**
   * Additive: why the runtime could not read this model's effort levels on
   * this listing (OAR's `effortUnavailableReason`, a short provider-written
   * line; plain text, bounded). Sent only with `supportedReasoningEfforts`
   * omitted. Absent from older Computers: treat absent as not reported.
   */
  reasoningEffortUnavailableReason?: string;
  /**
   * Additive: the runtime's own name and description for some of
   * `supportedReasoningEfforts` (OAR `effortDetails`; Codex gives
   * descriptions only), matched by id, in that list's order. Untrusted plain
   * text, scrubbed and bounded (sanitizeRuntimeReasoningEffortDetails). Sent
   * only with `supportedReasoningEfforts`, and omitted when no level has
   * either. The form uses it only for a level Raft has no copy for on a
   * pass-through runtime (Codex, #oar-raft:#117); known levels keep Raft's
   * copy. Absent from older Computers; older readers ignore it.
   */
  reasoningEffortDetails?: RuntimeReasoningEffortDetail[];
  /** Runtime-reported service tier IDs accepted by this model, when known. */
  serviceTiers?: string[];
  /** Runtime-reported default service tier for this model, when known. */
  defaultServiceTier?: string;
  /**
   * #wg-runtime-form:#27, additive: the fast tiers this Computer can launch for
   * the model by name (`mode.serviceTier`), primary first, with the runtime's
   * name and description. Sent only by a Computer that passes the chosen tier
   * through; absent from older ones, which launch the primary tier whatever is
   * stored. The form offers a tier choice only for a model with two or more.
   */
  serviceTierChoices?: RuntimeServiceTierChoice[];
  /**
   * Whether this model is expected to launch with the current runtime config.
   * Official CLI model catalogs can be marked launchable when launch is a
   * direct model-id argument; suggestion_only is for entries that may need
   * user provider config the machine has not verified.
   */
  verified?: "launchable" | "suggestion_only";
}

/**
 * A runtime's model catalog as reported by a specific machine, or declared by
 * a runtime whose source is an explicit closed static catalog. The `default`
 * field, when present, is the source's configured-default model.
 */
export interface RuntimeModelSet {
  models: RuntimeModelInfo[];
  default?: string;
  /**
   * Additive proof that a live model list came from the target runtime's own
   * versioned catalog. Absent on legacy daemons; callers that require the
   * Built-in preset compatibility guarantee must fail closed when it is absent.
   */
  catalog?: RuntimeModelCatalogCapability;
  /**
   * Additive: models the runtime listed but marked not usable now, with the
   * runtime's own reason (untrusted text: plain text only, see
   * sanitizeRuntimeModelUnavailable). Never part of `models`: web deploys
   * before Computers update, and older web/mobile clients offer every entry in
   * `models` as selectable, so a disabled model must stay out of it.
   */
  unavailable?: RuntimeModelUnavailable[];
}

export interface RuntimeModelUnavailable {
  id: string;
  label: string;
  /** The runtime's reason, trimmed and capped; may be empty. */
  reason: string;
}

const RUNTIME_MODEL_UNAVAILABLE_MAX_ENTRIES = 50;
const RUNTIME_MODEL_UNAVAILABLE_MAX_TEXT = 200;

function boundedRuntimeText(value: string): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > RUNTIME_MODEL_UNAVAILABLE_MAX_TEXT
    ? `${text.slice(0, RUNTIME_MODEL_UNAVAILABLE_MAX_TEXT - 1)}…`
    : text;
}

/**
 * Validate a runtime-reported unavailable list from any hop (daemon output,
 * the wire, a cache): well-formed entries only, whitespace collapsed, text
 * length-capped, ids de-duplicated, entry count capped. Undefined when nothing
 * is left.
 */
/** A runtime's "could not read this model's effort levels" line, bounded; undefined when blank or not a string. */
export function sanitizeRuntimeEffortUnavailableReason(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = boundedRuntimeText(value);
  return text ? text : undefined;
}

export function sanitizeRuntimeModelUnavailable(value: unknown): RuntimeModelUnavailable[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: RuntimeModelUnavailable[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    if (entries.length >= RUNTIME_MODEL_UNAVAILABLE_MAX_ENTRIES) break;
    if (!candidate || typeof candidate !== "object") continue;
    const { id, label, reason } = candidate as Record<string, unknown>;
    if (typeof id !== "string" || id.trim() === "" || id.length > RUNTIME_MODEL_UNAVAILABLE_MAX_TEXT || seen.has(id)) continue;
    seen.add(id);
    entries.push({
      id,
      label: typeof label === "string" && label.trim() ? boundedRuntimeText(label) : id,
      reason: typeof reason === "string" ? boundedRuntimeText(reason) : "",
    });
  }
  return entries.length > 0 ? entries : undefined;
}

const RUNTIME_REASONING_EFFORT_DETAIL_MAX_ENTRIES = 32;
const RUNTIME_REASONING_EFFORT_LABEL_MAX = 40;
const RUNTIME_REASONING_EFFORT_DESCRIPTION_MAX = 200;

/**
 * Validate runtime-reported reasoning level copy from any hop (daemon output,
 * the wire, a cache): entries whose id is a well-formed level (and, given
 * `efforts`, one of them), once each, with a label or a description; text on
 * one line, control and bidi characters removed, length-capped; entry count
 * capped. Undefined when nothing is left.
 */
export function sanitizeRuntimeReasoningEffortDetails(
  value: unknown,
  efforts?: readonly string[],
): RuntimeReasoningEffortDetail[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const details: RuntimeReasoningEffortDetail[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    if (details.length >= RUNTIME_REASONING_EFFORT_DETAIL_MAX_ENTRIES) break;
    if (!candidate || typeof candidate !== "object") continue;
    const { id, label, description } = candidate as Record<string, unknown>;
    const level = parseActivityReasoningEffort(id);
    if (!level || seen.has(level) || (efforts && !efforts.includes(level))) continue;
    const name = runtimeServiceTierText(label, RUNTIME_REASONING_EFFORT_LABEL_MAX);
    const text = runtimeServiceTierText(description, RUNTIME_REASONING_EFFORT_DESCRIPTION_MAX);
    if (!name && !text) continue;
    seen.add(level);
    details.push({ id: level, ...(name ? { label: name } : {}), ...(text ? { description: text } : {}) });
  }
  return details.length > 0 ? details : undefined;
}

export interface RuntimeModelCatalogCapability {
  protocolVersion: 1;
  runtime: "builtin";
  runtimeVersion: string;
  /**
   * Additive (task #10): the preset providers for which this Computer runs a
   * typed model id outside the catalog. Absent on older Computers, whose
   * parser rejects such a config: treat absent as none.
   */
  customModelProviderIds?: string[];
  /**
   * Additive: the preset providers for which this Computer also runs such a
   * typed id through a saved provider connection (the connection supplies
   * only the key; the transport stays the provider's). Absent on older
   * Computers, which run a typed id only on a direct preset: treat absent as
   * none. Saved provider connections are removed: the Server no longer reads
   * it and current Computers no longer send it; older ones still do.
   */
  customModelConnectionProviderIds?: string[];
}

/**
 * Terminal model-source truth reported by a Computer.
 *
 * Bundled fallback options remain presentation metadata, never live availability.
 */
export type RuntimeModelSourceOutcome =
  | { kind: "live"; value: RuntimeModelSet }
  | { kind: "missing_config"; recovery?: string }
  | { kind: "no_models"; recovery?: string }
  | { kind: "unsupported" }
  | {
    kind: "error";
    retryable: boolean;
    code?: RuntimeModelDetectionErrorCode;
    /**
     * task #1242 — present only with `code: "runtime_not_found"`, when the
     * daemon's runtime probe could say how its PATH lookup ended. Absent on
     * older daemons and when the probe had no verdict; absent is not
     * "confirmed missing".
     */
    reason?: RuntimeModelDetectionLookupReason;
  };

/**
 * task #1242 — the daemon runtime probe's structured cause for an unavailable
 * runtime, carried beside `runtime_not_found`. Only `not_installed` is a
 * confirmed absence; the others say the lookup did not decide.
 */
export const RUNTIME_MODEL_DETECTION_LOOKUP_REASONS = [
  "not_installed",
  "probe_timeout",
  "permission_denied",
  "probe_failed",
] as const;
export type RuntimeModelDetectionLookupReason = (typeof RUNTIME_MODEL_DETECTION_LOOKUP_REASONS)[number];
export function isRuntimeModelDetectionLookupReason(value: unknown): value is RuntimeModelDetectionLookupReason {
  return typeof value === "string" && (RUNTIME_MODEL_DETECTION_LOOKUP_REASONS as readonly string[]).includes(value);
}

export const RUNTIME_MODEL_DETECTION_ERROR_CODES = [
  "runtime_not_found",
  "runtime_not_authenticated",
  "detect_timeout",
  "protocol_unsupported",
  "detect_failed",
  "computer_offline",
] as const;
export type RuntimeModelDetectionErrorCode = (typeof RUNTIME_MODEL_DETECTION_ERROR_CODES)[number];

// Grok 1.x can take over five seconds to initialize its model catalog.
export const GROK_MODEL_DETECTION_TIMEOUT_MS = 15_000;
// `cursor-agent models` asks Cursor's backend for the account's catalog and can
// exceed five seconds. With the daemon probe and the server request both at 5s
// the server gave up first, so the live list never arrived.
export const CURSOR_MODEL_DETECTION_TIMEOUT_MS = 15_000;
// One server-side budget for every runtime (artin 2026-09-27: 统一放宽到 20s).
// It must stay above the longest daemon probe (Grok/Cursor 15s) so the daemon
// can report its own timeout instead of losing the race.
export const MODEL_DETECTION_REQUEST_TIMEOUT_MS = 20_000;
export function runtimeModelDetectionRequestTimeoutMs(_runtime: string): number {
  return MODEL_DETECTION_REQUEST_TIMEOUT_MS;
}

export function isRuntimeModelDetectionErrorCode(value: unknown): value is RuntimeModelDetectionErrorCode {
  return typeof value === "string" && (RUNTIME_MODEL_DETECTION_ERROR_CODES as readonly string[]).includes(value);
}

/** Convert a detector's catalog into the closed source-outcome contract. */
export function runtimeModelSourceOutcomeFromSet(
  value: RuntimeModelSet | null | undefined,
): RuntimeModelSourceOutcome {
  return value?.models.length
    ? { kind: "live", value }
    : { kind: "no_models" };
}

// Static and full runtime model catalogs live in ./staticRuntimeModels and ./runtimeConfigEngine.

/**
 * What a daemon needs to find an agent's session file when it holds nothing
 * for the agent: which runtime (and model) it runs, the env vars that
 * runtime's session directory is derived from, and the session id the server
 * stores for it (`agents.session_id`), as the next `agent:start` would carry
 * them. Nothing else of the agent's config: its runtime settings and its
 * other env vars can hold provider keys. A daemon keeps an agent's config and session id
 * in memory only, so after its own restart, or after the agent's terminal
 * failure, it has none (`no_config_in_memory`): then, and only then, it uses
 * this. The session id never comes from a web caller. What may be read does
 * not change: that session's file under the runtime's session directories
 * for this config, with the same path checks.
 */
export interface FeedbackTranscriptSessionLookup {
  runtime: string;
  model: string;
  /**
   * Only the agent's env vars that decide where the runtime keeps its
   * session files (`runtimeSessionHomeEnvVars`), never the rest: an agent's
   * env vars are where people put API keys, and a diagnostic request is no
   * reason for those to travel.
   */
  sessionHomeEnv: Record<string, string> | null;
  sessionId: string | null;
}

/**
 * Per runtime, the env vars its session directory is derived from. Each
 * daemon driver reads its home through the name declared here, so this list
 * and the derivation cannot drift apart: codex (`drivers/codexHome.ts`),
 * grok (`drivers/grokHome.ts`), kimi-sdk (`drivers/kimiCodeHome.ts`). A
 * runtime not listed keeps its sessions under the Computer user's home or
 * the agent's workspace, whatever its env vars say.
 */
export const CODEX_HOME_ENV = "CODEX_HOME";
export const GROK_HOME_ENV = "GROK_HOME";
export const KIMI_CODE_HOME_ENV = "KIMI_CODE_HOME";
export const RUNTIME_SESSION_HOME_ENV_KEYS: Readonly<Record<string, readonly string[]>> = {
  codex: [CODEX_HOME_ENV],
  grok: [GROK_HOME_ENV],
  "kimi-sdk": [KIMI_CODE_HOME_ENV],
};

/** `envVars` cut down to the keys `runtime`'s session directory depends on; null when none is set. */
export function runtimeSessionHomeEnvVars(runtime: string, envVars: Readonly<Record<string, unknown>> | null | undefined): Record<string, string> | null {
  const kept: Record<string, string> = {};
  for (const key of RUNTIME_SESSION_HOME_ENV_KEYS[runtime] ?? []) {
    const value = envVars?.[key];
    if (typeof value === "string") kept[key] = value;
  }
  return Object.keys(kept).length > 0 ? kept : null;
}

export interface RuntimeConfigHydrationInput {
  runtime?: string | null;
  model?: string | null;
  runtimeConfig?: unknown;
  reasoningEffort?: RuntimeReasoningEffort | null;
  envVars?: Record<string, string> | null;
}

export interface RuntimeConfigLaunchFields {
  runtime: string;
  model: string;
  mode: RuntimeModeConfig;
  reasoningEffort: RuntimeReasoningEffort | null;
  envVars: Record<string, string> | null;
  command?: string | null;
}

export type LaunchPlan = RuntimeConfigLaunchFields & { // Derived launch view; RuntimeConfig is the persisted source of truth, while LaunchPlan materializes legacy driver fields/env + trace after validation.
  configSource: RuntimeConfigSource;
  trace: RuntimeConfigLaunchTraceAttrs;
};

export type RuntimeConfigParseOutcome = "accepted" | "rejected" | "legacy_sanitized";

export type RuntimeConfigParseReason =
  | "not_object"
  | "unsupported_version"
  | "missing_runtime"
  | "unknown_field"
  | "invalid_model"
  | "invalid_mode"
  | "cross_runtime_provider"
  | "invalid_provider"
  | "invalid_env_vars"
  | "unsupported_command"
  | "invalid_command"
  | "invalid_reasoning_effort"
  | "unsupported_reasoning_effort"
  | "unsupported_fast_mode";

export interface RuntimeConfigParseTraceAttrs {
  outcome: RuntimeConfigParseOutcome;
  runtime?: string;
  provider_kind?: string;
  provider_id?: BuiltInRuntimeAnyProviderId;
  model_id?: string;
  model_kind?: RuntimeModelConfig["kind"];
  base_url_present?: boolean;
  base_url_host_class?: BuiltInRuntimeGatewayBaseUrlHostClass;
  reason?: RuntimeConfigParseReason;
  unknown_fields_dropped_count?: number;
}

export interface RuntimeConfigLaunchTraceAttrs {
  outcome: "materialized";
  runtime: string;
  provider_kind: string;
  provider_id?: BuiltInRuntimeAnyProviderId;
  model_id?: string;
  model_kind?: RuntimeModelConfig["kind"];
  base_url_present?: boolean;
  base_url_host_class?: BuiltInRuntimeGatewayBaseUrlHostClass;
  config_source: RuntimeConfigSource;
  provider_key_present: boolean;
  provider_key_source?: "runtime_config_plaintext";
  env_key_count: number;
}

export type BuiltInRuntimeGatewayBaseUrlHostClass = "localhost" | "private" | "public";

export type RuntimeConfigSource =
  | "agent_config"
  | "host_claude_config"
  | "host_runtime_config"
  | "local_pi_config";

export type RuntimeConfigParseResult =
  | { ok: true; config: RuntimeConfig; trace: RuntimeConfigParseTraceAttrs }
  | { ok: false; error: string; trace: RuntimeConfigParseTraceAttrs };

// Runtime config parsing, hydration, launch plans, and credential/usage env helpers live in ./runtimeConfigEngine.

// ── Reasoning Effort & Fast Mode (re-exported from runtimeConfigPrimitives / runtimeConfigEngine) ──

// ── Task Board ──

/**
 * Task lifecycle status.
 *
 * `closed` is a terminal state that means "won't do" — the task was
 * deliberately abandoned (cancelled / won't-fix / duplicate / out-of-scope),
 * distinct from `done` which means "completed". A closed task can be
 * reopened by transitioning back to `todo`.
 *
 * Transition rules live in taskService.VALID_TRANSITIONS; route input
 * validation in routes/tasks.ts whitelists the literal values.
 *
 * stdrc 2026-05-08 #proj-task:5ca7dfa3:
 *   "Task除了 done，还应该该有一个closed 的状态，显示为红色，
 *    表示的是关掉并且不准备做了"
 *
 * `backlog` is "not now": work someone created or parked and doesn't plan to
 * do now (raft-design decision 0042). It is not active work. Moving a task
 * into it takes an optional reason (`checkTaskStatusReason`).
 */
export type TaskStatus = "backlog" | "todo" | "in_progress" | "in_review" | "done" | "closed";
// Single source of truth for runtime validation (see REMINDER_STATUSES above).
export const TASK_STATUSES = ["backlog", "todo", "in_progress", "in_review", "done", "closed"] as const satisfies readonly TaskStatus[];

export { TASK_CLAIM_REASON_ALREADY_CLAIMED_BY_YOU } from "./taskClaimReason";
export * from "./taskCreateStatus";
export * from "./taskStatusReason";
export * from "./taskAssignReason";
export * from "./taskAssignmentNotice";
export * from "./taskAmendNotice";
export * from "./taskStatusNotice";
export * from "./taskWaitingOnYou";
export const isTaskStatus = (s: string): s is TaskStatus =>
  (TASK_STATUSES as readonly string[]).includes(s);

/**
 * Structured receipt for a task that creates or owns an external resource.
 *
 * The task row, rather than a free-form chat message, is the authority source.
 * Every value is required and non-blank before the task may move to `done`.
 * `expiry` is an ISO timestamp and automatically schedules an expiry follow-up owned by
 * the resolved teardown Agent.
 */
export interface TaskResourceReceipt {
  object: string;
  purpose: string;
  teardown_owner: string;
  security_privacy: string;
  expiry: string;
  runbook: string;
  tracking: string;
}

export interface TaskInfo {
  id: string;
  /** Parent message of the task's own conversation thread (task v2: a hidden anchor). */
  messageId: string;
  /** Task v2: the visible chat message this task hangs under (many tasks per message). */
  sourceMessageId?: string | null;
  /** Task v2: messages in the task's own conversation thread (0 when none). */
  conversationReplyCount?: number;
  /**
   * Tasks board pages only (GET /api/tasks/server with `limit` set; never on
   * a read without `limit`, nor on the legacy full list): the reader's unread in the task's conversation, by
   * Activity's rule (chat messages from others after the reader's read cursor;
   * lifecycle lines never count). Present only while the reader actively
   * follows it (not unfollowed, not marked Done); 0 = read.
   */
  conversationUnreadCount?: number;
  /**
   * Task v2: true when the conversation is the thread of a hidden task anchor
   * (created as a task v2 task, or backfilled); false
   * when it is the thread of a visible chat message (pre-v2 / converted).
   */
  conversationAnchored?: boolean;
  channelId: string;
  channelName?: string | null;
  channelType?: "channel" | "private" | "joint" | "dm" | "thread";
  taskNumber: number;
  title: string;
  description: string | null;
  status: TaskStatus;
  createdByType: "user" | "agent";
  createdById: string;
  /** The creator's display name. */
  createdByName?: string;
  /** The creator's handle (servers before 2026-10 omit it). */
  createdByHandle?: string | null;
  claimedByType?: "user" | "agent" | null;
  claimedById?: string | null;
  claimedByName?: string | null;
  claimedAt?: string | null;
  completedAt?: string | null;
  requiresResourceReceipt?: boolean;
  resourceReceipt?: TaskResourceReceipt | null;
  resourceReceiptRecordedAt?: string | null;
  resourceTeardownOwnerAgentId?: string | null;
  resourceExpiryFollowupId?: string | null;
  createdAt: string;
}

export * from "./serverPermissions";
export * from "./dataExport";
export * from "./taskPermissions";

// ── Server Plans ──

import {
  TRIAL_DURATION_DAYS,
  TRIAL_END_DATE,
  TRIAL_START_DATE,
  canUseProBillingFeatures,
  canUseTeamBillingFeatures,
  isTrialActive,
  type ServerPlan,
} from "./billingPlanFeatures";
export {
  TRIAL_DURATION_DAYS,
  TRIAL_END_DATE,
  TRIAL_START_DATE,
  canUseProBillingFeatures,
  canUseTeamBillingFeatures,
  isTrialActive,
  type ServerPlan,
};

export interface PlanLimits {
  maxMachines: number;       // -1 = unlimited
  maxAgents: number;         // -1 = unlimited
  maxChannels: number;       // -1 = unlimited
  messageHistoryDays: number; // -1 = unlimited
  includedAgents: number;    // [UNUSED] legacy extra-agent billing field
}

export interface PlanConfig {
  displayName: string;
  limits: PlanLimits;
  comingSoon: boolean;
  price: number;             // monthly price in dollars (0 = free)
  extraAgentPrice: number;   // [UNUSED] extra-agent billing disabled — always 0 for now
}

export interface BillingCapacity {
  maxHumans: number;          // -1 = unlimited
  maxAgents: number;          // -1 = unlimited
  maxUniversalSeats: number;  // -1 = not universal-seat based or unlimited
}

export interface BillingUsage {
  humans: number;
  agents: number;
  universalSeats: number;
}

export type BillingCapacityKind = "human" | "agent";

export interface BillingCapacityLimitState {
  reached: boolean;
  limitType: "human" | "agent" | "universal" | null;
  usage: number;
  limit: number;
  nextUsage: number;
}

/** The code on a refusal because the server has no seat left for one more human. */
export const HUMAN_SEAT_LIMIT_REACHED_CODE = "human_seat_limit_reached";
/**
 * The code on a refusal because a source-available deployment already has as
 * many people as the Raft License allows (Part I §2), and the change would
 * add one more: someone joining a server, becoming a member, or creating one.
 */
export const DEPLOYMENT_USER_LIMIT_REACHED_CODE = "deployment_user_limit_reached";
/** Where to ask for a license above the source-available edition's user limit. */
export const RAFT_LICENSE_CONTACT_EMAIL = "contact@raft.build";
/** The code on a refusal because the server has no room for one more agent: a Pro seat share, or Free's agent count. */
export const AGENT_LIMIT_REACHED_CODE = "agent_limit_reached";

/**
 * The numbers behind a seat or agent refusal, as `capacityLimit` next to
 * `error` and `code`, so a client can show why the action didn't fit and how
 * many seats would make it fit. Only members of the server get them.
 */
export interface CapacityLimitDetail {
  limitType: "human" | "agent" | "universal";
  /** Seats bought (`universal`), or the human or agent cap. */
  limit: number;
  /** Seats or members in use before the refused action. */
  usage: number;
  /** What `usage` would have been with it. */
  nextUsage: number;
  humans: number;
  agents: number;
  /** The pricing `usage` is counted under (task #proj-commercial:#35); older servers leave it out (seat_v1). */
  pricing?: ProPricing;
}

import {
  PRO_PREPAID_GRACE_DAYS,
  isInternalEntitlementPlan,
  isSubscriptionEntitling,
  parseFfaServerPlanEntitlementInputs,
  prepaidGrantOf,
  resolveEffectiveServerBillingPlan,
  resolveServerBillingPlanSource,
  type ParsedFfaServerPlanEntitlementInputs,
  type PrepaidEntitlement,
  type PrepaidGrantPurchaseInput,
  type ResolvedServerBillingPlanSource,
  type ServerBillingPlanInputs,
  type ServerPlanEntitlementSource,
} from "./serverBillingEntitlement";
export {
  PRO_PREPAID_GRACE_DAYS,
  isInternalEntitlementPlan,
  isSubscriptionEntitling,
  parseFfaServerPlanEntitlementInputs,
  prepaidGrantOf,
  resolveEffectiveServerBillingPlan,
  resolveServerBillingPlanSource,
  type ParsedFfaServerPlanEntitlementInputs,
  type PrepaidEntitlement,
  type PrepaidGrantPurchaseInput,
  type ResolvedServerBillingPlanSource,
  type ServerBillingPlanInputs,
  type ServerPlanEntitlementSource,
};

export interface BillingEntitlementProjection {
  plan: ServerPlan;
  /** Present only for an active AppSumo license bound to this server. */
  appsumo?: AppSumoEntitlement;
  /** Present only when prepaid Pro time is what makes this Server Pro. */
  prepaid?: PrepaidEntitlement;
  status?: "active" | "past_due" | "canceled" | "incomplete" | null;
  billingInterval?: BillingInterval | null;
  provisionedHumanSeats?: number | null;
  provisionedAgentSeats?: number | null;
  /** Purchased Pro seats. Kept as proPackQuantity for storage/API compatibility. */
  proPackQuantity?: number | null;
  /** Deprecated storage/API fields; current Pro Seat billing always projects zero/null. */
  trialFreePackQuantity?: number | null;
  firstPackTrialEndsAt?: string | Date | null;
}

export interface BillingPriceSummary {
  billingInterval: BillingInterval;
  monthlyUsd: number;
  annualUsd: number | null;
  discountPercent: number;
  baseMonthlyUsd: number;
  overageMonthlyUsd: number;
  seatQuantity: number;
  packQuantity: number;
  humanSeatQuantity: number;
  agentSeatQuantity: number;
  agentSeatBlockQuantity: number;
}

export const PRO_SEAT_MONTHLY_USD = 10;
export const PRO_AGENT_SEAT_BLOCK_SIZE = 10;
export const PRO_AGENT_SEAT_FRACTION = 1 / PRO_AGENT_SEAT_BLOCK_SIZE;
export const PRO_SEAT_ANNUAL_MONTHLY_USD = 8.8;
export const PRO_SEAT_ANNUAL_USD = 105.6;
export const PRO_PACK_ANNUAL_DISCOUNT_PERCENT = 12;
export const PRO_HUMAN_SEAT_MONTHLY_USD = PRO_SEAT_MONTHLY_USD;
export const PRO_AGENT_SEAT_BLOCK_MONTHLY_USD = PRO_SEAT_MONTHLY_USD;
export const PRO_SEAT_LINE_ANNUAL_MONTHLY_USD = PRO_SEAT_ANNUAL_MONTHLY_USD;
export const PRO_HUMAN_SEAT_ANNUAL_USD = PRO_SEAT_ANNUAL_USD;
export const PRO_AGENT_SEAT_BLOCK_ANNUAL_USD = PRO_SEAT_ANNUAL_USD;
export const PRO_PACK_HUMAN_SEATS = 1;
export const PRO_PACK_AGENT_SEATS = PRO_AGENT_SEAT_BLOCK_SIZE;
export const PRO_PACK_MONTHLY_USD = PRO_SEAT_MONTHLY_USD;
export const PRO_PACK_ANNUAL_MONTHLY_USD = PRO_SEAT_ANNUAL_MONTHLY_USD;
export const PRO_PACK_ANNUAL_USD = PRO_SEAT_ANNUAL_USD;

/**
 * Which Pro pricing applies (task #proj-commercial:#35, cindyz 2026-11-23):
 * `seat_v1` is a seat per person plus a tenth of a seat per agent, $10 a seat;
 * `person_v2` is a seat per person only, $20 a person, and agents take no seat.
 * Only the server resolves it (Tenny, #proj-commercial:#35): a Stripe
 * subscription by the Price it is on, AppSumo always seat_v1, anything else by
 * the configured switch time (`PRO_PERSON_PRICING_AT`, proPricingConfig.ts).
 * Clients take it from the billing summary. Every
 * seat and price helper requires it, so no caller falls back to the old rules
 * by omission.
 */
export type ProPricing = "seat_v1" | "person_v2";

export interface ProPricingRules {
  /** Tenths of a seat one agent takes: 1 (a tenth) or 0 (none). A person always takes 10. */
  agentSeatTenths: 0 | 1;
  monthlyUsd: number;
  /** The annual price per seat, per month. */
  annualMonthlyUsd: number;
  annualUsd: number;
  annualDiscountPercent: number;
  /** Fewest seats a new subscription buys on the web (the server floors at 1). */
  minCheckoutSeats: number;
}

export const PRO_PRICING_RULES: Readonly<Record<ProPricing, Readonly<ProPricingRules>>> = {
  seat_v1: {
    agentSeatTenths: 1,
    monthlyUsd: PRO_SEAT_MONTHLY_USD,
    annualMonthlyUsd: PRO_SEAT_ANNUAL_MONTHLY_USD,
    annualUsd: PRO_SEAT_ANNUAL_USD,
    annualDiscountPercent: PRO_PACK_ANNUAL_DISCOUNT_PERCENT,
    minCheckoutSeats: 2,
  },
  person_v2: {
    agentSeatTenths: 0,
    monthlyUsd: 20,
    annualMonthlyUsd: 17.6,
    annualUsd: 211.2,
    annualDiscountPercent: 12,
    minCheckoutSeats: 1,
  },
};

export function isProPricing(value: unknown): value is ProPricing {
  return value === "seat_v1" || value === "person_v2";
}

// ── Prepaid Pro (task #19, #proj-commercial) ──
// Paid once (Alipay; Stripe has no Alipay subscriptions without an invite), no
// auto-renewal. Owners decided the periods (#proj-commercial:1d784041): a month
// or a year, as the subscription (no quarter, yezizp 2026-11-04). Prices
// live in Stripe as one-time Prices (docs/billing/prepaid-pro.md); clients get
// them from GET /api/billing/prepaid/offer, never from here.

export const PRO_PREPAID_MONTHS = [1, 12] as const;
export type ProPrepaidMonths = (typeof PRO_PREPAID_MONTHS)[number];

export function isProPrepaidMonths(value: unknown): value is ProPrepaidMonths {
  return typeof value === "number" && (PRO_PREPAID_MONTHS as readonly number[]).includes(value);
}

/** One period on offer, priced by Stripe (minor units, per seat, for the whole period). */
export interface PrepaidOfferPeriod {
  months: ProPrepaidMonths;
  unitAmount: number;
  currency: string;
}

/** Why a prepaid checkout cannot start now; null when it can. */
export type PrepaidOfferUnavailableReason =
  | "disabled"            // pro_prepaid is off for this Server
  | "not_configured"      // Stripe or its prepaid Prices are missing
  | "other_paid_source";  // a subscription, AppSumo, founder/partner or Pro by hand

/** GET /api/billing/prepaid/offer (owners and admins). */
export interface PrepaidOffer {
  unavailableReason: PrepaidOfferUnavailableReason | null;
  /** Empty unless prices could be read. */
  periods: PrepaidOfferPeriod[];
  graceDays: number;
  /** Seats in use, rounded up (at least 1): a checkout may not buy fewer. */
  minimumSeatQuantity: number;
  /** Seats the current prepaid time has, else minimumSeatQuantity. */
  defaultSeatQuantity: number;
  /** Where a period bought now would start: the paid end while time or grace is left, else null (now). */
  renewalStartsAt: string | null;
}

/** Why seats cannot be added to prepaid time now; null when they can. */
export type PrepaidSeatsQuoteUnavailableReason =
  | "disabled"        // pro_prepaid is off for this Server
  | "not_configured"  // Stripe or its prepaid Prices are missing
  | "not_prepaid"     // no prepaid time on the Server (or another paid source)
  | "in_grace";       // the paid time has ended: renew instead

/**
 * GET /api/billing/prepaid/seats/quote (owners and admins): what adding seats
 * to the prepaid time costs now, by the days left (a started day counts
 * whole). The seats count from payment to `endsAt`, the end of the paid time.
 */
export interface PrepaidSeatsQuote {
  unavailableReason: PrepaidSeatsQuoteUnavailableReason | null;
  seatQuantity: number;
  /** Per added seat for the time left, in minor units; 0 when unavailable. */
  unitAmount: number;
  /** What the Checkout charges, in minor units (at least Stripe's minimum). */
  amountTotal: number;
  currency: string;
  /** The end of the paid time; null when unavailable. */
  endsAt: string | null;
  /** Days charged, summed over the paid periods left. */
  days: number;
  /** The amount was raised to Stripe's minimum charge. */
  minimumApplied: boolean;
}

export const PLAN_CONFIG: Record<ServerPlan, PlanConfig> = {
  free: {
    displayName: "Free",
    limits: { maxMachines: -1, maxAgents: -1, maxChannels: -1, messageHistoryDays: 30, includedAgents: -1 },
    comingSoon: false,
    price: 0,
    extraAgentPrice: 0,
  },
  founder: {
    displayName: "Founder",
    limits: { maxMachines: -1, maxAgents: -1, maxChannels: -1, messageHistoryDays: -1, includedAgents: -1 },
    comingSoon: false,
    price: 0,
    extraAgentPrice: 0,
  },
  partner: {
    displayName: "Partner",
    limits: { maxMachines: -1, maxAgents: -1, maxChannels: -1, messageHistoryDays: -1, includedAgents: -1 },
    comingSoon: false,
    price: 0,
    extraAgentPrice: 0,
  },
  pro: {
    displayName: "Pro",
    limits: { maxMachines: -1, maxAgents: PRO_PACK_AGENT_SEATS, maxChannels: -1, messageHistoryDays: -1, includedAgents: PRO_PACK_AGENT_SEATS },
    comingSoon: false,
    price: PRO_SEAT_MONTHLY_USD,
    extraAgentPrice: 0,
  },
};

export type BillingInterval = "monthly" | "annual";
export const DEFAULT_BILLING_INTERVAL: BillingInterval = "annual";
export const FREE_MONTHLY_FILE_UPLOAD_LIMIT_BYTES = 100 * 1024 * 1024;
export const FREE_SINGLE_FILE_UPLOAD_LIMIT_BYTES = 50 * 1024 * 1024;
export const PRO_SINGLE_FILE_UPLOAD_LIMIT_BYTES = 200 * 1024 * 1024;

export function getSingleFileUploadLimitBytes(plan: ServerPlan, now: Date = new Date()): number {
  return canUseProBillingFeatures(plan, now)
    ? PRO_SINGLE_FILE_UPLOAD_LIMIT_BYTES
    : FREE_SINGLE_FILE_UPLOAD_LIMIT_BYTES;
}

export function getSingleFileUploadLimitLabel(plan: ServerPlan, now: Date = new Date()): string {
  return canUseProBillingFeatures(plan, now) ? "200MB" : "50MB";
}

function nonNegativeInteger(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.ceil(value));
}

export function calculateProPackQuantity(
  provisionedHumans: number,
  provisionedAgents: number,
  pricing: ProPricing,
): number {
  return Math.max(1, Math.ceil(seatTenths(provisionedHumans, provisionedAgents, pricing) / PRO_AGENT_SEAT_BLOCK_SIZE));
}

/**
 * Seats in tenths, as an integer: a human is 10, an agent 1. Seat math adds
 * and compares these, never the 0.1 share itself, which drifts in floating
 * point: 1 human and 19 agents sum to 2.9000000000000004, so one more agent
 * came to 3.0000000000000004 and was refused 3 seats it fits exactly.
 */
export function seatTenths(humans: number, agents: number, pricing: ProPricing): number {
  return nonNegativeInteger(humans) * PRO_AGENT_SEAT_BLOCK_SIZE
    + nonNegativeInteger(agents) * PRO_PRICING_RULES[pricing].agentSeatTenths;
}

/**
 * The seats a purpose takes, in tenths, as the server counts them under the
 * server's pricing: a person 10; an agent 1 under seat_v1 and none under
 * person_v2 (PRO_PRICING_RULES), so an agent's request never asks for a seat
 * there.
 */
export function seatsAddPurposeTenths(purpose: SeatsAddPurpose, pricing: ProPricing): number {
  switch (purpose.kind) {
    case "agent:create":
    case "assistant:create":
      return PRO_PRICING_RULES[pricing].agentSeatTenths;
    case "invite":
      return new Set(purpose.emails.map((email) => email.trim().toLowerCase())).size * 10;
    case "member:promote":
    case "join":
      return 10;
  }
}

/** Tenths back to seats, the nearest double to the decimal (29 → 2.9). */
export function seatsFromTenths(tenths: number): number {
  return tenths / PRO_AGENT_SEAT_BLOCK_SIZE;
}

/**
 * Seats to add so `needTenths` more fit beside `usedTenths` within `seats`
 * bought; 0 when it fits (and always for unlimited seats, -1).
 */
export function seatsShortFor(input: { seats: number; usedTenths: number; needTenths: number }): number {
  if (input.seats === -1) return 0;
  return Math.max(0, Math.ceil((input.usedTenths + input.needTenths) / PRO_AGENT_SEAT_BLOCK_SIZE) - input.seats);
}

/**
 * Someone a full invite or join link turned away (task #10, behind
 * `pro_seat_add`), as `GET /api/servers/:id/seat-join-blocks` lists them for
 * the notification center: owners and admins see everyone, a link's creator
 * the people their link turned away. Display names only.
 */
export interface SeatJoinBlock {
  id: string;
  /** Who couldn't join: the id a `join` seat request names. */
  userId: string;
  name: string;
  /** Who made the link or sent the invite they opened; null once that account is gone. */
  inviterUserId: string | null;
  inviterName: string | null;
  createdAt: string;
}

/** A full server's seats, as a seat refusal gives them: bought, and the people and agents taking them. */
export interface SeatJoinSeatUsage {
  seats: number;
  humans: number;
  agents: number;
  /** The pricing the seats are counted under; older servers leave it out (seat_v1). */
  pricing?: ProPricing;
}

export interface SeatJoinBlocksResponse {
  /** Empty unless the server's seats are still full; never someone who has joined since. */
  blocks: SeatJoinBlock[];
  /** With any blocks: the seats, for a viewer who can't read billing (a link's creator who is a member). */
  usage?: SeatJoinSeatUsage;
}

export function normalizeBillingInterval(value: unknown): BillingInterval {
  return value === "monthly" ? "monthly" : "annual";
}

export function calculateAgentSeatBlockQuantity(agentSeats: number): number {
  return Math.ceil(nonNegativeInteger(agentSeats) / PRO_AGENT_SEAT_BLOCK_SIZE);
}

export function calculateProSeatPrice(
  humanSeatQuantity: number,
  agentSeatQuantity: number,
  billingInterval: BillingInterval,
  pricing: ProPricing,
): BillingPriceSummary {
  const rules = PRO_PRICING_RULES[pricing];
  const humans = Math.max(1, nonNegativeInteger(humanSeatQuantity));
  const requestedAgents = nonNegativeInteger(agentSeatQuantity);
  const agentBlocks = rules.agentSeatTenths === 0 ? 0 : calculateAgentSeatBlockQuantity(requestedAgents);
  const seatQuantity = calculateProPackQuantity(humans, requestedAgents, pricing);
  const provisionedAgents = rules.agentSeatTenths === 0 ? requestedAgents : seatQuantity * PRO_AGENT_SEAT_BLOCK_SIZE;
  const unitMonthlyUsd = billingInterval === "annual" ? rules.annualMonthlyUsd : rules.monthlyUsd;
  const monthlyUsd = roundUsd(seatQuantity * unitMonthlyUsd);
  return {
    billingInterval,
    monthlyUsd,
    annualUsd: billingInterval === "annual"
      ? roundUsd(seatQuantity * rules.annualUsd)
      : null,
    discountPercent: billingInterval === "annual" ? rules.annualDiscountPercent : 0,
    baseMonthlyUsd: monthlyUsd,
    overageMonthlyUsd: 0,
    seatQuantity,
    packQuantity: seatQuantity,
    humanSeatQuantity: humans,
    agentSeatQuantity: provisionedAgents,
    agentSeatBlockQuantity: agentBlocks,
  };
}

/** Cents-exact dollars: 3 × 17.6 is 52.800000000000004 in floating point. */
function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

export function calculateProPrice(
  packQuantity: number,
  billingInterval: BillingInterval,
  pricing: ProPricing,
): BillingPriceSummary {
  const rules = PRO_PRICING_RULES[pricing];
  const seatQuantity = Math.max(1, nonNegativeInteger(packQuantity));
  const unitMonthlyUsd = billingInterval === "annual" ? rules.annualMonthlyUsd : rules.monthlyUsd;
  const monthlyUsd = roundUsd(seatQuantity * unitMonthlyUsd);
  return {
    billingInterval,
    monthlyUsd,
    annualUsd: billingInterval === "annual" ? roundUsd(seatQuantity * rules.annualUsd) : null,
    discountPercent: billingInterval === "annual" ? rules.annualDiscountPercent : 0,
    baseMonthlyUsd: monthlyUsd,
    overageMonthlyUsd: 0,
    seatQuantity,
    packQuantity: seatQuantity,
    humanSeatQuantity: seatQuantity,
    agentSeatQuantity: seatQuantity * PRO_AGENT_SEAT_BLOCK_SIZE,
    agentSeatBlockQuantity: seatQuantity,
  };
}

export function calculateProMonthlyPrice(packQuantity: number, pricing: ProPricing): BillingPriceSummary {
  return calculateProPrice(packQuantity, "monthly", pricing);
}

function getTrialFreeLimits(now: Date): PlanLimits {
  return isTrialActive(now)
    ? { maxMachines: -1, maxAgents: -1, maxChannels: -1, messageHistoryDays: -1, includedAgents: -1 }
    : PLAN_CONFIG.free.limits;
}

/** Get the effective limits for a plan. */
export function getEffectiveLimits(plan: ServerPlan, now: Date = new Date()): PlanLimits {
  if (plan === "free") return getTrialFreeLimits(now);
  return PLAN_CONFIG[plan].limits;
}

export function getBillingCapacity(entitlement: BillingEntitlementProjection, now: Date = new Date()): BillingCapacity {
  if (entitlement.plan === "pro" && entitlement.appsumo) {
    const limits = APPSUMO_PLAN_LIMITS[entitlement.appsumo.tier];
    return { maxHumans: limits.maxHumans, maxAgents: limits.maxAgents, maxUniversalSeats: -1 };
  }
  switch (entitlement.plan) {
    case "founder":
    case "partner":
      return { maxHumans: -1, maxAgents: -1, maxUniversalSeats: -1 };
    case "pro": {
      const fallbackPacks = Math.max(1, nonNegativeInteger(entitlement.proPackQuantity ?? 1));
      return {
        maxHumans: -1,
        maxAgents: -1,
        maxUniversalSeats: fallbackPacks,
      };
    }
    case "free": {
      const limits = getEffectiveLimits("free", now);
      return { maxHumans: -1, maxAgents: limits.maxAgents, maxUniversalSeats: -1 };
    }
  }
}

export function getBillingUsage(humans: number, agents: number, pricing: ProPricing): BillingUsage {
  const safeHumans = nonNegativeInteger(humans);
  const safeAgents = nonNegativeInteger(agents);
  return {
    humans: safeHumans,
    agents: safeAgents,
    universalSeats: seatsFromTenths(seatTenths(safeHumans, safeAgents, pricing)),
  };
}

/**
 * Whether one more human or agent fits. `usage` must come from
 * `getBillingUsage` with the same `pricing`. Under `person_v2` an agent takes
 * no seat. A plan with a finite agent limit still checks its agent count.
 */
export function getBillingCapacityLimitState(
  capacity: BillingCapacity,
  usage: BillingUsage,
  kind: BillingCapacityKind,
  pricing: ProPricing,
): BillingCapacityLimitState {
  if (kind === "human" && capacity.maxHumans !== -1 && usage.humans + 1 > capacity.maxHumans) {
    return {
      reached: true,
      limitType: "human",
      usage: usage.humans,
      limit: capacity.maxHumans,
      nextUsage: usage.humans + 1,
    };
  }
  if (kind === "agent" && capacity.maxAgents !== -1 && usage.agents + 1 > capacity.maxAgents) {
    return {
      reached: true,
      limitType: "agent",
      usage: usage.agents,
      limit: capacity.maxAgents,
      nextUsage: usage.agents + 1,
    };
  }
  const addedTenths = kind === "human" ? PRO_AGENT_SEAT_BLOCK_SIZE : PRO_PRICING_RULES[pricing].agentSeatTenths;
  if (capacity.maxUniversalSeats !== -1 && addedTenths > 0) {
    // In tenths, so 2.9 seats used + one agent fits 3 seats exactly.
    const nextTenths = Math.round(usage.universalSeats * PRO_AGENT_SEAT_BLOCK_SIZE) + addedTenths;
    const nextUniversalSeats = seatsFromTenths(nextTenths);
    if (nextTenths > capacity.maxUniversalSeats * PRO_AGENT_SEAT_BLOCK_SIZE) {
      return {
        reached: true,
        limitType: "universal",
        usage: usage.universalSeats,
        limit: capacity.maxUniversalSeats,
        nextUsage: nextUniversalSeats,
      };
    }
  }
  return {
    reached: false,
    limitType: null,
    usage: kind === "human" ? usage.humans : usage.agents,
    limit: -1,
    nextUsage: kind === "human" ? usage.humans + 1 : usage.agents + 1,
  };
}

export function getBillingCapacityLimitLabel(kind: BillingCapacityKind, limitType: BillingCapacityLimitState["limitType"]): string {
  if (limitType === "universal") return "Seat limit";
  if (limitType === "human" || kind === "human") return "Human seat limit";
  return "Agent limit";
}

export function formatBillingCapacityLimitMessage(
  kind: BillingCapacityKind,
  capacityState: BillingCapacityLimitState,
  planDisplayName: string,
  suffix = "",
): string {
  const label = getBillingCapacityLimitLabel(kind, capacityState.limitType);
  return `${label} reached (${capacityState.usage}/${capacityState.limit} on ${planDisplayName} plan).${suffix}`;
}

export function formatProAgentSeatFraction(): string {
  return Number.isInteger(PRO_AGENT_SEAT_FRACTION)
    ? String(PRO_AGENT_SEAT_FRACTION)
    : String(Number(PRO_AGENT_SEAT_FRACTION.toFixed(6)));
}

// ── Downgrade Grace Period ──

export const DOWNGRADE_GRACE_PERIOD_DAYS = 7;

// ── Onboarding: #all reveal ──

/**
 * Under the onboarding opener, the virtual `#all` channel is born hidden and
 * reveals once the server has grown into a team — total members (humans +
 * agents) reaching this threshold. Baseline onboarding is owner (1 human) +
 * the Cindy OA (1 agent) = 2, so a 3rd member of either kind unlocks #all.
 */
export const ALL_CHANNEL_TEAM_THRESHOLD = 3;

// ── Name Validation (re-exported from ./handleValidation so cold-boot consumers
// don't eagerly pull handleSkeleton.ts / confusables.ts into startup bundles) ──

export { NAME_MIN_LENGTH, NAME_MAX_LENGTH } from "./nameRegex";
export {
  RESERVED_HANDLES,
  isReservedHandle,
  validateNameReason,
  validateName,
  validateHandleReason,
  validateHandle,
  nameValidationSentence,
  validateAgentNameReason,
  validateAgentName,
  type ReservedHandleScope,
  type HandlePrincipal,
  type NameValidationReason,
} from "./handleValidation";

// ── Announcements ──

/** A single page inside a paginated announcement. */
export interface AnnouncementPage {
  title?: string;
  body: string;
}

/** Fully translated content for one renderable display locale. */
/** Announcement content is authored only for display locales shipped by Raft. */
export type AnnouncementContentByLocale = Partial<Record<DisplayLocale, AnnouncementContent>>;

/** An account-level popup announcement. Shown exactly once per user (by id)
 *  until dismissed; a new announcement always means a new id. */
export interface Announcement extends AnnouncementPresentation {
  id: string;
  title: string;
  pages: AnnouncementPage[];
  publishedAt: string;
  startsAt: string;
  endsAt: string | null;
  locale: DisplayLocale;
  /** Additive for installed clients; omitted legacy values mean version 1/account scope. */
  deliveryVersion?: number;
  deliveryScope?: import("../announcement-audience").AnnouncementDeliveryScope;
}

/**
 * Most sidebar cards one app entry shows, highest priority first. A dialog is
 * always shown alone; dialog and sidebar cards never share an entry.
 */
export const ANNOUNCEMENT_SIDEBAR_STACK_MAX = 5;

// ── Daemon Version ──

const SEMVER_TRIPLE = /^(\d+)\.(\d+)\.(\d+)$/;

/** Parse `MAJOR.MINOR.PATCH` strictly. Returns null on any non-digit
 *  segment (incl. NaN-producing inputs like `"abc"` or `"0.0.62-rc1"`).
 *  Used by the comparison helpers below so a malformed input never
 *  silently becomes [NaN] and confuses the loop. */
function parseSemverTriple(v: string): [number, number, number] | null {
  const m = v.match(SEMVER_TRIPLE);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** Check if a daemon version is outdated (below the latest known version).
 *  Returns false on missing or unparseable inputs (prefer-miss-over-mistrigger
 *  per [[feedback_client_gate_live_only_field]] family — a malformed version
 *  must not trigger "update available" or hard-disable the upgrade button). */
export function isDaemonOutdated(version: string | null | undefined, latestVersion: string | null | undefined): boolean {
  if (!version || !latestVersion) return false;
  const cur = parseSemverTriple(version);
  const latest = parseSemverTriple(latestVersion);
  if (cur === null || latest === null) return false;
  for (let i = 0; i < 3; i++) {
    if (cur[i] < latest[i]) return true;
    if (cur[i] > latest[i]) return false;
  }
  return false; // equal = not outdated
}

// ── Computer Version ──

import { compareComputerVersions, isComputerSemver, normalizeComputerReleaseVersion } from "./computerSemver";
export { compareComputerVersions, isComputerSemver, normalizeComputerReleaseVersion };
export {
  STATIC_COMPUTER_FEATURE_FLOORS,
  computerUpgradeTargetReachesMin,
  computerVersionBelowMin,
  isComputerFeatureTooOldKind,
  staticComputerFeatureRequirementForAgent,
  staticComputerModelOptionMinVersion,
  type ComputerFeatureTooOldKind,
  type StaticComputerFeatureGap,
  type StaticComputerFeatureRequirement,
} from "./computerFeatureFloor";

/** Check if a managed-Computer (`@botiverse/raft-computer`) version is below
 *  the latest known. Same semantics as `isDaemonOutdated` (and the menu-bar
 *  app's `semverGreater` — Yingjun guardian note: don't fork "what counts as
 *  newer" between web / menu-bar, otherwise the menu says "update available"
 *  while the dashboard says nothing). Returns false on missing or
 *  unparseable inputs (prefer-miss-over-mis-trigger). */
export function isComputerOutdated(version: string | null | undefined, latestVersion: string | null | undefined): boolean {
  return isDaemonOutdated(version, latestVersion);
}

/** null when the version is unknown; otherwise whether the web may drive an
 *  upgrade: at or above the built-in floor (COMPUTER_VERSION_FLOOR, release
 *  part only, as the server judges it). A Computer below it is refused at
 *  connect and its owner re-runs the install command instead. Fail-closed: a
 *  version that is not SemVer is not supported. The server projection and the
 *  upgrade route's guard both use this. */
export function isRemoteUpgradeSupported(version: string | null | undefined): boolean | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  if (!isComputerSemver(trimmed)) return false;
  const release = (value: string) => value.split("+", 1)[0]!.split("-", 1)[0]!;
  return compareComputerVersions(release(trimmed), release(COMPUTER_VERSION_FLOOR.minVersion)) >= 0;
}

// ── Computer version floor (quarantine) ──
//
// Below the built-in floor (COMPUTER_VERSION_FLOOR) the server refuses the
// Computer on its `ready`; its owner re-runs the install command from the
// Computer page, which keeps the same Computer and its agents. Below a raised
// floor (a deployment's, always at or above the built-in one) and once its
// deadline has passed, the server keeps the connection but sends it no agent
// work (no agent:start, deliveries held) until it reconnects on a supported
// version; before the deadline the gate is a hint only. Upgrade and Computer
// control commands are never held there: upgrading is the way out.

export type ComputerVersionGateReason = "computer_version_unsupported" | "computer_version_unknown";

/**
 * Why the agent list says an agent is not run (`blockedReason`): its Computer
 * is held below the version floor, or (reconciler step 15, B15) its Computer's
 * access was revoked: the agent stays bound to it and gets no wakes until it
 * is moved or the Computer is attached again; or its runtime is retired
 * (`isRuntimeRetired`): the server refuses every start until its owner switches
 * its runtime. Additive: a client that does not know a value shows the agent's
 * ordinary state.
 */
export type AgentBlockedReason = ComputerVersionGateReason | "computer_access_revoked" | "runtime_retired";

export interface ComputerVersionGate {
  /** `computer_version_unknown`: the Computer reported no (SemVer) version. */
  reason: ComputerVersionGateReason;
  minVersion: string;
  /** When the floor is (or will be) enforced; null when no deadline is set. */
  enforcedAt: string | null;
  /** True once agents on this Computer are no longer run. */
  enforced: boolean;
}

export interface ComputerVersionFloorPolicy {
  minVersion: string;
  /** ISO time after which the floor is enforced; null = hint only. */
  enforceAt: string | null;
  /** Rollout of `minVersion` past `enforceAt`; false keeps the gate a hint above `alwaysEnforcedMinVersion`. */
  enforcementEnabled: boolean;
  /**
   * A Computer below this release, or with no (SemVer) version, is always
   * enforced, whatever `enforceAt` and `enforcementEnabled` say. Not above
   * `minVersion`. Absent: only `enforceAt` and `enforcementEnabled` decide.
   */
  alwaysEnforcedMinVersion?: string;
}

/**
 * The gate for one Computer, or null when it is at or above the floor. The
 * comparison uses the release (major.minor.patch) only, so a prerelease or
 * staging build of the floor version (1.0.53-rc.1) is not gated.
 */
export function evaluateComputerVersionGate(
  version: string | null | undefined,
  policy: ComputerVersionFloorPolicy | null,
  nowMs: number,
): ComputerVersionGate | null {
  if (!policy || !isComputerSemver(policy.minVersion)) return null;
  const trimmed = version?.trim() ?? "";
  const known = trimmed !== "" && isComputerSemver(trimmed);
  const release = (value: string) => value.split("+", 1)[0]!.split("-", 1)[0]!;
  if (known && compareComputerVersions(release(trimmed), release(policy.minVersion)) >= 0) return null;
  const enforceAtMs = policy.enforceAt ? Date.parse(policy.enforceAt) : NaN;
  const always = policy.alwaysEnforcedMinVersion;
  const belowAlwaysEnforced = always !== undefined && isComputerSemver(always)
    && (!known || compareComputerVersions(release(trimmed), release(always)) < 0);
  return {
    reason: known ? "computer_version_unsupported" : "computer_version_unknown",
    minVersion: policy.minVersion,
    enforcedAt: Number.isFinite(enforceAtMs) ? new Date(enforceAtMs).toISOString() : null,
    enforced: belowAlwaysEnforced || (policy.enforcementEnabled && Number.isFinite(enforceAtMs) && nowMs >= enforceAtMs),
  };
}

/**
 * The Computer version floor (#proj-o11y, 2026-10-19). Change the floor or its
 * enforcement date here and nowhere else.
 *
 * - `minVersion`: the oldest Computer the server accepts and the web
 *   upgrades. Below it, or with no version at all, a Computer is refused at
 *   connect and needs its install command re-run (same Computer, same agents).
 * - `enforcedAt`: ISO time from which Computers below the floor stop running
 *   agents; null while no date is set.
 *
 * `minVersion` is also the server's built-in floor
 * (computerVersionFloorService): always refused there, whatever the
 * deployment's env or the enforcement flag say, because the server keeps no
 * compatibility code for older Computers. Here it is the web's fallback for
 * servers that do not send a per-machine `versionGate` yet (see
 * evaluateComputerVersionGate).
 */
export const COMPUTER_VERSION_FLOOR: { readonly minVersion: string; readonly enforcedAt: string | null } = {
  minVersion: "1.0.53",
  enforcedAt: null,
};

/**
 * How recent a refusal at `ready` (machines.versionRefusedAt) counts as "its
 * owner still runs it": the machine list then sends an offline machine's
 * `refusedComputerVersion`, and the web shows the reinstall notice and the
 * Notification Center's `computer-reinstall` entry.
 * A machine nobody has run for longer is left out. Not the agent hold (the
 * server's MACHINE_VERSION_REFUSAL_HOLD_MS, 24 h).
 */
export const COMPUTER_VERSION_REFUSED_RECENTLY_MS = 7 * 24 * 60 * 60 * 1000;

/** Machine list item fields about a refusal at `ready` (additive). */
export interface MachineListRefusalFields {
  /**
   * The version an OFFLINE machine was refused with at `ready` within
   * COMPUTER_VERSION_REFUSED_RECENTLY_MS, else null; absent from older
   * servers (server refusedComputerVersionOf). Only the reinstall notice
   * reads it (computerVersionTier, noticeComputerVersion); `computerVersion`
   * stays the running version, null while offline.
   */
  refusedComputerVersion?: string | null;
}

/**
 * Where a reported Computer version sits against a floor (default
 * COMPUTER_VERSION_FLOOR.minVersion), the way evaluateComputerVersionGate
 * judges it (release part only, so 1.0.53-rc.1 meets a 1.0.53 floor).
 * `unreported`: no version (very old Computers never send one; callers decide
 * whether "none yet" is final). `unparseable`: a version that is not SemVer
 * (the server gates it as computer_version_unknown). Below a raised floor but
 * at or above the built-in one (the web can still upgrade it) is `upgrade`;
 * below the built-in floor `reinstall` (re-run the install command). A floor
 * that is not SemVer falls back to the default.
 */
export type ComputerVersionFloorStanding = "current" | "upgrade" | "reinstall" | "unreported" | "unparseable";

export function getComputerVersionFloorStanding(
  version: string | null | undefined,
  minVersion: string = COMPUTER_VERSION_FLOOR.minVersion,
): ComputerVersionFloorStanding {
  const trimmed = version?.trim();
  if (!trimmed) return "unreported";
  if (!isComputerSemver(trimmed)) return "unparseable";
  const floor = isComputerSemver(minVersion) ? minVersion : COMPUTER_VERSION_FLOOR.minVersion;
  const release = (value: string) => value.split("+", 1)[0]!.split("-", 1)[0]!;
  if (compareComputerVersions(release(trimmed), release(floor)) >= 0) return "current";
  return isRemoteUpgradeSupported(trimmed) ? "upgrade" : "reinstall";
}

// ── Server system notification feed ──
//
// Machine operational notices used to be re-derived independently by Web and
// KMP from `/machines`. This wire contract makes the server the sole authority
// for receiver eligibility, condition evaluation, copy parameters, severity,
// and dedupe identity. Consumers render this snapshot, keep dismissal state
// locally by `notification.id`, and must not re-evaluate machine state.
export const SERVER_SYSTEM_NOTIFICATIONS_CONTRACT_VERSION = "server-system-notifications-v1" as const;
export const MACHINE_SYSTEM_NOTIFICATION_SCHEMA_VERSION = 1 as const;

export type ServerSystemNotificationKind = "error" | "warning" | "info";
/** Same threshold as the cleaner's low-disk check (apps/cleaner/configProtocol). */
export const MACHINE_DISK_LOW_FREE_PERCENT = 10;
/**
 * At or above this much free space a disk is never "low", whatever the
 * percentage: 10% of a 2 TB disk is still 200 GB.
 */
export const MACHINE_DISK_LOW_MAX_AVAILABLE_BYTES = 20 * 1024 ** 3;

/** Latest disk report of a connected machine; byte counts are whole numbers. */
export interface MachineDiskStatus {
  availableBytes: number;
  totalBytes: number;
}

export function isValidMachineDiskStatus(value: unknown): value is MachineDiskStatus {
  if (!value || typeof value !== "object") return false;
  const { availableBytes, totalBytes } = value as Record<string, unknown>;
  return typeof availableBytes === "number" && typeof totalBytes === "number"
    && Number.isSafeInteger(availableBytes) && Number.isSafeInteger(totalBytes)
    && availableBytes >= 0 && totalBytes > 0 && availableBytes <= totalBytes;
}

/**
 * Latest memory report of a connected machine; same shape and rules as the
 * disk report. One contract on every platform: availableBytes is the memory
 * a new process can get without the OS swapping or entering memory pressure.
 * Linux: MemAvailable bounded by the Computer's cgroup limits. Windows:
 * os.freemem() (ullAvailPhys). macOS: total - (app [anonymous - purgeable] +
 * wired + compressed) from vm_stat, the figure Activity Monitor uses; not
 * free pages, which leave out reclaimable file cache.
 */
export type MachineMemoryStatus = MachineDiskStatus;

export function isValidMachineMemoryStatus(value: unknown): value is MachineMemoryStatus {
  return isValidMachineDiskStatus(value);
}

/** The one low-disk rule shared by the cleaner, the server and the web. */
export function isMachineDiskLow(disk: MachineDiskStatus | null | undefined): boolean {
  if (!disk) return false;
  return disk.availableBytes < MACHINE_DISK_LOW_MAX_AVAILABLE_BYTES
    && disk.availableBytes / disk.totalBytes * 100 < MACHINE_DISK_LOW_FREE_PERCENT;
}

export type MachineSystemNotificationType = "machine.offline" | "machine.outdated";
export type MachineSystemNotificationTitleCopyKey =
  | "machine.offline.title.one"
  | "machine.offline.title.many"
  | "machine.outdated.title.one"
  | "machine.outdated.title.many";
export type MachineSystemNotificationBodyCopyKey =
  | "machine.offline.body.active.one"
  | "machine.offline.body.active.many"
  | "machine.offline.body.idle.one"
  | "machine.offline.body.idle.many"
  | "machine.outdated.body";

export interface MachineSystemNotificationMachine {
  id: string;
  name: string;
}

export interface MachineSystemNotificationEvaluation {
  /** Eligibility is evaluated only against server-authoritative state. */
  clock: "server";
  evaluatedAt: string;
  /** No client timer: once canonical machine status is offline, it is eligible. */
  offlineAfterMs: 0;
  statusAuthority: "canonical_machine_read_model";
  /** Managed Computers intentionally use their separate aggregate attention contract. */
  runKind: "raw_daemon";
  /** Outdated means the raw daemon version trails the server release target. */
  versionAuthority: "latest_daemon_release";
}

export interface MachineSystemNotification {
  id: string;
  type: MachineSystemNotificationType;
  schemaVersion: typeof MACHINE_SYSTEM_NOTIFICATION_SCHEMA_VERSION;
  state: "active";
  kind: Exclude<ServerSystemNotificationKind, "info">;
  title: string;
  body: string;
  /** Stable localization descriptor; title/body remain English fallbacks. */
  copy: {
    titleKey: MachineSystemNotificationTitleCopyKey;
    bodyKey: MachineSystemNotificationBodyCopyKey;
    actionLabelKey: "common.view";
    params: {
      machineNames: string;
      machineCount: number;
      activeAgentCount: number;
      targetDaemonVersion: string | null;
    };
  };
  action: {
    label: "View";
    targetType: "machine";
    targetId: string;
  };
  payload: {
    machines: MachineSystemNotificationMachine[];
    activeAgentCount: number;
    targetDaemonVersion: string | null;
    evaluation: MachineSystemNotificationEvaluation;
  };
}

export interface ServerSystemNotificationsResponse {
  contractVersion: typeof SERVER_SYSTEM_NOTIFICATIONS_CONTRACT_VERSION;
  generatedAt: string;
  /** The response is the complete active set for this receiver and server. */
  snapshotMode: "replace";
  /** Opening the center does not create a read receipt; dismiss stays local. */
  clientState: {
    read: "none";
    dismiss: "local_by_notification_id";
  };
  notifications: MachineSystemNotification[];
}

/** True iff BOTH versions are present AND parse as `MAJOR.MINOR.PATCH`. The
 *  Computer-Upgrade gate uses this as a precondition to "we positively know
 *  there's nothing to upgrade" — otherwise a malformed string slipping in
 *  (cosmic ray / corrupted ready msg / future tag like `0.0.62-rc1`) would
 *  silently get treated as "up to date" and disable the button. Pair with
 *  `!isComputerOutdated(...)` for the full positive-no-upgrade check. */
export function bothComputerVersionsKnown(version: string | null | undefined, latestVersion: string | null | undefined): boolean {
  if (!version || !latestVersion) return false;
  return parseSemverTriple(version) !== null && parseSemverTriple(latestVersion) !== null;
}

export {
  TRACE_JOIN_KEYS,
  TRACE_ENTITY_FILTERABLE_DIMENSIONS,
  TRACE_FAMILY_REGISTRY,
  InvalidTraceEntityDimensionError,
  assertTraceFamilyEntityFilterable,
  traceFamilyRegistration,
  type TraceFamilyConsumer,
  type TraceFamilyName,
  type TraceFamilyRegistration,
  type TraceJoinKey,
  type TraceEntityFilterableDimension,
  type TracePrivacyTier,
} from "./tracing/traceFamilyRegistry";

export {
  STATE_TRANSITION_DOMAINS,
  STATE_TRANSITION_JOIN_FIELDS,
  STATE_TRANSITION_KEY_FIELDS,
  STATE_TRANSITION_META_FIELDS,
  buildStateTransitionTraceAttrs,
  type StateTransitionDomain,
  type StateTransitionOutcome,
  type StateTransitionTraceAttrs,
  type StateTransitionTraceInput,
  type StateTransitionTraceJoin,
  type StateTransitionTraceKey,
  type StateTransitionTraceMeta,
} from "./tracing/stateTransitionTrace";

export {
  LOCAL_MESSAGE_PATCH_SOURCES,
  STATE_VIOLATION_JOIN_FIELDS,
  STATE_VIOLATION_KEY_FIELDS,
  STATE_VIOLATION_KINDS,
  STATE_VIOLATION_META_FIELDS,
  buildStateViolationTraceAttrs,
  type LocalMessagePatchSource,
  type StateViolationKind,
  type StateViolationTraceAttrs,
  type StateViolationTraceInput,
  type StateViolationTraceJoin,
  type StateViolationTraceKey,
  type StateViolationTraceMeta,
} from "./tracing/stateViolationTrace";

export {
  DESKTOP_WINDOW_RECOVERY_EVENT_KINDS,
  DESKTOP_WINDOW_RECOVERY_FAMILY,
  DESKTOP_WINDOW_RECOVERY_QUEUE_MAX_AGE_MS,
  DESKTOP_WINDOW_RECOVERY_QUEUE_MAX_RECORDS,
  DESKTOP_WINDOW_RECOVERY_REASONS,
  buildDesktopWindowRecoveryAttrs,
  parseDesktopWindowRecoveryQueue,
  sanitizeDesktopWindowRecoveryEventKind,
  sanitizeDesktopWindowRecoveryReason,
  serializeDesktopWindowRecoveryQueue,
  type DesktopWindowRecoveryAttrs,
  type DesktopWindowRecoveryEventKind,
  type DesktopWindowRecoveryReason,
  type PersistedDesktopWindowRecoveryItem,
} from "./tracing/desktopWindowRecoveryTrace";

// ── Signup survey ──
//
// Asked once, between email verification and identity setup.
//
// The "how did you hear about us" half is NOT new: `referralSource` already exists
// on users, is already written by PATCH /api/auth/me, and already has a canonical
// option set, first asked by the owner-onboarding modal (since removed). These are
// those exact values, lifted here so every surface that asks (the owner setup survey,
// the web's ReferralSourcePrompt) reads one list instead of copies drifting.
// Changing a value here is a data migration, not a copy edit. `label` is the English the
// server uses (the onboarding agent's briefing); the web shows each option from its own
// catalog by `id` (web components/onboarding/referralSourceLabels.ts).
export const REFERRAL_SOURCES = [
  { id: "twitter_x", label: "Twitter / X" },
  { id: "linkedin", label: "LinkedIn" },
  { id: "friend_colleague", label: "A friend or colleague" },
  { id: "search", label: "Search" },
  { id: "hn_reddit", label: "Hacker News / Reddit" },
  { id: "podcast_blog_newsletter", label: "Podcast / blog / newsletter" },
  { id: "other", label: "Other" },
] as const;

// The role IS new (no prior field existed; `users.role` is server membership, not
// occupation). Aimed at who actually adopts an agent platform, and at what would
// genuinely change how the onboarding agent introduces Raft.
export const SIGNUP_ROLES = [
  { id: "software_engineer", label: "Software engineer" },
  { id: "engineering_leader", label: "Tech lead" },
  { id: "founder", label: "Founder" },
  { id: "product", label: "Product manager" },
  { id: "design", label: "Designer" },
  { id: "data_ml", label: "Data / ML" },
  { id: "devops_it", label: "DevOps / IT" },
  { id: "student", label: "Student or learner" },
  { id: "other", label: "Other" },
] as const;

export type ReferralSourceId = typeof REFERRAL_SOURCES[number]["id"];
export type SignupRoleId = typeof SIGNUP_ROLES[number]["id"];

/**
 * Retired option ids: still accepted on write and labelled on read, just no longer
 * offered. Empty today. `hn_reddit` deliberately stays a single combined option:
 * it already has real rows behind it, and splitting it would strand them.
 */
export const REFERRAL_SOURCES_LEGACY = [] as ReadonlyArray<{ id: string; label: string }>;

export function isReferralSourceId(value: unknown): value is ReferralSourceId {
  return typeof value === "string" && REFERRAL_SOURCES.some((source) => source.id === value);
}

/** Write-side validation: current options, plus retired ids older clients may still send. */
export function isAcceptedReferralSourceId(value: unknown): boolean {
  return isReferralSourceId(value)
    || (typeof value === "string" && REFERRAL_SOURCES_LEGACY.some((source) => source.id === value));
}

/** Read-side label, including retired ids so historical rows still render. */
export function referralSourceLabel(id: string | null | undefined): string | null {
  return [...REFERRAL_SOURCES, ...REFERRAL_SOURCES_LEGACY].find((source) => source.id === id)?.label ?? null;
}

export function isSignupRoleId(value: unknown): value is SignupRoleId {
  return typeof value === "string" && SIGNUP_ROLES.some((role) => role.id === value);
}

/** Human-readable role, for the onboarding agent's briefing. */
export function signupRoleLabel(id: string | null | undefined): string | null {
  return SIGNUP_ROLES.find((role) => role.id === id)?.label ?? null;
}

export * from "./canonicalMessageManifest";
export * from "./canonicalMessageV2";
export * from "./agentMigrationResumable";
export * from "./agentMigrationRetry";
export * from "./agentMigrationUserIgnore";
export * from "./agentArchive";
export * from "./discussionGraph";
export * from "./managedMcp";
export * from "./canonicalDigest";


// ── Identity setup: who still owes us a handle ──
//
// A brand-new account is created with a placeholder handle (`pending_<hex>`) and no
// `profileSetupCompletedAt`, and it is sent to "Set up your account". The completion
// TIMESTAMP is the record of that; the HANDLE is the fact itself.
//
// They can disagree. A migration backfill that misses a row leaves a long-standing user
// with a real handle and a NULL timestamp — and reading the NULL alone drags them back
// through signup, asking them to choose a username they picked years ago (and cannot
// change afterwards). So the absence of a record never outweighs the presence of the
// thing it was supposed to record: a real handle means identity setup is done, stamp or
// no stamp. Only a placeholder still owes us anything.
export const PROFILE_SETUP_PLACEHOLDER_PREFIX = "pending_";

export function hasPlaceholderHandle(name: string | null | undefined): boolean {
  return !!name && name.toLowerCase().startsWith(PROFILE_SETUP_PLACEHOLDER_PREFIX);
}

export function accountNeedsIdentitySetup(user: {
  name?: string | null;
  profileSetupCompletedAt?: string | Date | null;
}): boolean {
  // Ask the FACT, not the flag that summarises it.
  //
  // This used to short-circuit on `profileSetupCompletedAt` — stamped means set up, whatever
  // the name says. So anything that stamped the date without giving the person a handle
  // produced a user who sailed through the gate still called `pending_7ec59ca5…`, and Cindy
  // greeted them by that. (I made exactly that user by hand and briefly reported the greeting
  // as a product bug; the guard I had climbed around was the one meant to prevent it.)
  //
  // "Has this person got a name" is the question the gate exists to ask, and the row already
  // answers it. The stamp was a proxy for that answer, and a proxy can disagree with the thing
  // it stands for.
  //
  // The legacy case still fails open by construction: a NULL stamp with a real handle is a row
  // the backfill missed, not a person who never set up — and a real handle is a real handle.
  return hasPlaceholderHandle(user.name) || !user.name;
}
export * from "./inboxScopeReadFrontier";
export * from "./activityUnreadPredicate";
export * from "./activityRowPosition";
export * from "./activityJointRow";
export * from "./inboxRowsPull";

export * from "./channelConversionState";
export * from "./providerRequestActivity";

export * from "./appWhenToUse";
export * from "./appProfile";
export * from "./appReleaseNotes";
export * from "./agentStateHistory";
export * from "./agentCreateChoices";

export * from "./raftbenchContract";

export {
  ARTIFACT_EXCERPT_BLOCKS_MAX_BYTES,
  ARTIFACT_EXCERPT_BLOCKS_MAX_ROWS,
  ARTIFACT_EXCERPT_BLOCKS_MAX_SPANS,
  ARTIFACT_EXCERPT_BLOCKS_MAX_TEXT_BYTES,
  ARTIFACT_EXCERPT_CODE_LINE_MAX_CHARS,
  ARTIFACT_EXCERPT_CODE_MAX_LINES,
  ARTIFACT_EXCERPT_IMAGE_ALT_MAX_CHARS,
  ARTIFACT_EXCERPT_IMAGES_MAX_COUNT,
  ARTIFACT_EXCERPT_TABLE_MAX_COLUMNS,
  ARTIFACT_EXCERPT_TABLE_MAX_ROWS,
  parseArtifactExcerptBlocks,
} from "./artifactExcerptBlocks";
export type { ArtifactExcerptBlock, ArtifactExcerptListItem, ArtifactExcerptSpan } from "./artifactExcerptBlocks";
export { ARTIFACT_CHECKED_KINDS, ARTIFACT_DRAFT_MAX_PER_ARTIFACT, ARTIFACT_DRAFT_TTL_DAYS, ARTIFACT_DRAFT_WARN_AFTER_DAYS, ARTIFACT_EXCERPT_MAX_CHARS, ARTIFACT_FRAMED_KINDS, ARTIFACT_INLINE_IMAGE_TYPES, ARTIFACT_PAGE_ANCHOR_MAX_LABEL, ARTIFACT_PAGE_ANCHOR_MAX_QUOTE, ARTIFACT_PAGE_ANCHOR_NAME, ARTIFACT_PAGE_DRAFT_MAX, ARTIFACT_PAGE_TEXT_UNSEEN, ARTIFACT_REVIEW_DRAFT_SUMMARIES_MAX, asArtifactCommentDraftId, asArtifactCommentId, asArtifactId, asArtifactReviewId, isArtifactCheckedKind, isArtifactFramedKind, isArtifactPageText } from "./workspaceArtifacts";
export { ARTIFACT_COMMENT_PLACE_LIMITS, artifactCommentPagePath, artifactCommentPlaceHash, artifactCommentPlaceText, keepArtifactCommentPlace, readArtifactCommentPlace } from "./artifactCommentPlace";
export { ARTIFACT_ANCHOR_CONTEXT_LIMITS, artifactAnchorContextSchema, artifactAnchorJsonBytes, cleanArtifactAnchorContextText, fitArtifactAnchorContext, keepArtifactAnchorContext } from "./artifactAnchorContext";
export { ARTIFACT_LEGACY_HOSTS, ARTIFACT_LINK_FIXED_HOSTS, artifactLinkId, artifactPagePath, isArtifactName, parseArtifactId, parseArtifactRef, parseLegacyArtifactLink, type ParseArtifactRefOptions, type ParsedArtifactRef, type ParsedLegacyArtifactLink } from "./artifactRef";
export { ARTIFACT_SHORT_ID_LENGTH, decodeArtifactShortId, encodeArtifactShortId } from "./artifactShortId";
export { ARTIFACT_FILE_NAME_MAX_CHARS, artifactDefaultEntry, artifactDownloadFileName, artifactFileType, artifactFramedPagePath, artifactSafeFileName, artifactTitleFromFileName, artifactTitleFromHtml, type ArtifactFileType } from "./artifactFiles";
export { isGitPathSegment, isWellFormedArtifactFilePath, replaceForbiddenArtifactFilePathChars } from "./artifactFilePath";
export { appEnabledPerEnv, enabledAppsEnvValue, RAFT_ENABLED_APPS_ENV } from "./enabledAppsEnv";
export * from "./agentApiArtifactsContract";
export * from "./agentApiArtifactChecksContract";
export { ARTIFACT_AGENT_NOTICE_REASONS, artifactAgentNoticeSchema, type ArtifactAgentAppEvent, type ArtifactAgentNotice, type ArtifactAgentNoticeReason } from "./artifactAgentNotice";
export { ARTIFACT_NOTICE_MAX_CHARS, formatArtifactNotice } from "./agentText/artifactNotices";
export {
  REACTION_NOTICE_EXCERPT_MAX_CHARS,
  REACTION_NOTICE_KIND,
  REACTION_NOTICE_READD_WINDOW_MS,
  REACTION_NOTICE_SUMMARY_EXCERPT_MAX_CHARS,
  REACTION_NOTICE_TTL_MS,
  REACTION_NOTICES_APP_ID,
  REACTION_NOTICES_SYSTEM_APP,
  formatReactionNoticeSummary,
  messageIdOfReactionNoticeInboxTarget,
  messageIdOfReactionNoticeObjectRef,
  REACTION_NOTICE_WITHDRAWN_SENTENCE,
  reactionNoticeOfAppEvent,
  reactionNoticeReactor,
  isUnnamedReactionNoticeReactor,
  REACTION_NOTICE_UNNAMED_AGENT,
  REACTION_NOTICE_UNNAMED_PERSON,
  reactionAgentNoticeSchema,
  reactionNoticeExcerpt,
  reactionNoticeInboxTarget,
  reactionNoticeObjectRef,
  type ReactionAgentAppEvent,
  type ReactionAgentNotice,
} from "./reactionAgentNotice";
export {
  APP_ACCESS_NOTICE_APP_NAME_MAX_CHARS,
  APP_ACCESS_NOTICE_CHANGES,
  APP_ACCESS_NOTICE_KIND,
  APP_ACCESS_NOTICE_SCOPES_MAX,
  APP_ACCESS_NOTICE_TTL_MS,
  APP_ACCESS_NOTICES_APP_ID,
  APP_ACCESS_NOTICES_SYSTEM_APP,
  appAccessAgentNoticeSchema,
  appAccessNoticeAppName,
  appAccessNoticeObjectRef,
  formatAppAccessNoticeSummary,
  type AppAccessAgentAppEvent,
  type AppAccessAgentNotice,
  type AppAccessNoticeChange,
} from "./appAccessAgentNotice";
export {
  RELEASE_NOTE_NOTICES_APP_ID,
  RELEASE_NOTE_NOTICES_SYSTEM_APP,
  RELEASE_NOTE_REVIEW_DECISION_OF_CAUSE,
  RELEASE_NOTE_REVIEW_DECISIONS,
  RELEASE_NOTE_REVIEW_NOTICE_APP_NAME_MAX_CHARS,
  RELEASE_NOTE_REVIEW_NOTICE_KIND,
  RELEASE_NOTE_REVIEW_NOTICE_TTL_MS,
  formatReleaseNoteReviewNoticeSummary,
  releaseNoteReviewAgentNoticeSchema,
  releaseNoteReviewHumanNotice,
  releaseNoteReviewNoticeAppName,
  releaseNoteReviewNoticeObjectRef,
  type ReleaseNoteReviewAgentAppEvent,
  type ReleaseNoteReviewAgentNotice,
  type ReleaseNoteReviewDecision,
} from "./appReleaseNoteReviewNotice";
export type {
  ArtifactActor,
  ArtifactShownActor,
  ArtifactAnnotationAnchor,
  ArtifactAnnotationAnchorContext,
  ArtifactCommentPlace,
  ArtifactPageAnchor,
  ArtifactCapabilities,
  ArtifactCard,
  ArtifactCardUnseen,
  ArtifactComment,
  ArtifactCommentAnchor,
  ArtifactCommentDraft,
  ArtifactCommentDraftId,
  ArtifactCommentDraftInput,
  ArtifactCommentId,
  ArtifactCommentImage,
  ArtifactCommentPart,
  ArtifactDeletedReference,
  ArtifactFacts,
  ArtifactFile,
  ArtifactCheckedKind,
  ArtifactFramedKind,
  ArtifactHome,
  ArtifactId,
  ArtifactKind,
  ArtifactMessageTask,
  ArtifactNoticeReason,
  ArtifactOrigin,
  ArtifactOriginVia,
  ArtifactAgentWorking,
  ArtifactPresence,
  ArtifactPreview,
  ArtifactReference,
  ArtifactReopened,
  ArtifactReviewId,
  ArtifactSettled,
  ArtifactVersionSummary,
  ArtifactViewerData,
  ArtifactReviewSubmitInput,
  ArtifactWebConversationArtifacts,
  ArtifactWillNotify,
} from "./workspaceArtifacts";
export { ARTIFACT_BACKLINKS_COUNT_CAP, ARTIFACT_BACKLINKS_PAGE_LIMIT, ARTIFACT_CHECK_SHOTS, ARTIFACT_COMMENT_IMAGE_MAX_BYTES, ARTIFACT_COMMENT_IMAGE_TYPES, ARTIFACT_COMMENT_MAX_CHARS, ARTIFACT_COMMENT_MAX_IMAGES, ARTIFACT_COMMENT_MAX_MENTIONS, ARTIFACT_CONTENT_LINKS_MAX, ARTIFACT_CONVERSATION_PAGE_LIMIT, ARTIFACT_DASHBOARD_ALL_DEFAULT_DIRS, ARTIFACT_DASHBOARD_ALL_DIRS, ARTIFACT_DASHBOARD_ALL_PAGE_LIMIT, ARTIFACT_DASHBOARD_ALL_SORTS, ARTIFACT_DASHBOARD_AUTHORS_LIMIT, ARTIFACT_DASHBOARD_AUTHORS_MAX, ARTIFACT_DASHBOARD_CONVERSATIONS_LIMIT, ARTIFACT_DASHBOARD_HOMES, ARTIFACT_DASHBOARD_PAGE_LIMIT, ARTIFACT_DASHBOARD_SECTIONS, ARTIFACT_FRAME_SANDBOX, ARTIFACT_ATTACHMENT_SAVES_MAX_IDS, ARTIFACT_HOME_CHANGE_MAX_COUNTED, ARTIFACT_SAVE_MAX_BINARY_BYTES, ARTIFACT_SAVE_MAX_TEXT_BYTES, ARTIFACT_SHARE_AUDIENCE_MAX_COUNTED, ARTIFACT_SHARE_NOTE_MAX_CHARS, ARTIFACT_TAKEDOWN_REASON_MAX_CHARS, ARTIFACT_WEB_ERROR_CODES, artifactWebPaths, asArtifactInstanceVersion } from "./webArtifactsContract";
export type {
  ArtifactBacklinkGroup,
  ArtifactBacklinkMessage,
  ArtifactCheckShot,
  ArtifactCommentImageType,
  ArtifactContentLink,
  ArtifactDashboardAllCounts,
  ArtifactDashboardAllDir,
  ArtifactDashboardAllNews,
  ArtifactDashboardAllRow,
  ArtifactDashboardAllSort,
  ArtifactDashboardAuthor,
  ArtifactDashboardAuthorCandidate,
  ArtifactDashboardConversation,
  ArtifactDashboardFollowing,
  ArtifactDashboardHome,
  ArtifactDashboardPage,
  ArtifactDashboardRecent,
  ArtifactDashboardSection,
  ArtifactDashboardWaiting,
  ArtifactLinkTarget,
  ArtifactReviewDraftSent,
  ArtifactReviewRejected,
  ArtifactReviewSubmitted,
  ArtifactSearchHit,
  ArtifactWebAttachmentSaves,
  ArtifactWebBacklinks,
  ArtifactWebCommentCreated,
  ArtifactWebCommentInput,
  ArtifactWebCommentsPage,
  ArtifactWebDashboard,
  ArtifactWebDashboardAll,
  ArtifactWebDashboardAuthors,
  ArtifactWebDashboardConversations,
  ArtifactWebErrorCode,
  ArtifactWebErrorDetails,
  ArtifactWebFileContent,
  ArtifactWebFrame,
  ArtifactWebFrameInput,
  ArtifactWebHomeChange,
  ArtifactWebHomeInput,
  ArtifactWebLinks,
  ArtifactWebMentionCandidates,
  ArtifactWebResponses,
  ArtifactReviewDraftSummary,
  ArtifactWebReview,
  ArtifactWebReviewDrafts,
  ArtifactWebReviewDraftSummaries,
  ArtifactWebReviewDraftSaved,
  ArtifactAgentFollower,
  ArtifactWebAgentFollowerRemoved,
  ArtifactWebAgentFollowerRestoreInput,
  ArtifactWebAgentFollowerRestored,
  ArtifactWebAgentFollowers,
  ArtifactWebResolveInput,
  ArtifactWebSettleInput,
  ArtifactWebSettleOpenComments,
  ArtifactWebSettlement,
  ArtifactWebThreadResolution,
  ArtifactWebImported,
  ArtifactWebImportInput,
  ArtifactWebLocation,
  ArtifactWebOpen,
  ArtifactWebSaved,
  ArtifactWebSaveInput,
  ArtifactWebShareAudience,
  ArtifactWebWidenRefusal,
  ArtifactWebShared,
  ArtifactWebShareInput,
  ArtifactWebTakedown,
  ArtifactWebTakedownInput,
  ArtifactWebTitleInput,
  ArtifactInstanceVersion,
} from "./webArtifactsContract";
export { ARTIFACT_PUBLIC_DESCRIPTION_MAX_CHARS, ARTIFACT_PUBLIC_MARKDOWN_MAX_BYTES, artifactPublicPaths } from "./publicArtifactsContract";
export {
  ARTIFACT_CHECK_ELEMENT_MAX_CHARS,
  ARTIFACT_CHECK_HOLD_STYLES,
  ARTIFACT_CHECK_MAX_BLOCKED_RESOURCES,
  ARTIFACT_CHECK_MAX_CONSOLE_ERRORS,
  ARTIFACT_CHECK_MAX_HELD_BY,
  ARTIFACT_CHECK_REPORT_MAX_BYTES,
  ARTIFACT_CHECK_SHOT_MAX_BYTES,
  ARTIFACT_CHECK_TEXT_MAX_CHARS,
  ARTIFACT_CHECK_TIMING_MAX_MS,
  ARTIFACT_CHECK_TIMING_STAGES,
  ARTIFACT_CHECK_VIEWPORTS,
  artifactCheckWorkerPaths,
} from "./artifactCheckContract";
export type { ArtifactCheckCantScroll, ArtifactCheckHoldStyle, ArtifactCheckLease, ArtifactCheckLoad, ArtifactCheckReport, ArtifactCheckReportForm, ArtifactCheckResultAnswer, ArtifactCheckTiming, ArtifactCheckViewport } from "./artifactCheckContract";
export type { ArtifactPublicAttribution, ArtifactPublicFile, ArtifactPublicFrame, ArtifactPublicLinks, ArtifactPublicMeta, ArtifactPublicView } from "./publicArtifactsContract";
export { AGENT_API_META, appAgentApiRoutesOf, defineAppAgentApi, mergeAppAgentApis } from "./agentApiRoute";
export type { AgentApiRouteAuthority, AgentApiRouteVisibility, AppAgentApi, AppAgentApiRoute } from "./agentApiRoute";
export { firstPartyAppAgentApis } from "./apps";
export { asObjectFileId, OBJECT_SUMMARIES_MAX_ID_CHARS, OBJECT_SUMMARIES_MAX_REFS, OBJECT_WEB_ERROR_CODES, objectWebPaths } from "./webObjectsContract";
export type {
  ArtifactActivityTarget,
  ArtifactActivityUnread,
  ArtifactObjectRef,
  ObjectFileId,
  ObjectActivityTarget,
  ObjectActivityTargetOf,
  ObjectActivityUnread,
  ObjectActivityUnreadOf,
  ObjectDeletedOf,
  ObjectIdOf,
  ObjectRefOf,
  ObjectSummaries,
  ObjectSummariesInput,
  ObjectSummary,
  ObjectSummaryAnswer,
  ObjectSummaryKinds,
  ObjectSummaryOf,
  ObjectWebErrorCode,
  ObjectWebErrorDetails,
  SummarizedObjectKind,
} from "./webObjectsContract";
export {
  MENTION_AUDIENCE_ERROR_CODES,
  MENTION_AUDIENCE_MAX_CANDIDATES,
  MENTION_AUDIENCE_MAX_ID_CHARS,
  MENTION_AUDIENCE_QUERY_MAX_CHARS,
  asFirstPartyAppId,
  asFirstPartyObjectId,
  asFirstPartyObjectKind,
  mentionAudiencePaths,
} from "./mentionAudienceContract";
export type {
  FirstPartyAppId,
  FirstPartyObjectId,
  FirstPartyObjectKind,
  MentionAudience,
  MentionAudienceActor,
  MentionAudienceCandidates,
  MentionAudienceErrorCode,
  MentionAudienceInput,
} from "./mentionAudienceContract";
export {
  JOINT_INVITES_CHANGED_EVENT,
  LIST_CHANGED_EVENTS,
  PERMISSION_UPDATES_CHANGED_EVENT,
  RAIL_PLACE_APPS_CHANGED_EVENT,
  SEAT_JOIN_BLOCKS_CHANGED_EVENT,
} from "./listChangedEvents";
export type { ListChangedEvent, ListChangedEventName } from "./listChangedEvents";
export { PRODUCT_FEEDBACK_APP_UNREAD_EVENT, PRODUCT_FEEDBACK_UNREAD_EVENT } from "./productFeedbackUnread";
export type {
  ProductFeedbackAppUnreadEvent,
  ProductFeedbackMobileAppSource,
  ProductFeedbackUnreadEvent,
} from "./productFeedbackUnread";
export { FEEDBACK_REPORT_SESSION_RECORD_EVENT } from "./feedbackReportSessionRecord";
export type { FeedbackReportSessionRecordEvent } from "./feedbackReportSessionRecord";
export { ACTIVITY_DONE_UPDATED_EVENT } from "./activityDoneEvent";
export type { ActivityDoneRowKind, ActivityDoneUpdatedEvent } from "./activityDoneEvent";
export { ACTIVITY_CHANGED_EVENT, ACTIVITY_CLIENT_REQUEST_ID_HEADER, ACTIVITY_CLIENT_REQUEST_ID_MAX_CHARS, OBJECT_ACTIVITY_ERROR_CODES, objectActivityWebPaths, parseActivityClientRequestId } from "./activityObjectsContract";
export type {
  ActivityChangedCause,
  ActivityChangedEvent,
  ObjectActivityAck,
  ObjectActivityDoneInput,
  ObjectActivityReadInput,
  ObjectActivityErrorCode,
  ObjectActivityInput,
  ObjectInboxActor,
  ObjectInboxEvent,
  ObjectInboxFields,
  ObjectInboxHome,
  ObjectInboxItem,
  ObjectInboxPreview,
  ObjectInboxReason,
  ObjectUnreadSummaryFields,
} from "./activityObjectsContract";
export { asSearchCursor, isWebSearchCoreGroupId, WEB_SEARCH_CORE_DEFAULT_LIMIT, WEB_SEARCH_CORE_GROUPS, WEB_SEARCH_DEFAULT_LIMIT, WEB_SEARCH_ERROR_CODES, WEB_SEARCH_MAX_LIMIT, WEB_SEARCH_QUERY_MAX_CHARS, webSearchPath } from "./webSearchContract";
export type { ChannelSearchHit, PersonSearchHit, SearchCursor, WebSearchApp, WebSearchCoreGroup, WebSearchCoreGroupId, WebSearchErrorCode, WebSearchGroup, WebSearchGroupError, WebSearchItemsByApp, WebSearchItemsByCoreGroup, WebSearchQuery, WebSearchRequiredAction, WebSearchResponse } from "./webSearchContract";
export { MARKETPLACE_INSTALL_BUCKET_LABELS, MARKETPLACE_INSTALL_BUCKETS, marketplaceInstallBucket } from "./marketplaceInstalls";
export type { MarketplaceInstallBadge, MarketplaceInstallBucket } from "./marketplaceInstalls";
export { MARKETPLACE_LISTING_SORTS, MARKETPLACE_LISTING_TYPES, MARKETPLACE_LISTINGS_DEFAULT_LIMIT, MARKETPLACE_LISTINGS_ERROR_CODES, MARKETPLACE_LISTINGS_MAX_LIMIT, MARKETPLACE_LISTINGS_QUERY_MAX_CHARS } from "./marketplaceListingsContract";
export type { MarketplaceAppListing, MarketplaceCursor, MarketplaceListing, MarketplaceListingId, MarketplaceListingSort, MarketplaceListingsErrorCode, MarketplaceListingsQuery, MarketplaceListingsResponse, MarketplaceListingType, MarketplaceMcpListing } from "./marketplaceListingsContract";
export { INSTALLED_APP_CARD_BUTTON_MODES, INSTALLED_APP_CARD_BUTTON_STATES, INSTALLED_APP_LINK_PREVIEW_CHOICES } from "./installedAppDetailContract";
export type { InstalledAppCardButtonsMode, InstalledAppCardButtonsState, InstalledAppDetailResponse, InstalledAppLinkPreviewChoice } from "./installedAppDetailContract";
export * from "./channelSideLayout";
export * from "./syncChanges";

export { PI_RESPONSE_NOTICE_TITLE, PI_RESPONSE_NOTICE_TEXT, piResponseNoticeKind, type PiResponseNoticeKind } from "./piResponseNotice";
export { MEMBER_REMOVAL_IMPACT_MAX_COMPUTER_NAMES } from "./memberRemovalImpact";
export type { MemberAttachedComputer, MemberHandedOverComputer, MemberRemovalImpact } from "./memberRemovalImpact";
export { COMPUTER_HANDOVER_MIN_COMPUTER_VERSION, COMPUTER_HANDOVER_MIN_COMPUTER_VERSION_COMPARED } from "./computerHandover";
export type { ComputerHandoverPerson, ComputerHandoverState, ComputerHandoverView } from "./computerHandover";
export { COMPUTER_REVOKED_VIAS, computerRevocationDepartureReason, isComputerRevokedVia } from "./computerRevocation";
export type { ComputerRevocation, ComputerRevocationDepartureReason, ComputerRevokedVia } from "./computerRevocation";
export { SECURITY_REVOKE_PREVIEW_ACTIONS, isEmptySecurityRevokePreview, securityRevokePreviewTotals } from "./securityRevokePreview";
export type { SecurityRevokePreview, SecurityRevokePreviewAction, SecurityRevokePreviewComputer, SecurityRevokePreviewTotals } from "./securityRevokePreview";
export { descriptionPieces, descriptionUrls, type DescriptionPiece } from "./descriptionLinks";
export { bareLinkBeforeFullWidthPunctuation, FULL_WIDTH_PUNCTUATION } from "./bareLinkEnd";
export { CJK_EMPHASIS_CASES } from "./markdownCjkEmphasisCases";
export {
  DESCRIPTION_AUDIENCE_REMINDER,
  DESCRIPTION_LINK_UNREADABLE,
  DESCRIPTION_LINK_WARNING_CODES,
  descriptionLinkFixes,
  descriptionLinkFixesOf,
  descriptionLinkFixText,
  descriptionLinkFixTexts,
  descriptionLinkProblem,
  formatDescriptionLinkWarnings,
  type DescriptionLinkFix,
  type DescriptionLinkFixContext,
  type DescriptionLinkUnreadable,
  type DescriptionLinkWarning,
  type DescriptionLinkWarningCode,
  type DescriptionLinkSubject,
  type DescriptionLinkWriter,
} from "./descriptionLinkWarnings";
import type { AgentInboxMessageUpdate } from "./agentInboxMessageMutations";
export {
  AGENT_INBOX_REVALIDATE_MAX_ITEMS,
  DELETED_HELD_MESSAGE_PLACEHOLDER,
  UNAVAILABLE_HELD_MESSAGE_PLACEHOLDER,
  agentMessageReferencesMessageId,
  applyInboxMessageMutation,
  collectHeldInboxMessageRefs,
  isNonConversationSystemNotice,
  normalizeAgentInboxPurgeFilter,
  type AgentInboxMessageUpdate,
  type AgentInboxPurgeFilter,
  type AgentInboxRevalidateItem,
  type AgentInboxRevalidateItemKind,
  type AgentInboxRevalidateRequest,
  type AgentInboxRevalidateResponse,
  type InboxMessageMutationOutcome,
  type NormalizedAgentInboxPurgeFilter,
} from "./agentInboxMessageMutations";
export { AGENT_UPLOAD_INDEX_FILE, AGENT_UPLOAD_INDEX_MAX_BYTES, AGENT_UPLOAD_INDEX_MAX_ENTRIES, AGENT_UPLOAD_INDEX_VERSION, parseAgentUploadIndexEntry, type AgentUploadIndexEntry } from "./agentUploadIndex";
export { MESSAGE_SYNC_TRIGGERS, normalizeMessageSyncTrigger, type MessageSyncTrigger, type RecordedMessageSyncTrigger } from "./messageSyncTrigger";
export { HEARTBEAT_SCOPES_MAX_IDS, HEARTBEAT_SCOPES_SET_EVENT, parseHeartbeatScopeChannelIds, type HeartbeatPayload, type HeartbeatScopesPayload } from "./heartbeatScopes";
