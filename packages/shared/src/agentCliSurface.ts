// Every value the agent CLI (packages/cli) imports from shared, re-exported
// from the module that defines it. The CLI imports values only from here
// (types may still come from the root index: `import type` is erased), so its
// bundle never evaluates the root index, which pulls in ~80 modules the CLI
// does not use. An agent `raft` call is a fresh process each time, so what it
// loads is paid on every call. cli/src/sharedImports.test.ts enforces the rule.

export { joinRaftChannelByTarget } from "./agentApiChannelJoin";
export { agentWriteLandingTarget } from "./agentWriteLanding";
export { formatAgentTaskWriteUnseen } from "./agentText/hold";
export { agentApiClientResultFromRaw, createAgentApiClient } from "./agentApiClient";
export { findIntegrationService, findListedIntegrationService } from "./integrations/findService";
export { stripLeadingBom } from "./messageContentBom";
export { appReplyText, formatAppReplyTextBlock, formatAppResultLines, type AppReplyText } from "./integrations/replyText";
export {
  APP_RELEASE_NOTE_BODY_MAX_CHARS,
  APP_RELEASE_NOTE_PENDING_REVIEW_MAX,
  APP_RELEASE_NOTE_REFUSAL_CODES,
  APP_RELEASE_NOTE_TITLE_MAX_CHARS,
  APP_RELEASE_NOTE_WRITES_PER_WINDOW,
} from "./appReleaseNotes";
export {
  AGENT_STATE_HISTORY_MAX_WINDOW_MS,
  AGENT_STATE_HISTORY_NOT_FOUND_CODE,
  AGENT_STATE_HISTORY_WINDOW_INVALID_CODE,
} from "./agentStateHistory";
export {
  AGENT_CREATE_CHOICES_COMPUTER_AMBIGUOUS_CODE,
  AGENT_CREATE_CHOICES_COMPUTER_NOT_FOUND_CODE,
  AGENT_CREATE_CHOICES_FORBIDDEN_CODE,
  AGENT_CREATE_CHOICES_RUNTIME_NOT_OFFERED_CODE,
} from "./agentCreateChoices";
export { AGENT_API_RATE_LIMITED_CODE, agentApiRateLimitedSentence, parseAgentApiRateLimitedBody } from "./agentApiRateLimit";
export { AGENT_API_CLIENT_UPGRADE_REQUIRED_CODE } from "./agentApiClientUpgrade";
export {
  AGENT_API_ATTACHMENT_DOWNLOAD_UNAVAILABLE_MESSAGE,
  AGENT_API_ATTACHMENT_DOWNLOAD_UNAVAILABLE_NEXT_ACTION,
  AGENT_API_EVENTS_ACK_HEADER,
  AGENT_API_EVENTS_ACK_LEASE,
  AGENT_API_INBOX_VIEWS,
  AGENT_INBOX_DISMISS_BEFORE_NEXT_ACTION,
  AGENT_INBOX_READ_MAX_BYTES,
  AGENT_INBOX_READ_MAX_ENTRIES,
  AGENT_READ_PAGE_MAX_BYTES,
  AGENT_INBOX_REMINDER_TARGET_PREFIX,
  AGENT_API_MESSAGE_SEARCH_DEFAULT_LIMIT,
  AGENT_API_MESSAGE_SEARCH_MAX_LIMIT,
  AGENT_API_USER_CHANNELS_DEFAULT_LIMIT,
  AGENT_API_USER_CHANNELS_MAX_LIMIT,
  agentApiActionCardWireSchema,
  agentApiContract,
  buildLegacyAgentApiPath,
  getAgentApiResponseKind,
  parseAgentApiResponse,
} from "./agentApiContract";
export { buildAgentApiRawRoutePath, requestAgentApiRawRoute } from "./agentApiRawClient";
export {
  AGENT_MIGRATION_AGENT_RETRY_WINDOW_MS,
  AGENT_MIGRATION_RETRY_NOTE,
  AGENT_MIGRATION_RETRY_REFUSAL_CODES,
  agentApiMigrationRetryResponseSchema,
} from "./agentMigrationRetry";
export {
  AGENT_CONTEXT_READ_DEFAULT_LIMIT,
  AGENT_CONTEXT_READ_MAX_LIMIT,
  AGENT_CONTEXT_SEARCH_DEFAULT_LIMIT,
  AGENT_CONTEXT_SEARCH_MAX_LIMIT,
  AGENT_CONTEXT_SEARCH_MAX_QUERY_CHARS,
  parseAgentContextQueryAnswerBody,
} from "./agentContextEntries";
export {
  AGENT_API_ARTIFACT_COMMENT_EXCERPT_CHARS,
  AGENT_API_ARTIFACT_ERROR_CODES,
  AGENT_API_ARTIFACT_LIST_DEFAULT_LIMIT,
  AGENT_API_ARTIFACT_LIST_MAX_LIMIT,
  AGENT_API_ARTIFACT_MAX_BINARY_FILE_BYTES,
  AGENT_API_ARTIFACT_MAX_FILES_PER_REQUEST,
  AGENT_API_ARTIFACT_MAX_FILES_PER_VERSION,
  AGENT_API_ARTIFACT_MAX_INLINE_FILE_BYTES,
  AGENT_API_ARTIFACT_MAX_INLINE_REQUEST_BYTES,
  AGENT_API_ARTIFACT_MAX_TEXT_FILE_BYTES,
  AGENT_API_ARTIFACT_RESERVED_NAMES,
  AGENT_API_ARTIFACT_TEXT_CONTENT_MAX_BYTES,
} from "./agentApiArtifactsContract";
export { ARTIFACT_AGENT_WRITES_PER_MINUTE, ARTIFACT_COMMENT_IMAGE_MAX_BYTES, ARTIFACT_COMMENT_IMAGE_TYPE_BYTES, ARTIFACT_COMMENT_IMAGE_UPLOADS_PER_MINUTE, ARTIFACT_COMMENT_MAX_IMAGES, artifactCommentImageTypeOf } from "./artifactCommentLimits";
export { artifactFileType, artifactTitleFromFileName } from "./artifactFiles";
export { isGitPathSegment, isWellFormedArtifactFilePath } from "./artifactFilePath";
export { appEnabledPerEnv, RAFT_ENABLED_APPS_ENV } from "./enabledAppsEnv";
export { artifactLinkId, parseArtifactRef } from "./artifactRef";
export { isThirdPartyEventsTarget, THIRD_PARTY_EVENTS_LABEL } from "./agentInbox";
export { agentInboxAppItemDismissTarget, computerLocalInboxAppOfTarget, formatAgentInboxAppItemLines, formatAgentInboxAppItems } from "./agentInboxApp";
export { agentInboxItemRowFromPendingTarget, agentInboxItemRowNamesReadCommand, agentInboxReadCommand, formatAgentInboxItemRow, formatAgentInboxItemRows } from "./agentInboxItemRow";
export { formatAgentInboxPeopleWaitingShort, formatAgentInboxWaitSince, groupAgentInboxRows, isAgentInboxWaitingRow, layoutAgentInboxRowGroups, orderAgentInboxRows } from "./agentInboxWaiting";
export { formatAgentHistoryMessageLine, formatAgentReadPageCutReason, formatAgentReadWholeCommand, isAgentThreadTargetRef, onlyBodyCut, type AgentHistoryMessageLike } from "./agentReadPage";
export { formatAgentInboxDismissedText, formatAgentInboxReadText, inboxReadEntriesWithTarget, inboxReadExpiredRefusal, type AgentInboxReadEntry, type AgentInboxReadInput } from "./agentInboxReadText";
export {
  formatAgentAttachmentSuffix,
  formatAgentInboxHint,
  formatAgentMessageCardBlock,
  formatAgentMessageCardHeaderFields,
  formatAgentMessageLine,
  formatAgentMessageReactionsLine,
  formatAgentMessages,
  formatAgentMessageTarget,
  formatAgentMessageTaskRef,
  formatAgentSenderHandle,
  formatAgentSenderOriginLabel,
  formatAgentSourceTasksSuffix,
  formatAgentTaskReplySuffix,
  formatAgentTaskAssigneeSuffix,
  formatAgentTaskCurrentProjection,
  formatSenderHandleText,
  agentFormerSenderOf,
  formatAgentFormerSender,
  parseAgentExternalSender,
  foldAgentOneLineText,
  indentAgentBodyContinuationLines,
  parseAgentSenderOrigin,
  quoteAgentOneLineText,
  replaceAgentLineBreaks,
  AGENT_BODY_CONTINUATION_PREFIX,
  AGENT_BODY_LINE_SEPARATOR,
} from "./agentMessageText";
export { PLAIN_CARD_CLOSE_BUTTON_ENABLED } from "./actionCards";
export { formatAgentActionCardList, formatAgentActionCardPosted, formatAgentActionCardView, formatAgentQuestionAnsweredFirst, formatAgentQuestionWithdrawn, formatPreparableOperations, listActionCards, listPreparableOperations, prepareActionCard, questionCardFormAskReasons, viewActionCard, withdrawQuestionCard } from "./agentOps/actions";
export { formatAgentAppConfig } from "./agentOps/apps";
export { CONTEXT_GENERATION_FILENAME, CONTEXT_GENERATION_MAX_BYTES } from "./agentOps/contextGeneration";
export {
  CLI_READ_STATE_FILENAME,
  CLI_READ_STATE_NAMESPACE,
  configuredCliReadStateBase,
  isLocalStateAgentId,
} from "./agentOps/latestReadThread";
export {
  channelCardRev,
  elideSeenSenderDescriptions,
  PASSIVE_RESOURCES,
  peerCardId,
  peerCardRev,
  renderChannelCard,
  renderPeerCard,
  renderSendAttachment,
  windowAttachmentCount,
  senderObservationId,
} from "./agentOps/passiveResources";
export {
  PASSIVE_RENDER_COUNTS_DDL,
  PASSIVE_RENDER_COUNTS_TABLE,
  PASSIVE_RENDER_COUNTS_UPSERT,
  type PassiveRenderKind,
} from "./agentOps/passiveRenderCounts";
export { configuredRaftHome, defaultRaftHomeDirname } from "./agentOps/raftHome";
export { userInfo } from "./agentOps/server";
export { opError, refusalSentence, scopeDeniedSentence } from "./agentOps/outcome";
export { isRouteMissing } from "./refusalCodes";
export { artifactsCheck, artifactsCheckShot, artifactsComment, artifactsCommentImage, artifactsCommentImageUpload, artifactsComments, artifactsDelete, artifactsFile, artifactsFileContent, artifactsList, artifactsMatchQuery, artifactsMove, artifactsPublish, ARTIFACT_NOT_A_PAGE_HOLD_MS, ARTIFACTS_PROBE_GRACE_MS, probeWithin, artifactsRead, artifactsReview, artifactsReviewRefusal, artifactsFollow, artifactsReopen, artifactsResolve, artifactsSaveAttachment, artifactsSettle, artifactsUnfollow, artifactsUnsettle, artifactUploadFailure } from "./agentOps/artifacts";
export { ARTIFACT_PAGE_MANUAL_CONTEXT, artifactHeldListAgainLine, artifactPageManualHint, formatArtifactCheck, formatArtifactCheckWaiting, formatArtifactCommented, formatArtifactCommentImageRefusal, formatArtifactCommentImageSaved, formatArtifactComments, formatArtifactDeleted, formatArtifactDownloaded, formatArtifactError, formatArtifactList, formatArtifactMoved, formatArtifactsAlsoMatch, formatArtifactNothingToPublish, formatArtifactPublished, formatArtifactPulled, formatArtifactRead, formatArtifactReviewCommentImageRefusal, formatArtifactReviewed, formatArtifactReviewTooManyImages, formatArtifactReviewTooManyWrites, formatArtifactSaved, formatArtifactSettlement, formatArtifactSubscription, formatArtifactThreadResolution, formatAttachmentPreferArtifactHold } from "./agentText/artifacts";
export {
  AGENT_UPLOAD_INDEX_FILE,
  AGENT_UPLOAD_INDEX_MAX_BYTES,
  AGENT_UPLOAD_INDEX_MAX_ENTRIES,
  AGENT_UPLOAD_INDEX_VERSION,
  parseAgentUploadIndexEntry,
  type AgentUploadIndexEntry,
} from "./agentUploadIndex";
export { ATTACHMENT_TITLE_SCAN_BYTES, attachmentPrefersArtifact, holdAttachmentForArtifact, type AttachmentArtifactHold } from "./agentOps/attachmentArtifactHold";
export { messageSearchProbesArtifacts } from "./agentOps/search";
export {
  isExternalAgentActivityLegacyStatus,
  isRaftAgentStatus,
  RAFT_AGENT_STATUS_DETAIL_LIMIT,
} from "./agentStatusStandard";
export {
  formatAgentAttachmentComments,
  formatAgentAttachmentDownloaded,
  formatAgentAttachmentUploaded,
} from "./agentText/attachments";
export {
  formatAgentHold,
  formatAgentReviewerIsolationHold,
  heldSendNothing,
  redactAgentHoldForReviewerIsolation,
  renderAgentHoldPreview,
} from "./agentText/hold";
export { formatAgentThreadTargetCheck } from "./agentText/threadTarget";
export { formatMessageDeleted, formatMessageEdited, formatMessageEditTextOnly, type MessageMutationReceipt } from "./agentText/messageChanges";
export { deleteMessage, editMessage } from "./agentOps/messageMutations";
export { AGENT_MESSAGE_CARD_NOT_STORED_NOTICE, formatAgentMessageCardUpdated } from "./agentText/messageCards";
export {
  formatAgentTaskRef,
  formatTaskTargetUseTaskCommand,
  parseAgentTaskRef,
  TASK_TARGET_USE_TASK_COMMAND_ERROR_CODE,
} from "./agentText/taskRef";
export { formatAgentKnowledgeSearchResults, formatAgentKnowledgeStdout } from "./agentText/knowledge";
export {
  AGENT_MENTION_PENDING_MAX_LIMIT,
  formatAgentMentionActionResults,
  formatAgentMentionNotifyRecoveryCommand,
  formatAgentPendingMentionActions,
  formatAgentSenderMentionDeliveries,
  formatAgentDeliveredToAgentsLine,
  formatAgentNotStartedAgentsLines,
  formatAgentNotStartedTaskAssigneeLines,
  formatAgentSendDeliveryLines,
  normalizeAgentMentionActionResults,
  normalizeAgentPendingMentionActions,
  normalizeAgentUnresolvedMentionHandles,
  normalizeAgentDeliveredToAgents,
  normalizeAgentNotStartedAgents,
  toAgentSenderPendingMentionAction,
  toAgentSenderUnresolvedMentionWarning,
} from "./agentText/mentions";
export {
  formatAgentSearchResults,
  neutralizeAgentRaftRefLiterals,
  renderAgentSearchPreviewText,
} from "./agentText/search";
export {
  agentChannelRef,
  formatAgentChannelInfo,
  AGENT_API_IM_MEMBERS_DEFAULT_LIMIT,
  AGENT_API_IM_MEMBERS_MAX_LIMIT,
  formatAgentChannelMembers,
  formatAgentChannelUpdated,
  formatAgentServerAgents,
  formatAgentServerChannels,
  formatAgentServerComputers,
  formatAgentServerHumans,
  formatAgentServerInfo,
  COMPUTERS_UNSUPPORTED_MESSAGE,
  formatAgentServerSummary,
  formatAgentUserInfo,
  formatChannelDeletedWithLastMember,
  formatChannelMemberRoleSet,
  formatLastMemberRefusal,
  LAST_MEMBER_DELETES_CHANNEL,
} from "./agentText/server";
export { CHANNEL_ANNOUNCEMENT_REF_INVALID, channelAnnouncementArtifactId, parseDmAnnouncementTarget } from "./channelAnnouncement";
export {
  claimConflictFormerHolder,
  formatAgentClaimResults,
  formatAgentMyTaskList,
  formatAgentTaskAmended,
  formatAgentTaskAssigned,
  formatAgentTaskConverted,
  formatAgentTaskDeleted,
  formatAgentTaskEarlierDiscussion,
  formatAgentTaskHistory,
  formatAgentTaskList,
  formatAgentTasksCreated,
  formatAgentFollowedTasks,
  formatAgentTaskFollowResult,
  formatAgentTaskHandoff,
  formatAgentTaskReplyCommitted,
  formatAgentTaskReplyReceipt,
  formatAgentTaskReplySent,
  formatAgentTaskShow,
  formatAgentTaskStatusUpdated,
  formatAgentTaskView,
  formatAgentTaskUnclaimed,
  TASK_V2_USE_CREATE_ERROR_CODE,
} from "./agentText/tasks";
export { formatAgentProfile, formatAgentThreadList } from "./agentText/threadsProfile";
export { formatAgentContextRead, formatAgentContextSearch, type AgentContextCommand } from "./agentText/context";
export { ATTACHMENT_UPLOAD_MAX_SIZE_BYTES } from "./attachmentUploadContract";
export { asMessageId } from "./brandedIds";
export { isRaftStructuredMention } from "./agentApiMessageContract";
export { AGENT_LOGIN_INTEGRATION_INVENTORY_PROJECTION } from "./capabilityInventories";
export { currentDate, currentTimeMs, setClockTimeout } from "./clock";
export { createDaemonApiClient } from "./daemonApiClient";
export { buildDaemonApiRawRoutePath } from "./daemonApiRawClient";
export { formatDmPeerRef, isDmPeerKind, parseDmPeerRef, THREAD_TARGET_SUFFIX_RE } from "./dmPeerRef";
export {
  EXTERNAL_AGENT_ACTIVITY_DRAIN_SCHEMA,
  EXTERNAL_AGENT_ACTIVITY_EVENT_SCHEMA,
  EXTERNAL_AGENT_ACTIVITY_INGEST_SCHEMA,
  EXTERNAL_AGENT_ACTIVITY_TEXT_LIMIT,
  EXTERNAL_AGENT_ACTIVITY_TOOL_NAME_LIMIT,
} from "./externalAgentActivity";
export {
  EXTERNAL_AGENT_COMMS_PROTOCOL_VERSION,
  EXTERNAL_AGENT_PROOF_SCHEMA_VERSION,
  EXTERNAL_AGENT_WAKE_EVENT_SCHEMA,
  EXTERNAL_RUNTIME_INTEGRATION_MANIFEST_SCHEMA,
  validateExternalAgentWakeEventEnvelope,
  validateExternalRuntimeIntegrationManifest,
} from "./externalAgentIntegration";
export {
  COLUMN_ZERO_CAPABILITY,
  FORWARDED_RESOLVE_CAPABILITY,
  INBOX_ITEMS_CAPABILITY,
  MESSAGE_UI_CAPABILITY,
  MANUAL_CONTEXT_CAPABILITY,
  hasMessageFramesCapability,
  isMeasuredInFrames,
  MANUAL_INDEX_COMMAND,
  MESSAGE_FRAMES_CAPABILITY,
  PLAN_UPGRADE_CARD_CAPABILITY,
  RAFT_CLIENT_CAPABILITIES_HEADER,
  REMINDER_APP_CLI_CAPABILITY,
  RESOLVE_BODY_PAGES_CAPABILITY,
  validateKnowledgeContext,
} from "./knowledgeContext";
export {
  flattenManagedMcpPromptText,
  formatManagedMcpAccountLabel,
  formatManagedMcpPromptName,
  formatManagedMcpWhoCanConnect,
} from "./managedMcp";
export {
  deriveMessageCardFallback,
  formatMessageCardProblem,
  formatMessageCardUpdateNotice,
  isMessageCardMetadata,
  MESSAGE_CARD_ERROR_CODES,
  MESSAGE_CARD_LIMITS,
  messageCardFallbackProblem,
  messageCardsEqual,
  messageCardStoredContent,
  parseMessageCard,
} from "./messageCard";
export {
  MESSAGE_UI_DISABLED_ERROR,
  MESSAGE_UI_DISABLED_NEXT_STEP,
  MESSAGE_UI_ERROR_CODES,
  MESSAGE_UI_FIX_NEXT_STEP,
  MESSAGE_UI_LIMITS,
  messageUiSourceProblem,
  messageUiTextProblem,
} from "./messageUi";
export { RAFT_CLIENT_VERSION_HEADER } from "./requestOriginHeaders";
export { WORKER_SCOPE_REFUSED_CODE } from "./workerScopeRefusal";
export { localProxyLifecycleCliCode, RAFT_CLI_ENTRY_ENV, RAFT_CLI_ENTRY_HEADER, RAFT_CLI_STABLE_ENTRY } from "./cliStableEntry";
export {
  formatProcExitStatus,
  formatProcMemoryLimitExit,
  formatProcOwnerStopExit,
  formatProcRestartPolicy,
  isValidProcName,
  parseProcRestartPolicy,
  PROC_CAPABILITY,
  PROC_RESTART_CAPABILITY,
  PROC_LOGS_DEFAULT_TAIL,
  PROC_LOGS_FOLLOW_MAX_MS,
  PROC_LOGS_MAX_TAIL,
  PROC_MAX_JOBS_PER_AGENT,
  PROC_NAME_PATTERN,
} from "./procJobs";
export { canonicalizeOAuthClientCategory, OAUTH_CLIENT_CATEGORIES } from "./oauthClientCategories";
export { AGENT_TOKEN_SIGNING_ALGS, isAgentTokenSigningAlg } from "./agentTokenSigningAlg";
export { AGENT_TOKEN_TYPES, isAgentTokenType } from "./agentTokenType";
export { APP_AGENT_ACCESS_MODES, isAppAgentAccessMode } from "./appAgentAccessMode";
export { guideAppCapabilities } from "./raftCliGuide";
export { extractRaftMentionHandles, parseRaftRefTarget, structuredRaftMentionStillAppears } from "./raftRefs";
export { TASK_CLAIM_REASON_ALREADY_CLAIMED_BY_YOU } from "./taskClaimReason";
export { errorClassOf } from "./tracing/index";
export { formatUtcTimestamp } from "./utcTimestamp";
export { asArtifactId, asArtifactReviewId } from "./workspaceArtifacts";
export { formatHint, RAFT_HINTS } from "./agentOps/hint";
export { messageFramesClientCapabilities, raftHoldsLineBreak, raftOneLineValue } from "./agentText/attachedFramesWrite";
export { RAFT_FRAME_BREAKS, RAFT_MESSAGE_FRAMES_WRITING, raftTextHoldsBreak } from "./agentText/attachedFrames";
export { AGENT_ROW_UNPRINTABLE, agentRowHandle, formatAgentRowTexts } from "./agentText/rowText";
export { formatChannelMuteResult } from "./agentOps/channels";
export { TASK_CREATE_STATUSES, isTaskCreateStatus } from "./taskCreateStatus";
export { checkTaskStatusReason } from "./taskStatusReason";
export { checkTaskAssignReason } from "./taskAssignReason";
export { MAX_PROFILE_AVATAR_BYTES } from "./profileAvatar";
export { CONTINUATIONS_PILOT_RUNTIMES } from "./featureFlags";
export { formatDescriptionLinkWarnings } from "./descriptionLinkWarnings";
