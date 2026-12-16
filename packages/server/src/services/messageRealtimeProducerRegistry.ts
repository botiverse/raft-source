import type { messages } from "../db/schema";
import * as messageService from "./messageService";

/**
 * Closed registry of every `message:new` / `message:updated` producer surface
 * (slock#4593). Each entry pins event / audience / authority / applyTarget /
 * presence and the post-projection payload key set. The registry test
 * (messageRealtimeEvents.contract.test.ts) enforces marker<->callsite bijection against
 * source; the canonical manifest producer test (canonicalMessageManifest.
 * producer.test.ts) enforces G6 reverse closure: every payload key must be
 * canonical or explicitly excluded in the manifest ledger.
 */
// Author edits and deletions use the two action-card.updated emit sites.
// Other message:updated producers may omit bodyRevision.
export type ProducerRegistryEntry = {
  id: string;
  event: "message:new" | "message:updated";
  audience: string;
  authority: string;
  applyTarget: string;
  presence: string;
  payloadKeys: readonly string[];
  /**
   * `message:updated` only: how a client that was not listening learns of the
   * change (RFC 082 §4.4, messageChangeLog.ts). `writers` names each
   * `path#function` that writes the message's change_log row for a change
   * this producer pushes (the contract test checks each calls
   * logMessageChanged / logMessageChangedById); `none` says why there is no
   * row. A new producer without one fails messageRealtimeEvents.contract.test.ts.
   */
  changeLog?: { writers: readonly string[] } | { none: string };
};

const REACTION_CHANGE_LOG = { writers: ["services/messageReactionService.ts#mutateMessageReactionInTransaction"] } as const;
const ACTION_CARD_CHANGE_LOG = {
  writers: [
    "services/actionCardsService.ts#emitActionCardMessageUpdated",
    "services/messageMutationService.ts#editMessage",
    "services/messageMutationService.ts#deleteMessage",
  ],
} as const;

type TypeEqual<A, B> = (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false;
type AssertTrue<T extends true> = T;
type ArrayKeys<T extends readonly string[]> = T[number];
type MessageRowKeys = Extract<keyof typeof messages.$inferSelect, string>;
// The system-message provenance columns (causal actor, subtype, countsUnread,
// agentOnly, quietForPeople) ride rich `message:new` rows as additive undeclared fields web's
// live unread reads (packages/web/src/store/inboxInPlaceUnread.ts); they are
// not manifest payload keys.
type StorageOnlyMessageSocketKey = "agentSendKey" | "searchText" | "searchVector" | "senderHandle" | "serverId" | "causalActorType" | "causalActorId" | "systemSubtype" | "countsUnread" | "agentOnly" | "quietForPeople" | "senderTimezone" | "senderOrigin" | "sentByWorkerLaunchId" | "systemParts";
type HydratedMessageContextPayload =
  Omit<NonNullable<Awaited<ReturnType<typeof messageService.getMessageContext>>>["messages"][number], StorageOnlyMessageSocketKey>;
type HydratedMessageContextKeys = Extract<keyof HydratedMessageContextPayload, string>;

export const messageServiceBasePayloadKeys = [
  "actionMetadata",
  "attachments",
  "channelId",
  "commentRef",
  "content",
  "createdAt",
  // RFC 077: the assistant that sent this as its owner, or null.
  "delegatedByAgentId",
  // RFC 077: { id, name, displayName, avatarUrl, deleted } of that assistant, for the label.
  "delegatedBy",
  // RFC 077 PR 2b: set when the owner retracted a delegated message.
  "deletedAt",
  "mutableUntil",
  "editedAt",
  "deletedBy",
  "externalAuthor",
  // People's clients only: where a bridged body names a Slack member picked in
  // Slack (external_projection rows only; agent projections drop it).
  "externalMentionSpans",
  "id",
  "mentions",
  "messageType",
  "randomId",
  "reactions",
  "senderDescription",
  "senderId",
  "senderMembershipStatus",
  "senderName",
  "senderType",
  "seq",
  "taskAssigneeId",
  "taskAssigneeName",
  "taskAssigneeType",
  "taskClaimedAt",
  "taskCompletedAt",
  "taskNumber",
  "taskStatus",
  "taskCurrentProjection",
  "threadId",
  "updatedAt",
  // Raft voice calls: the call that posted this in the agent's name, or null.
  // Agents read it as `posted_by=voice_call` (history reads carry the row).
  "voiceCallId",
] as const;
export const enrichedMessagePayloadKeys = [
  ...messageServiceBasePayloadKeys,
  "conversationContext",
] as const;
export const hydratedMessageUpdatePayloadKeys = messageServiceBasePayloadKeys;
type _HydratedMessageUpdateKeysAreActualPayloadKeys = AssertTrue<
  TypeEqual<ArrayKeys<typeof hydratedMessageUpdatePayloadKeys>, HydratedMessageContextKeys>
>;
type _EnrichedMessageKeysAreHydratedPlusConversationContext = AssertTrue<
  TypeEqual<ArrayKeys<typeof enrichedMessagePayloadKeys>, HydratedMessageContextKeys | "conversationContext">
>;
type _MessageServicePayloadIncludesAllMessageRowColumns = AssertTrue<
  TypeEqual<
    Extract<MessageRowKeys, ArrayKeys<typeof messageServiceBasePayloadKeys>>,
    Exclude<MessageRowKeys, StorageOnlyMessageSocketKey>
  >
>;
export const attachmentCommentPrivacyScrubPayloadKeys = ["channelId", "commentRef", "id"] as const;
export const messageSocketPayloadKeys = [
  "actionMetadata",
  "channelId",
  "content",
  "createdAt",
  "id",
  "messageType",
  "randomId",
  "senderId",
  "senderName",
  "senderType",
  "seq",
  "taskAssigneeId",
  "taskAssigneeName",
  "taskAssigneeType",
  "taskClaimedAt",
  "taskCompletedAt",
  "taskNumber",
  "taskStatus",
  "threadId",
  "updatedAt",
] as const;


export const MESSAGE_REALTIME_PRODUCER_REGISTRY: ProducerRegistryEntry[] = [
  {
    id: "routes/internal.ts#route-internal.reaction-remove.updated#message:updated",
    event: "message:updated",
    audience: "agent-visible message channel room",
    authority: "internal agent reaction removal route after agent/message/channel access checks",
    applyTarget: "hydrated message context update; viewer-scoped attachment comment metadata stripped",
    presence: "channel room only",
    payloadKeys: hydratedMessageUpdatePayloadKeys,
    changeLog: REACTION_CHANGE_LOG,
  },
  {
    id: "routes/internal.ts#route-internal.reaction-add.updated#message:updated",
    event: "message:updated",
    audience: "agent-visible message channel room",
    authority: "internal agent reaction add route after agent/message/channel access checks",
    applyTarget: "hydrated message context update; viewer-scoped attachment comment metadata stripped",
    presence: "channel room only",
    payloadKeys: hydratedMessageUpdatePayloadKeys,
    changeLog: REACTION_CHANGE_LOG,
  },
  {
    id: "routes/messages.ts#route-message.updated.attachment-preview#message:updated",
    event: "message:updated",
    audience: "local channel projection room",
    authority: "direct-upload thumbnail worker after it attaches a generated preview to an already-sent message's attachment",
    applyTarget: "hydrated projected message context update (attachment thumbnailUrl); viewer-scoped attachment comment metadata stripped",
    presence: "channel room only, projected for joint targets",
    payloadKeys: hydratedMessageUpdatePayloadKeys,
    changeLog: { writers: ["services/attachmentThumbnailWorkerService.ts#generate"] },
  },
  {
    id: "routes/messages.ts#route-message.updated.projected#message:updated",
    event: "message:updated",
    audience: "local channel projection room",
    authority: "user message edit/reaction route, and the agent API reaction handler, after message/channel access checks",
    applyTarget: "hydrated projected message context update; viewer-scoped attachment comment metadata stripped",
    presence: "channel room only, projected for joint targets",
    payloadKeys: hydratedMessageUpdatePayloadKeys,
    changeLog: REACTION_CHANGE_LOG,
  },
  {
    id: "services/messageService.ts#message-service.external-reaction.updated#message:updated",
    event: "message:updated",
    audience: "local channel projection room",
    authority: "durably committed Slack-linked body edit or reaction observation on an active Slack message link, or a committed card message update by its sender (RFC 082, agent API messageCardUpdate)",
    applyTarget: "hydrated projected message context update; viewer-scoped attachment comment metadata stripped",
    presence: "channel room only, projected for joint targets",
    payloadKeys: hydratedMessageUpdatePayloadKeys,
    changeLog: {
      writers: [
        "services/externalInboundWorkerService.ts#processExternalInboundEventOnce",
        "services/externalReactionSyncService.ts#applyExternalReactionObservation",
        "services/messageCardService.ts#applyMessageCardUpdate",
      ],
    },
  },
  {
    id: "services/actionCardsService.ts#action-card.updated.channel#message:updated",
    event: "message:updated",
    audience: "local message channel room",
    authority: "committed author edit or delete after message mutation authorization, or persisted action-card update after app/target access checks",
    applyTarget: "projected current message; author edits and deletions carry bodyRevision as a decimal string",
    presence: "channel room for non-thread target",
    payloadKeys: [...hydratedMessageUpdatePayloadKeys, "bodyRevision"],
    changeLog: ACTION_CARD_CHANGE_LOG,
  },
  {
    id: "services/actionCardsService.ts#action-card.updated.thread-follower#message:updated",
    event: "message:updated",
    audience: "thread follower user room (user-server room for a joint thread)",
    authority: "committed author edit or delete after message mutation authorization, or persisted action-card update after app/target access checks",
    applyTarget: "projected current message; author edits and deletions carry bodyRevision as a decimal string",
    presence: "per-follower user room; scoped to the target's server when the thread has several joint surfaces",
    payloadKeys: [...hydratedMessageUpdatePayloadKeys, "bodyRevision"],
    changeLog: ACTION_CARD_CHANGE_LOG,
  },
  {
    id: "services/actionCardsService.ts#action-card.new.channel#message:new",
    event: "message:new",
    audience: "action-card target channel room",
    authority: "action card service after app/target access checks and persisted carrier message insert",
    applyTarget: "canonical action-card carrier message/actionMetadata projection",
    presence: "channel room for non-thread target",
    payloadKeys: messageSocketPayloadKeys,
  },
  {
    id: "services/actionCardsService.ts#action-card.new.thread-follower#message:new",
    event: "message:new",
    audience: "thread follower user room (user-server room for a joint thread)",
    authority: "action card service after app/target access checks and persisted carrier message insert",
    applyTarget: "canonical action-card carrier message/actionMetadata projection",
    presence: "per-follower user room; scoped to the target's server when the thread has several joint surfaces",
    payloadKeys: messageSocketPayloadKeys,
  },
  {
    id: "services/attachmentCommentService.ts#attachment-comment.privacy-scrub#message:updated",
    event: "message:updated",
    audience: "review channel room",
    authority: "attachment comment creation path after attachment/comment access checks",
    applyTarget: "shared privacy-scrub notification only; no canonical or overlay apply",
    presence: "channel room only",
    payloadKeys: attachmentCommentPrivacyScrubPayloadKeys,
    changeLog: { none: "changes no stored row: it strips viewer-scoped metadata from a just-created comment message, which a client that was away reads by sequence" },
  },
  {
    id: "services/messageService.ts#message-service.system.thread-private-follower#message:new",
    event: "message:new",
    audience: "DM/thread follower user room",
    authority: "system message producer after caller authorization and persistence",
    applyTarget: "canonical system message row enriched for frontend conversation context",
    presence: "per-user room for private thread or DM projections",
    payloadKeys: enrichedMessagePayloadKeys,
  },
  {
    id: "services/messageService.ts#message-service.system.thread-public#message:new",
    event: "message:new",
    audience: "channel room",
    authority: "system message producer after caller authorization and persistence",
    applyTarget: "canonical system message row enriched for frontend conversation context",
    presence: "channel room for public thread parent",
    payloadKeys: enrichedMessagePayloadKeys,
  },
  {
    id: "services/messageService.ts#message-service.system.joint-thread-follower#message:new",
    event: "message:new",
    audience: "joint local thread follower user-server room",
    authority: "system message producer after caller authorization and canonical persistence",
    applyTarget: "canonical system message row projected to joint local thread",
    presence: "per-follower user room scoped to the joint thread projection's server",
    payloadKeys: enrichedMessagePayloadKeys,
  },
  {
    id: "services/messageService.ts#message-service.system.channel#message:new",
    event: "message:new",
    audience: "channel room",
    authority: "system message producer after caller authorization and persistence",
    applyTarget: "canonical system message row enriched for frontend conversation context",
    presence: "channel room for non-thread target",
    payloadKeys: enrichedMessagePayloadKeys,
  },
  {
    id: "services/messageService.ts#message-service.persisted.thread-public#message:new",
    event: "message:new",
    audience: "canonical thread channel room",
    authority: "message send pipeline after channel membership/producer checks and persistence",
    applyTarget: "canonical persisted message row enriched for frontend conversation context",
    presence: "channel room for public thread parent",
    payloadKeys: enrichedMessagePayloadKeys,
  },
  {
    id: "services/messageService.ts#message-service.persisted.channel#message:new",
    event: "message:new",
    audience: "message channel room",
    authority: "message send pipeline after channel membership/producer checks and persistence",
    applyTarget: "canonical persisted message row enriched for frontend conversation context",
    presence: "channel room for non-thread target",
    payloadKeys: enrichedMessagePayloadKeys,
  },
  {
    id: "services/messageService.ts#message-service.persisted.joint-channel-projection#message:new",
    event: "message:new",
    audience: "joint local channel projection room",
    authority: "message send pipeline after channel membership/producer checks and persistence",
    applyTarget: "canonical persisted message row projected to joint local channel",
    presence: "projected local channel room",
    payloadKeys: enrichedMessagePayloadKeys,
  },
  {
    id: "services/messageService.ts#message-service.persisted.thread-private-follower#message:new",
    event: "message:new",
    audience: "private thread follower user room",
    authority: "message send pipeline after channel membership/producer checks and persistence",
    applyTarget: "canonical persisted message row enriched for frontend conversation context",
    presence: "per-follower user room for private thread parent",
    payloadKeys: enrichedMessagePayloadKeys,
  },
  {
    id: "services/messageService.ts#message-service.persisted.joint-thread-follower#message:new",
    event: "message:new",
    audience: "joint local thread follower user-server room",
    authority: "message send pipeline after channel membership/producer checks and persistence",
    applyTarget: "canonical persisted message row projected to joint local thread",
    presence: "per-follower user room scoped to the joint thread projection's server",
    payloadKeys: enrichedMessagePayloadKeys,
  },
  {
    id: "services/taskRealtimeEvents.ts#task-message.updated.projector#message:updated",
    event: "message:updated",
    audience: "task message channel room",
    authority: "helper caller owns route-level authorization and task mutation persistence",
    applyTarget: "allowlisted task message row for chat flow; task* fields are task-domain projection; messageFold=excluded",
    presence: "channel room only",
    payloadKeys: messageSocketPayloadKeys,
    changeLog: { none: "task* fields are the task's: every task change writes a `task` change row (0710_change_log_tasks.sql trigger)" },
  },
];
