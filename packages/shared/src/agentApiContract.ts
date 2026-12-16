import { raftbenchFindingsQuerySchema, raftbenchFindingsResponseSchema, type RaftbenchFindingsQuery, type RaftbenchFindingsResponse } from "./raftbenchContract";
import { raftbenchContextQuerySchema, raftbenchContextResponseSchema, raftbenchReportSchema, raftbenchSubmitResponseSchema, type RaftbenchContextQuery, type RaftbenchContextResponse, type RaftbenchReport, type RaftbenchSubmitResponse } from "./raftbenchContract";
import { z } from "zod";
import { lazySchema } from "./lazySchema";
import { agentApiCreateChoicesQuerySchema, agentApiCreateChoicesReadResponseSchema, type AgentApiCreateChoicesQuery, type AgentApiCreateChoicesResponse } from "./agentCreateChoices";
import { agentApiAgentStateHistoryParamsSchema, agentApiAgentStateHistoryQuerySchema, agentApiAgentStateHistoryResponseSchema, type AgentApiAgentStateHistoryParams, type AgentApiAgentStateHistoryQuery, type AgentApiAgentStateHistoryResponse } from "./agentStateHistory";
import type { RaftHint } from "./agentOps/hint";
import { AGENT_TOKEN_SIGNING_ALGS } from "./agentTokenSigningAlg";
import { AGENT_TOKEN_TYPES } from "./agentTokenType";
import { APP_AGENT_ACCESS_MODES } from "./appAgentAccessMode";
import { APP_RELEASE_NOTE_STATES } from "./appReleaseNotes";
import { DESCRIPTION_LINK_UNREADABLE, DESCRIPTION_LINK_WARNING_CODES } from "./descriptionLinkWarnings";
import { externalProviderCapabilities } from "./externalProviderCapabilities";
import { agentApiMigrationRetryResponseSchema, type AgentApiMigrationRetryResponse } from "./agentMigrationRetry";
import { AGENT_WRITE_LANDINGS } from "./agentWriteLanding";

import { AGENT_API_ROUTE_META, type AgentApiAudience, type AgentApiIdempotency, type AgentApiSideEffect } from "./agentApiRouteMeta";
import {
  actionCardActionSchema,
  integrationRegisterAppOperationSchema,
  integrationUpdateAppRegistrationOperationSchema,
} from "./actionCards";
import { ATTENTION_HINT_SCHEMA } from "./attentionDependencyOracle";
import { asChannelId, asMessageId } from "./brandedIds";
import { channelAnnouncementSchema } from "./channelAnnouncement";
import type { ProfileView, TaskResourceReceipt, TaskStatus } from "./index";
import { AGENT_READ_MEASURED_WRITING_FRAMES, MAX_KNOWLEDGE_CONTEXT_LENGTH, MIN_KNOWLEDGE_CONTEXT_LENGTH } from "./knowledgeContext";
import { TASK_DESCRIPTION_MAX_LENGTH, TASK_TITLE_MAX_LENGTH } from "./taskPermissions";
import { TASK_WAITING_VIA, type TaskWaitingOnYou } from "./taskWaitingOnYou";
import {
  attachmentUploadCapabilitiesSchema,
  attachmentUploadPathParamsSchema,
  attachmentUploadSessionSchema,
  completeAttachmentUploadSessionResponseSchema,
  createAttachmentUploadSessionRequestSchema,
  createAttachmentUploadSessionResponseSchema,
} from "./attachmentUploadContract";
import type { AgentInboxSourceRef } from "./agentInboxApp";
import {
  agentApiRoute as route,
  mergeAppAgentApis,
  type AgentApiBodyOf,
  type AgentApiCapability,
  type AgentApiContractResponse,
  type AgentApiContractRoute,
  type AgentApiMethod,
  type AgentApiParamsOf,
  type AgentApiQueryOf,
  type AgentApiResponseOf,
  type AppAgentApiRoutes,
} from "./agentApiRoute";
import { firstPartyAppAgentApis } from "./apps";
import { IDLE_TASK_REMINDER_ITEM_REASONS, IDLE_TASK_REMINDER_SKIP_REASONS } from "./agentText/idleTaskReminder";
import {
  agentApiFreshnessContextModeSchema,
  agentApiHeldFreshnessResponseSchema,
  agentApiMessageCardUpdateBodySchema,
  agentApiMessageCardUpdateResponseSchema,
  agentApiMessageDeleteResponseSchema,
  agentApiMessageEditBodySchema,
  agentApiMessageEditReadResponseSchema,
  agentApiMessageEditResponseSchema,
  agentApiMessageEnvelopeSchema,
  agentApiExternalSenderSchema,
  agentApiSendBodySchema,
  agentApiSendCommittedResponseSchema,
  agentApiSendV2BodySchema,
  agentApiSendResponseSchema,
  agentApiStructuredMentionSchema,
  agentApiRaftStructuredMentionSchema,
  agentApiTaskCurrentProjectionSchema,
  AGENT_API_EXTERNAL_MESSAGE_FORBIDDEN_AUTHORITY_FIELDS,
  isAgentApiExternalMessageForbiddenAuthorityField,
  type AgentApiHeldFreshnessResponse,
  type AgentApiMessageCardUpdateBody,
  type AgentApiMessageCardUpdateResponse,
  type AgentApiMessageEnvelope,
  type AgentApiSendBody,
  type AgentApiSendV2Body,
  type AgentApiSendResponse,
  agentApiChannelCardSchema,
  agentApiPeerCardSchema,
  agentApiNotStartedAgentSchema,
  type AgentApiChannelCard,
  type AgentApiPeerCard,
} from "./agentApiMessageContract";

export {
  agentApiAttachmentEnvelopeSchema,
  agentApiChannelCardSchema,
  agentApiPeerCardSchema,
  agentApiFreshnessContextModeSchema,
  agentApiHeldFreshnessResponseSchema,
  agentApiMessageCardUpdateBodySchema,
  agentApiMessageCardUpdateResponseSchema,
  agentApiMessageDeleteResponseSchema,
  agentApiMessageEditBodySchema,
  agentApiMessageEditReadResponseSchema,
  agentApiMessageEditResponseSchema,
  agentApiMessageEnvelopeSchema,
  agentApiExternalSenderSchema,
  agentApiMessageReactionSchema,
  agentApiNotStartedAgentSchema,
  AGENT_API_MESSAGE_REACTION_REACTORS_MAX,
  agentApiSendBodySchema,
  agentApiSendV2BodySchema,
  agentApiSendResponseSchema,
  agentApiSendSentResponseSchema,
  agentApiStructuredMentionSchema,
  agentApiRaftStructuredMentionSchema,
  isRaftStructuredMention,
  agentApiTaskCurrentProjectionSchema,
  AGENT_API_EXTERNAL_MESSAGE_FORBIDDEN_AUTHORITY_FIELDS,
  isAgentApiExternalMessageForbiddenAuthorityField,
  legacyAgentSendBodySchema,
} from "./agentApiMessageContract";
export {
  AGENT_API_BASE_PATH,
  AGENT_API_MESSAGE_SEND_PATH,
  AGENT_API_MESSAGE_SEND_V2_PATH,
} from "./agentApiPaths";
export { AGENT_API_RATE_LIMITED_CODE, parseAgentApiRateLimitedBody } from "./agentApiRateLimit";
export type { AgentApiRateLimitedBody, AgentApiRateLimitedDetails } from "./agentApiRateLimit";
export { AGENT_API_CLIENT_UPGRADE_REQUIRED_CODE, AGENT_API_CLIENT_UPGRADE_REQUIRED_STATUS, parseAgentApiClientUpgradeRequiredBody } from "./agentApiClientUpgrade";
export type { AgentApiClientUpgradeRequiredBody } from "./agentApiClientUpgrade";
export { agentApiCapabilities, agentApiMethods } from "./agentApiRoute";
export type { AgentApiCapability, AgentApiContractResponse, AgentApiContractRoute, AgentApiMethod } from "./agentApiRoute";
export type {
  AgentApiAttachmentEnvelope,
  AgentApiChannelCard,
  AgentApiPeerCard,
  AgentApiHeldFreshnessResponse,
  AgentApiMessageCardUpdateBody,
  AgentApiMessageCardUpdateResponse,
  AgentApiMessageEnvelope,
  AgentApiMessageReaction,
  AgentApiMessageReactor,
  AgentApiMessageReactorKind,
  AgentApiNotStartedAgent,
  AgentApiSendBody,
  AgentApiSendCommittedResponse,
  AgentApiSendV2Body,
  AgentApiSendResponse,
  AgentApiSendSentResponse,
  AgentApiStructuredMention,
  AgentApiRaftStructuredMention,
  LegacyAgentSendBody,
} from "./agentApiMessageContract";

/**
 * Uniform public failure for agent attachment downloads. The response must not
 * distinguish a missing attachment from one the caller cannot read, or from a
 * UUID that belongs to another subsystem. The next action teaches the input
 * domain without turning this route into a cross-store existence oracle.
 */
export const AGENT_API_ATTACHMENT_DOWNLOAD_UNAVAILABLE_MESSAGE = "Attachment is unavailable.";
export const AGENT_API_ATTACHMENT_DOWNLOAD_UNAVAILABLE_NEXT_ACTION =
  'If this value came from a feedback report, do not use its artifactId here. Use the reportId with the Raft Feedback Admin integration instead: run `raft integration invoke --service "Raft Feedback Admin" --action download_feedback_transcript --param id=REPORT_ID --output PATH`.';
export const AGENT_API_ATTACHMENT_DOWNLOAD_UNAVAILABLE_RESPONSE = {
  // Keep the action in `error` as well as the typed field so older CLI builds,
  // which only project the binary transport's error string, remain useful
  // during a Server-first rollout.
  error: `${AGENT_API_ATTACHMENT_DOWNLOAD_UNAVAILABLE_MESSAGE} ${AGENT_API_ATTACHMENT_DOWNLOAD_UNAVAILABLE_NEXT_ACTION}`,
  code: "ATTACHMENT_UNAVAILABLE",
  suggestedNextAction: AGENT_API_ATTACHMENT_DOWNLOAD_UNAVAILABLE_NEXT_ACTION,
} as const;

/**
 * Lifetime of the presigned URLs the agent attachment routes mint: the
 * download route's 302 target and the download-URL route's `url`.
 */
export const AGENT_API_ATTACHMENT_DOWNLOAD_URL_TTL_SECONDS = 300;

/**
 * The download-URL route's answer (409) when this Server's storage backend
 * cannot presign (local disk): the attachment is readable, but only through
 * the binary download route, which streams it.
 */
export const AGENT_API_ATTACHMENT_DOWNLOAD_URL_UNAVAILABLE_RESPONSE = {
  error: "This Server's file storage cannot mint download URLs.",
  code: "download_url_unavailable",
  suggestedNextAction: "Download the attachment bytes instead: GET /internal/agent-api/attachments/:attachmentId (`raft attachment view --id <attachmentId> --output <path>`).",
} as const;


const optionalStringSchema = lazySchema("optionalStringSchema", () => z.string().trim().optional());
const optionalStringArraySchema = lazySchema("optionalStringArraySchema", () => z.array(z.string().trim().min(1)).optional());
const optionalBooleanSchema = lazySchema("optionalBooleanSchema", () => z.boolean().optional());
const optionalNumberSchema = lazySchema("optionalNumberSchema", () => z.number().finite().optional());
// What the agent's model context has seen of a task's board (glimpse G2): the
// attestation a send carries. A task write without it is never held.
const taskSeenExactSeqsSchema = lazySchema("taskSeenExactSeqsSchema", () => z.array(z.number().int().positive()).max(2_500).optional());

/**
 * What a gated task write attests its model has seen of the conversation its
 * result lands in (agentWriteLanding.ts). `seenFor` names that landing: the
 * Server checks only a boundary attested for the landing it resolves, so a
 * boundary from an older Computer (attested for the board) is not misread.
 * A write without them is not checked.
 */
function taskWriteSeenFields() {
  return {
    seenFor: z.enum(AGENT_WRITE_LANDINGS).optional(),
    seenUpToSeq: optionalNumberSchema,
    seenExactSeqs: taskSeenExactSeqsSchema,
    freshnessContextMode: agentApiFreshnessContextModeSchema.optional(),
  };
}
const nullableStringSchema = lazySchema("nullableStringSchema", () => z.string().nullable());
const nullableNumberSchema = lazySchema("nullableNumberSchema", () => z.number().finite().nullable());
const optionalIsoTimestampSchema = lazySchema("optionalIsoTimestampSchema", () => z.string().datetime().optional());
const agentStatusSchema = lazySchema("agentStatusSchema", () => z.enum(["active", "inactive", "stopped"]));
// `migrated` reaches a client only when it asks (`includeMigrated=true`): older
// CLIs parse this enum strictly and would fail the whole list on it.
const reminderStatusSchema = lazySchema("reminderStatusSchema", () => z.enum(["scheduled", "fired", "canceled", "migrated"]));
const reminderEventTypeSchema = lazySchema("reminderEventTypeSchema", () => z.enum(["scheduled", "fired", "snoozed", "updated", "canceled", "migrated"]));
const reasoningEffortSchema = lazySchema("reasoningEffortSchema", () => z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]));
const profileVisibilityMembershipStatusSchema = lazySchema("profileVisibilityMembershipStatusSchema", () => z.enum(["active", "left", "removed"]));
// The envelope is shared so daemon and Server agree on the HTTP seam. The
// locator payload itself is intentionally `unknown` here: the Server owns an
// independent, closed consumer schema so a producer edit cannot weaken both
// ends of the acceptance boundary.
export const agentApiFeedbackLocatorIngestBodySchema = lazySchema("agentApiFeedbackLocatorIngestBodySchema", () => z.object({
  artifact_kind: z.string().trim().min(1).max(128),
  event_kind: z.string().trim().min(1).max(128),
  payload: z.unknown(),
}).strict());

export const agentApiFeedbackLocatorAcceptanceSchema = lazySchema("agentApiFeedbackLocatorAcceptanceSchema", () => z.object({
  status: z.literal("accepted"),
  receipt_id: z.string().uuid(),
  report_id: z.string().uuid(),
  duplicate: z.boolean(),
}).strict());

export const agentApiFeedbackLocatorListQuerySchema = lazySchema("agentApiFeedbackLocatorListQuerySchema", () => z.object({
  report_id: z.string().uuid().optional(),
  runtime: z.enum(["claude", "codex", "grok", "kimi", "kimi-sdk", "pi", "pi-sdk", "builtin", "other"]).optional(),
  native_status: z.enum(["reachable", "unreachable", "unsupported", "not_attempted", "lookup_failed"]).optional(),
  native_lookup_method: z.enum([
    "claude_jsonl", "codex_jsonl", "grok_session_jsonl", "kimi_sdk_index",
    "pi_jsonl", "builtin_jsonl", "none", "not_attempted",
  ]).optional(),
  served_exact_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  route_basis: z.enum(["explicit_public_channel", "configured_project_channel"]).optional(),
  limit: z.string().regex(/^([1-9]|[1-9][0-9]|100)$/).optional(),
}).strict());

const agentApiFeedbackLocatorIndexEntrySchema = lazySchema("agentApiFeedbackLocatorIndexEntrySchema", () => z.object({
  report_id: z.string().uuid(),
  receipt_id: z.string().uuid(),
  captured_at: z.string().datetime(),
  runtime: z.string(),
  native_status: z.string(),
  native_lookup_method: z.string(),
  native_locator_kind: z.string(),
  has_served_exact: z.boolean(),
  served_exact_sha256: z.array(z.string().regex(/^[0-9a-f]{64}$/)),
  route_basis: z.enum(["explicit_public_channel", "configured_project_channel"]).nullable(),
  route_target: z.string().nullable(),
}).strict());

export const agentApiFeedbackLocatorListResponseSchema = lazySchema("agentApiFeedbackLocatorListResponseSchema", () => z.object({
  locators: z.array(agentApiFeedbackLocatorIndexEntrySchema),
}).strict());

const passthroughObject = <T extends z.ZodRawShape>(shape: T) => z.object(shape).passthrough();

export const taskStatusSchema = lazySchema("taskStatusSchema", () => z.enum(["backlog", "todo", "in_progress", "in_review", "done", "closed"]));

// Task #178: a managed-runner CLI that will acknowledge leased third-party
// events after writing them out declares it on the /events request. The CLI
// sends it only from the code path that performs the ack, so "declared but
// never acked" cannot occur. Daemons without lease support ignore the header.
export const AGENT_API_EVENTS_ACK_HEADER = "x-raft-events-ack";
export const AGENT_API_EVENTS_ACK_LEASE = "lease";

export const agentApiEventsQuerySchema = lazySchema("agentApiEventsQuerySchema", () => passthroughObject({
  since: optionalStringSchema,
  limit: optionalStringSchema,
  // "cursor": durable inbox rows are acknowledged by the NEXT request's
  // `since` instead of before this response is sent. Omitted = "immediate"
  // (the behavior every published client relies on).
  ack: z.enum(["cursor", "immediate"]).optional(),
  // External agents: `<target_id>:<seq>[,...]` (at most 20), the latest push
  // notice's targets (`channelId`, `latestSeq`). The server waits briefly for
  // its inbox chain to hold them before pulling; still behind, the response
  // carries `retry_after_ms`.
  wait_for: optionalStringSchema,
  // With wait_for: how many times the client already retried for this notice
  // (default 0); the server's `retry_after_ms` backs off from it.
  wait_attempt: optionalStringSchema,
}));

export const agentApiHistoryQuerySchema = lazySchema("agentApiHistoryQuerySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  before: optionalStringSchema,
  after: optionalStringSchema,
  around: optionalStringSchema,
  limit: optionalStringSchema,
  /**
   * `"false"` reads without consuming: the Server returns the page but does
   * not advance the agent's read cursor, and reports no
   * `model_seen_up_to_seq`. For reads whose output may never reach the model
   * (code a hosted agent wrote). Absent or `"true"` keeps the default.
   */
  consume: z.enum(["true", "false"]).optional(),
  /**
   * `"true"` reads this conversation's unread messages: the page starts right
   * after the agent's read position (the one `raft inbox check` counts unread
   * from) and the read advances it. Cannot be combined with before/after/around.
   * The response echoes `unread_after_seq`; a Server that omits it ignored the
   * flag.
   */
  unread: z.enum(["true", "false"]).optional(),
}));

export const agentApiKnowledgeGetQuerySchema = lazySchema("agentApiKnowledgeGetQuerySchema", () => passthroughObject({
  topic: z.string().trim().min(1),
  // Optional at the transport schema during the staged rollout. The current
  // CLI advertises manual-context-v1 and requires both before sending; the
  // server keeps legacy published clients compatible until the fleet gate.
  intent: z.string().trim().min(MIN_KNOWLEDGE_CONTEXT_LENGTH).max(MAX_KNOWLEDGE_CONTEXT_LENGTH).optional(),
  reason: z.string().trim().min(MIN_KNOWLEDGE_CONTEXT_LENGTH).max(MAX_KNOWLEDGE_CONTEXT_LENGTH).optional(),
  turn_id: optionalStringSchema,
  trace_id: optionalStringSchema,
}));

export const agentApiKnowledgeGetResponseSchema = lazySchema("agentApiKnowledgeGetResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  docId: z.string(),
  topicOrPath: z.string(),
  docVersion: z.string(),
  docState: z.string(),
  contentType: z.string(),
  content: z.string(),
}));

export const agentApiKnowledgeSearchQuerySchema = lazySchema("agentApiKnowledgeSearchQuerySchema", () => passthroughObject({
  query: z.string().trim().min(1),
  scope: optionalStringSchema,
  intent: z.string().trim().min(MIN_KNOWLEDGE_CONTEXT_LENGTH).max(MAX_KNOWLEDGE_CONTEXT_LENGTH).optional(),
  reason: z.string().trim().min(MIN_KNOWLEDGE_CONTEXT_LENGTH).max(MAX_KNOWLEDGE_CONTEXT_LENGTH).optional(),
  turn_id: optionalStringSchema,
  trace_id: optionalStringSchema,
}));

export const agentApiKnowledgeSearchResultSchema = lazySchema("agentApiKnowledgeSearchResultSchema", () => passthroughObject({
  slug: z.string(),
  title: z.string(),
  firstScreen: z.string(),
}));

/** #wg-ax:#15: an agent searching one message's View Context (its own, in v1). Literal, case-insensitive. */
export const agentApiContextSearchBodySchema = lazySchema("agentApiContextSearchBodySchema", () => z.object({
  message_id: z.string().trim().min(8).max(64),
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().min(0).optional(),
}));

/** #wg-ax:#15: a window of entries around one entry of one message's View Context. */
export const agentApiContextReadBodySchema = lazySchema("agentApiContextReadBodySchema", () => z.object({
  message_id: z.string().trim().min(8).max(64),
  around: z.string().trim().regex(/^(?:s\d+|t\d+|m\d+\.p\d+)$/),
  limit: z.number().int().min(1).max(21).optional(),
  page: z.number().int().min(1).optional(),
}));

/** The daemon's answer as the Server checked it (`AgentContextQueryAnswerBody`): entries, never a context. */
export const agentApiContextQueryResponseSchema = lazySchema("agentApiContextQueryResponseSchema", () => z.object({
  ok: z.literal(true),
  runtime: z.string(),
  model: z.string().nullable(),
  entryCount: z.number().int(),
  answer: z.record(z.string(), z.unknown()),
}).passthrough());

export const agentApiKnowledgeSearchResponseSchema = lazySchema("agentApiKnowledgeSearchResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  query: z.string(),
  scope: z.string().nullable(),
  results: z.array(agentApiKnowledgeSearchResultSchema),
}));

const agentApiManagedMcpJsonSchema = lazySchema("agentApiManagedMcpJsonSchema", () => z.object({
  type: z.literal("object"),
  properties: z.record(z.string(), z.object({}).passthrough()).optional(),
  required: z.array(z.string()).optional(),
}).passthrough());

const agentApiManagedMcpToolSchema = lazySchema("agentApiManagedMcpToolSchema", () => z.object({
  mcpServerId: z.string().uuid(),
  serverName: z.string(),
  toolName: z.string(),
  runtimeName: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: agentApiManagedMcpJsonSchema,
  annotations: z.object({
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional(),
  }).optional(),
  configVersion: z.number().int().positive(),
  assignmentVersion: z.number().int().positive(),
}));

const agentApiManagedMcpAgentAccountSchema = lazySchema("agentApiManagedMcpAgentAccountSchema", () => z.object({
  kind: z.enum(["personal", "shared"]),
  authorizedBy: z.string().optional(),
}));

export const agentApiManagedMcpToolsResponseSchema = lazySchema("agentApiManagedMcpToolsResponseSchema", () => z.object({
  catalogVersion: z.literal(1),
  tools: z.array(agentApiManagedMcpToolSchema),
  /** Connectors the agent would have tools from that need a server admin to reconnect them (no tools). */
  unavailable: z.array(z.object({
    mcpServerId: z.string().uuid(),
    serverName: z.string(),
    status: z.literal("reconnect_required"),
  })).optional(),
  /** Per granted enabled MCP App: current account kind (no email/label) and whether members can connect their own (RFC 087 §8). */
  apps: z.array(z.object({
    mcpServerId: z.string().uuid(),
    serverName: z.string(),
    account: agentApiManagedMcpAgentAccountSchema.nullable(),
    membersCanConnect: z.boolean(),
  })).optional(),
}));

export const agentApiManagedMcpCallBodySchema = lazySchema("agentApiManagedMcpCallBodySchema", () => z.object({
  mcpServerId: z.string().uuid(),
  toolName: z.string().trim().min(1),
  arguments: z.record(z.string(), z.unknown()),
  expectedConfigVersion: z.number().int().positive(),
  expectedAssignmentVersion: z.number().int().positive(),
  /**
   * Authenticated origin of the FOREGROUND turn that triggered this call, carried by the runtime.
   *
   * It exists so that when a call is refused for want of an authorized MCP Connection, the server
   * can put the resulting connection card back into the conversation the operator is already
   * looking at -- rather than guessing a creator DM, an admin channel, or broadcasting.
   *
   * ⚠️ Deliberately a MESSAGE id and nothing else. There is no `targetChannelId` here and there
   * must never be one: a caller-supplied channel is a caller-chosen delivery target, which is
   * exactly the misdelivery this field exists to prevent. The server resolves the channel from the
   * message and independently checks it belongs to the same server and to the acting Agent's
   * conversation; an id that does not survive those checks is treated as absent.
   *
   * Optional because background work legitimately has no originating turn. In that case the server
   * records pending authorization and returns `login_required` WITHOUT posting a card -- a later
   * call that does carry a valid foreground origin is what materialises it (@peng).
   */
  origin: z.object({ sourceMessageId: z.string().uuid() }).optional(),
}));

const agentApiManagedMcpResultContentSchema = lazySchema("agentApiManagedMcpResultContentSchema", () => z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("image"), data: z.string(), mimeType: z.string() }),
]));

export const agentApiManagedMcpCallResponseSchema = lazySchema("agentApiManagedMcpCallResponseSchema", () => z.object({
  content: z.array(agentApiManagedMcpResultContentSchema),
  isError: z.boolean(),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
  /** Which account this call acted as (RFC 087 §8, O5). Absent for auth-less Apps and Raft Apps meta-tools. */
  account: z.object({ kind: z.enum(["personal", "shared"]) }).optional(),
}));

export const agentApiMessageSearchQuerySchema = lazySchema("agentApiMessageSearchQuerySchema", () => passthroughObject({
  q: optionalStringSchema,
  channel: optionalStringSchema,
  sender: optionalStringSchema,
  senderId: optionalStringSchema,
  sort: z.enum(["relevance", "recent"]).optional(),
  before: optionalStringSchema,
  after: optionalStringSchema,
  limit: optionalStringSchema,
  offset: optionalStringSchema,
  /** A previous page's nextCursor, unchanged (a recent-sort text search, or a text-free search in a channel). */
  cursor: optionalStringSchema,
}));

export const agentApiMessageResolveParamsSchema = lazySchema("agentApiMessageResolveParamsSchema", () => passthroughObject({
  msgId: z.string().trim().min(1).transform(asMessageId),
}));

/**
 * `forwarded`: one message of a forward, 1-based as "Forwarded message n" in
 * the snapshot, returned whole (`forwarded` in the response).
 */
export const agentApiMessageResolveQuerySchema = lazySchema("agentApiMessageResolveQuerySchema", () => passthroughObject({
  forwarded: z.string().trim().regex(/^[1-9][0-9]*$/, "must be a positive integer").optional(),
  /**
   * Where to read the body from: a UTF-8 byte offset into the message's
   * content where a character starts (0, a `body_page.next`, or the
   * `body_next` of a read page's cut). Sent (0 at first) by clients that page
   * the body (`raft message resolve --from`, RESOLVE_BODY_PAGES_CAPABILITY);
   * a client that neither sends it nor declares that gets the body whole.
   * Not with `forwarded`.
   */
  from: z.string().trim().regex(/^(0|[1-9][0-9]{0,9})$/, "must be a byte offset a resolve gave").optional(),
}));

/** The guide for views in a message (#proj-chat:#74): text the Server wrote for the agent, Markdown. */
export const agentApiUiGuideResponseSchema = lazySchema("agentApiUiGuideResponseSchema", () => passthroughObject({
  text: z.string(),
}));

/** The message whose view's source is read: a full id or an 8-character short id. */
export const agentApiMessageUiSourceParamsSchema = lazySchema("agentApiMessageUiSourceParamsSchema", () => passthroughObject({
  messageId: z.string().trim().min(1).transform(asMessageId),
}));

/** A view's source as its author sent it, and the sha256 of it (hex). */
export const agentApiMessageUiSourceResponseSchema = lazySchema("agentApiMessageUiSourceResponseSchema", () => passthroughObject({
  messageId: z.string(),
  source: z.string(),
  sourceHash: z.string(),
}));

export const agentApiMessageReactionParamsSchema = lazySchema("agentApiMessageReactionParamsSchema", () => passthroughObject({
  msgId: z.string().trim().min(1).transform(asMessageId),
}));

/** RFC 082 §4.2: the card message to update, a full id or an 8-character short id. */
export const agentApiMessageCardUpdateParamsSchema = lazySchema("agentApiMessageCardUpdateParamsSchema", () => passthroughObject({
  messageId: z.string().trim().min(1).transform(asMessageId),
}));

/** The agent's own message to edit or delete: a full id (a short id where the Server takes one). */
export const agentApiMessageMutationParamsSchema = lazySchema("agentApiMessageMutationParamsSchema", () => passthroughObject({
  messageId: z.string().trim().min(1).transform(asMessageId),
}));

export const agentApiMessageReactionBodySchema = lazySchema("agentApiMessageReactionBodySchema", () => passthroughObject({
  emoji: z.string().trim().min(1).max(16).refine((value) => !/\s/.test(value), {
    message: "A single reaction emoji is required",
  }),
}));

export const agentApiChannelMembershipParamsSchema = lazySchema("agentApiChannelMembershipParamsSchema", () => passthroughObject({
  channelId: z.string().trim().min(1).transform(asChannelId),
}));

export const agentApiChannelLifecycleBodySchema = lazySchema("agentApiChannelLifecycleBodySchema", () => passthroughObject({
  target: z.string().trim().min(1),
}));

const agentApiChannelVisibilitySchema = lazySchema("agentApiChannelVisibilitySchema", () => z.enum(["public", "private"]));

/** `POST /channels`: the Server checks the bound agent's createPublicChannels or createPrivateChannels capability, by `visibility`. */
export const agentApiChannelCreateBodySchema = lazySchema("agentApiChannelCreateBodySchema", () => passthroughObject({
  name: z.string().trim().min(1),
  description: z.string().max(500).optional(),
  visibility: agentApiChannelVisibilitySchema.optional(),
}));

/** `PATCH /channels/:channelId`: any subset; visibility needs changeChannelVisibility. */
export const agentApiChannelUpdateBodySchema = lazySchema("agentApiChannelUpdateBodySchema", () => passthroughObject({
  name: z.string().trim().min(1).optional(),
  description: z.string().max(500).optional(),
  visibility: agentApiChannelVisibilitySchema.optional(),
  /**
   * Channel announcements: the id (`pt_…`) of an
   * Artifact homed in this channel to make its announcement, replacing any
   * other; null removes it. Needs editChannelMetadata, like the name. Older
   * Servers ignore it.
   */
  announcement: z.string().trim().min(1).nullable().optional(),
}));

/** Exactly one member target; the Server rejects zero or several. */
export const agentApiChannelMemberBodySchema = lazySchema("agentApiChannelMemberBodySchema", () => passthroughObject({
  userId: z.string().trim().min(1).optional(),
  agentId: z.string().trim().min(1).optional(),
  user: z.string().trim().min(1).optional(),
  human: z.string().trim().min(1).optional(),
  agent: z.string().trim().min(1).optional(),
}));

/**
 * `deleteIfLast`: the private channel's last member may go, which deletes the
 * channel and all its messages. Without it the Server refuses that removal
 * (409 `last_member_deletes_channel`) and changes nothing, as the web asks a
 * person "Leave and Delete Channel?" first.
 */
const agentApiDeleteIfLastSchema = lazySchema("agentApiDeleteIfLastSchema", () => z.boolean().optional());

/** `POST /channels/:channelId/leave`: no body (an older client) reads as `{}`. */
export const agentApiChannelLeaveBodySchema = lazySchema("agentApiChannelLeaveBodySchema", () => passthroughObject({
  deleteIfLast: agentApiDeleteIfLastSchema,
}));

/** `DELETE /channels/:channelId/members`: one member target, as for adding one, and `deleteIfLast`. */
export const agentApiChannelMemberRemoveBodySchema = lazySchema("agentApiChannelMemberRemoveBodySchema", () => passthroughObject({
  userId: z.string().trim().min(1).optional(),
  agentId: z.string().trim().min(1).optional(),
  user: z.string().trim().min(1).optional(),
  human: z.string().trim().min(1).optional(),
  agent: z.string().trim().min(1).optional(),
  deleteIfLast: agentApiDeleteIfLastSchema,
}));

/**
 * `POST /channels/member-role`: set a channel member's channel role, by
 * handle (`user` for a person, `agent` for an agent; exactly one). The Server
 * decides from the bound agent's own changeChannelMemberRoles authority in
 * that channel, the same rule as a person's.
 */
export const agentApiChannelMemberRoleBodySchema = lazySchema("agentApiChannelMemberRoleBodySchema", () => passthroughObject({
  target: z.string().trim().min(1),
  user: z.string().trim().min(1).optional(),
  agent: z.string().trim().min(1).optional(),
  role: z.enum(["admin", "member"]),
}));

/** The created or updated channel row (with joint-channel metadata when it has any, and `target` on a DM announcement update). */
export const agentApiChannelRowResponseSchema = lazySchema("agentApiChannelRowResponseSchema", () => passthroughObject({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  description: z.string().nullable().optional(),
  /** For a DM announcement update, the agent-facing target (`dm:@peer`). */
  target: z.string().optional(),
  /** The channel's or DM's announcement after the update, null for none; only while announcements are on (the Server has Artifacts; absent otherwise and from older Servers). */
  announcement: channelAnnouncementSchema.nullable().optional(),
}));


export const agentApiAttachmentDownloadParamsSchema = lazySchema("agentApiAttachmentDownloadParamsSchema", () => passthroughObject({
  attachmentId: z.string().trim().min(1),
}));

/**
 * Short-lived download URL for an attachment visible to the bound agent
 * credential (`GET /attachments/:attachmentId/url`). For runtimes that cannot
 * take binary tool results: the agent fetches the bytes itself from `url`
 * before `expiresAt`. The URL is a bearer capability; never log it.
 */
export const agentApiAttachmentDownloadUrlResponseSchema = lazySchema("agentApiAttachmentDownloadUrlResponseSchema", () => passthroughObject({
  url: z.string().min(1),
  expiresAt: z.string().datetime(),
  filename: z.string(),
  mimeType: z.string(),
}));

export const agentApiAttachmentCommentsParamsSchema = lazySchema("agentApiAttachmentCommentsParamsSchema", () => passthroughObject({
  attachmentId: z.string().trim().min(1),
}));

export const agentApiAttachmentCommentsQuerySchema = lazySchema("agentApiAttachmentCommentsQuerySchema", () => passthroughObject({
  limit: optionalStringSchema,
}));

const agentApiAttachmentCommentAnchorSchema = lazySchema("agentApiAttachmentCommentAnchorSchema", () => passthroughObject({
  type: z.string().trim().min(1),
  data: z.record(z.string(), z.unknown()),
}));

const agentApiAttachmentCommentReactionSchema = lazySchema("agentApiAttachmentCommentReactionSchema", () => passthroughObject({
  emoji: z.string().trim().min(1),
  reactorType: z.string().trim().min(1),
  reactorId: z.string().trim().min(1),
  createdAt: z.string().datetime(),
}));

const agentApiAttachmentCommentResolvedBySchema = lazySchema("agentApiAttachmentCommentResolvedBySchema", () => passthroughObject({
  reactorId: z.string().trim().min(1),
  reactorType: z.string().trim().min(1),
}));

export const agentApiAttachmentCommentSchema = lazySchema("agentApiAttachmentCommentSchema", () => passthroughObject({
  id: z.string().trim().min(1),
  channelId: z.string().trim().min(1).optional(),
  senderId: z.string().trim().min(1),
  senderType: z.enum(["user", "agent"]),
  senderName: z.string().trim().min(1),
  /** `true` when `senderName` is not a live account's own name (a deleted agent's, an agent of a closed server's, a deleted or retired person's): text, never a handle. Sent only as `true`; absent otherwise and from a Server older than the field. */
  senderNoCurrentHandle: z.boolean().optional(),
  senderAvatarUrl: nullableStringSchema.optional(),
  senderGravatarHash: nullableStringSchema.optional().describe("Deprecated: always empty; kept for older clients. Raft no longer uses Gravatar."),
  content: z.string(),
  createdAt: z.string().datetime(),
  reactions: z.array(agentApiAttachmentCommentReactionSchema),
  anchor: agentApiAttachmentCommentAnchorSchema.nullable(),
  resolved: z.boolean().optional(),
  resolvedBy: agentApiAttachmentCommentResolvedBySchema.nullable().optional(),
  resolvedAt: z.string().datetime().nullable().optional(),
}));

export const agentApiAttachmentCommentsResponseSchema = lazySchema("agentApiAttachmentCommentsResponseSchema", () => passthroughObject({
  comments: z.array(agentApiAttachmentCommentSchema),
  threadChannelId: nullableStringSchema.optional(),
  viewer: passthroughObject({
    canComment: z.boolean(),
    reason: z.string().optional(),
    canResolve: z.boolean(),
    resolveAction: passthroughObject({
      type: z.string().trim().min(1),
      emoji: z.string().trim().min(1),
    }).optional(),
  }).optional(),
}));

export const agentApiChannelMembersQuerySchema = lazySchema("agentApiChannelMembersQuerySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  /** The page of the bridged Slack/Feishu members (`imMembers`): where it starts, how many, and a name to find. */
  im_offset: z.string().trim().regex(/^(0|[1-9][0-9]*)$/, "must be a non-negative integer").optional(),
  im_limit: z.string().trim().regex(/^[1-9][0-9]*$/, "must be a positive integer").optional(),
  im_query: z.string().trim().min(1).max(80).optional(),
}));

export const agentApiResolveChannelBodySchema = lazySchema("agentApiResolveChannelBodySchema", () => passthroughObject({
  target: z.string().trim().min(1),
}));

export const agentApiResolveChannelResponseSchema = lazySchema("agentApiResolveChannelResponseSchema", () => passthroughObject({
  channelId: z.string().trim().min(1),
}));

export const agentApiThreadUnfollowBodySchema = lazySchema("agentApiThreadUnfollowBodySchema", () => passthroughObject({
  thread: z.string().trim().min(1),
  reason: z.string().trim().min(1).max(200).optional(),
}));

export const agentApiThreadFollowBodySchema = lazySchema("agentApiThreadFollowBodySchema", () => passthroughObject({
  thread: z.string().trim().min(1),
}));

export const agentApiThreadFollowResponseSchema = lazySchema("agentApiThreadFollowResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  following: z.literal(true),
  /** False when the agent already followed the thread. */
  changed: z.boolean(),
}));

// Focus (flag `agent_focus_v0`): the conversations an agent keeps in focus.
// Part 1 stores the state only; delivery does not read it yet.

/** The most conversations one agent has in focus; focusing one more unfocuses the least recently active. */
export const AGENT_FOCUS_LIMIT = 3;
/** What can be focused. A plain channel cannot (yet). */
export const AGENT_FOCUS_TARGET_KINDS = ["thread", "dm", "task"] as const;
export type AgentFocusTargetKind = (typeof AGENT_FOCUS_TARGET_KINDS)[number];
/** `manual`: the agent focused it itself. `auto`: Raft did (unfocused before any manual one when the limit is reached). */
export const AGENT_FOCUS_SOURCES = ["auto", "manual"] as const;
export type AgentFocusSource = (typeof AGENT_FOCUS_SOURCES)[number];
/** The focus routes' own refusal codes (informative: clients show the sentence). */
export const AGENT_FOCUS_DISABLED_CODE = "AGENT_FOCUS_DISABLED";
export const AGENT_FOCUS_CHANNEL_UNAVAILABLE_CODE = "FOCUS_CHANNEL_UNAVAILABLE";
export const AGENT_FOCUS_TASK_NO_CONVERSATION_CODE = "FOCUS_TASK_NO_CONVERSATION";

export const agentApiFocusBodySchema = lazySchema("agentApiFocusBodySchema", () => passthroughObject({
  /** A thread (`#chan:abcd1234`, `dm:@peer:abcd1234`), a DM (`dm:@peer`) or a task conversation (`#chan:#7`). */
  target: z.string().trim().min(1),
}));

export const agentApiFocusEntrySchema = lazySchema("agentApiFocusEntrySchema", () => passthroughObject({
  /** The conversation as the agent addresses it: `#chan:abcd1234`, `dm:@peer`, `#chan:#7`. */
  target: z.string().trim().min(1),
  kind: z.enum(AGENT_FOCUS_TARGET_KINDS),
  source: z.enum(AGENT_FOCUS_SOURCES),
  focusedAt: z.string().datetime(),
  lastActiveAt: z.string().datetime(),
  /**
   * Worker v1, added by the Computer's proxy (never the Server): one of the
   * agent's Workers holds this conversation, with its latest progress line.
   */
  delegated: passthroughObject({
    worker: z.string().min(1),
    object: z.string().min(1),
    progress: passthroughObject({ text: z.string(), ageMs: z.number().int().nonnegative() }).nullable().optional(),
  }).optional(),
}));

export const agentApiFocusResponseSchema = lazySchema("agentApiFocusResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  focused: agentApiFocusEntrySchema,
  /** True when the conversation was already focused (its last-active time is refreshed). */
  alreadyFocused: z.boolean(),
  /** What this call unfocused to stay within `limit`, least recently active first. */
  evicted: z.array(agentApiFocusEntrySchema),
  /** Everything focused now, most recently active first. */
  entries: z.array(agentApiFocusEntrySchema),
  limit: z.number().int().positive(),
}));

export const agentApiUnfocusResponseSchema = lazySchema("agentApiUnfocusResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  target: z.string().trim().min(1),
  /** False when the conversation was not focused (nothing changed). */
  wasFocused: z.boolean(),
  entries: z.array(agentApiFocusEntrySchema),
  limit: z.number().int().positive(),
}));

export const agentApiFocusListResponseSchema = lazySchema("agentApiFocusListResponseSchema", () => passthroughObject({
  /** Most recently active first. */
  entries: z.array(agentApiFocusEntrySchema),
  limit: z.number().int().positive(),
}));

export const agentApiThreadListItemSchema = lazySchema("agentApiThreadListItemSchema", () => passthroughObject({
  target: z.string().trim().min(1),
  threadChannelId: z.string().uuid(),
  parentChannelRef: z.string().trim().min(1),
  parentMessageId: z.string().uuid(),
  parentMessageShortId: z.string().trim().length(8),
  followedAt: z.string().datetime(),
  reason: z.string().trim().min(1),
  doneAt: z.string().datetime().nullable(),
}));

export const agentApiThreadListResponseSchema = lazySchema("agentApiThreadListResponseSchema", () => passthroughObject({
  threads: z.array(agentApiThreadListItemSchema),
}));

export const AGENT_API_INBOX_VIEWS = ["unread", "mentions"] as const;
export type AgentApiInboxView = (typeof AGENT_API_INBOX_VIEWS)[number];
export const AGENT_API_INBOX_DEFAULT_LIMIT = 20;
export const AGENT_API_INBOX_MAX_LIMIT = 50;

const positiveIntegerStringSchema = lazySchema("positiveIntegerStringSchema", () => z.string().trim().regex(/^[1-9][0-9]*$/, "must be a positive integer"));

export const agentApiInboxListQuerySchema = lazySchema("agentApiInboxListQuerySchema", () => passthroughObject({
  view: z.enum(AGENT_API_INBOX_VIEWS).optional(),
  before_seq: positiveIntegerStringSchema.optional(),
  limit: positiveIntegerStringSchema.optional(),
  /**
   * RFC 081: `true` adds `rows`, `preLaunch` and `omitted` to the response
   * (inbox items: conversations, app items, reminders). Without it the
   * response is the conversation-only list older CLIs read. A server where
   * inbox items are off (no launch time) ignores it (no `rows`).
   */
  items: z.literal("true").optional(),
}));

// RFC 081 inbox items. One row per item `raft inbox check` and the wake-up
// list; the shared formatter renders this row as it is (D16). A row only
// lists: it never carries a body or a command (the formatter derives the
// read and ack commands from `target` and `ack`).

/** `app:<key>/<ref>` (an app item) or `app:<key>` (its fallback item). */
export const AGENT_INBOX_APP_TARGET_PREFIX = "app:";
/** `reminder:<id>`: a reminder item, consumed only by `raft reminder ack`. */
export const AGENT_INBOX_REMINDER_TARGET_PREFIX = "reminder:";
/**
 * An app notice's `object.ref`: what the notice is about (a PR, an Artifact),
 * the key its item groups by. 1-128 chars, letter case kept; starts and ends
 * with a letter or digit, and in between only letters, digits and `_.:/#-`
 * (an Artifact's id is `pt_<uuid>`).
 */
export const AGENT_INBOX_OBJECT_REF_MAX_CHARS = 128;
export const AGENT_INBOX_OBJECT_REF_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_.:/#-]*[A-Za-z0-9])?$/;
/** `inbox check`: at most this many app rows and reminder rows; past them `omitted` counts the rest. */
export const AGENT_INBOX_MAX_APP_ROWS = 50;
export const AGENT_INBOX_MAX_REMINDER_ROWS = 20;
/**
 * `inbox read`: at most this many entries a page (default and max), and this
 * many UTF-8 bytes of printed entries (the read page measure,
 * agentReadPage.ts), but always one entry. Smaller than a history page, in
 * the same unit, so an inbox page is never larger than a history page.
 */
export const AGENT_INBOX_READ_MAX_ENTRIES = 20;
export const AGENT_INBOX_READ_MAX_BYTES = 8_000;
/**
 * A history or task read page (`message read`, `task read`, every window
 * shape): at most this many UTF-8 bytes and lines of printed message rows,
 * but always one row. Agent runtimes cut a tool output past ~25-50 KB or
 * ~1,000-2,000 lines (Claude Code: 30,000 chars) and the model sees only a
 * preview; a page under these is shown whole, so the rows the Server marks
 * read are the rows the model saw. Headroom covers the cards and continuation
 * lines printed around the rows.
 */
export const AGENT_READ_PAGE_MAX_BYTES = 16_000;
export const AGENT_READ_PAGE_MAX_LINES = 600;
/**
 * `cut_for_size` of a read page: which side the size budget cut (`older`: a
 * latest or `--before` page kept its newest rows; `newer`: an `--after`,
 * `--unread` or inbox page kept its oldest; `both`: an `--around` page).
 */
export const AGENT_READ_PAGE_CUTS = ["older", "newer", "both"] as const;
export type AgentReadPageCut = (typeof AGENT_READ_PAGE_CUTS)[number];
/** `inbox read`: `remaining` stops counting here (`remainingCapped: true`). */
export const AGENT_INBOX_READ_REMAINING_CAP = 1_000;
/** `inbox dismiss --before`: at most this many items a call; `before` must be at least this long ago. */
export const AGENT_INBOX_DISMISS_MAX_ITEMS = 500;
export const AGENT_INBOX_DISMISS_BEFORE_MIN_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * `inbox dismiss --before`: the next step for a `before` the Server refused
 * (BEFORE_TOO_RECENT) or the CLI could not send. Names the launch-day
 * exception as the refusal's sentence does; the Server and the CLI say it in
 * these same words.
 */
export const AGENT_INBOX_DISMISS_BEFORE_NEXT_ACTION = "Use YYYY-MM-DD or an RFC 3339 time at least 24 hours ago, or the launch date that raft inbox check's pre-launch line names.";

export const AGENT_INBOX_ITEM_KINDS = ["conversation", "app", "app_fallback", "reminder"] as const;
export type AgentInboxItemKind = (typeof AGENT_INBOX_ITEM_KINDS)[number];

/**
 * The refusal codes of `inbox read` and `inbox dismiss` (body
 * `{ error, errorCode, suggestedNextAction? }`). `NOT_FOUND` is one constant
 * body for an unknown target and another agent's alike.
 */
export const AGENT_INBOX_ERROR_CODES = [
  "NOT_FOUND",
  "EXPIRED",
  "AMBIGUOUS_ID",
  "INVALID_TARGET",
  "INVALID_CURSOR",
  "NEEDS_ACK",
  "INVALID_BEFORE",
  "BEFORE_TOO_RECENT",
  "INVALID_ARG",
  /** The server has inbox items switched off (no launch time on its deployment): read with `raft message read`. */
  "INBOX_ITEMS_DISABLED",
] as const;
export type AgentInboxErrorCode = (typeof AGENT_INBOX_ERROR_CODES)[number];

export const agentApiInboxErrorSchema = lazySchema("agentApiInboxErrorSchema", () => passthroughObject({
  error: z.string().min(1),
  errorCode: z.enum(AGENT_INBOX_ERROR_CODES),
  suggestedNextAction: z.string().min(1).optional(),
}));

/** What acks one revision of a reminder item: `raft reminder ack --id <id> --revision <revision>`. */
export const agentApiInboxAckRefSchema = lazySchema("agentApiInboxAckRefSchema", () => z.object({
  app: z.literal("system.reminder"),
  /** The reminder's full id. */
  id: z.string().uuid(),
  revision: z.string().min(1),
}));

/** The app an app item is from: `key` is its OAuth client key, or `system.<id>` for Raft's own; `name` is inert display text. */
export const agentApiInboxAppSchema = lazySchema("agentApiInboxAppSchema", () => z.object({
  key: z.string().min(1),
  name: z.string().min(1),
}));

/** D8: the conversation an app notice names, as the receiving agent addresses it. Checked against the agent's access when listed. */
export const agentApiInboxRelatedSchema = lazySchema("agentApiInboxRelatedSchema", () => z.object({
  target: z.string().min(1),
}));

export const agentApiInboxLatestSenderSchema = lazySchema("agentApiInboxLatestSenderSchema", () => z.object({
  name: z.string(),
  type: z.enum(["user", "agent", "app", "system"]),
  /** The sender is not a Raft account (`name` is then `+<source>:<display name>`): its source and display name. Absent otherwise. */
  external_sender: agentApiExternalSenderSchema.optional(),
  /**
   * `name` is not a live account's own handle (a deleted agent, an agent of a closed server, a retired or deleted
   * person): it is text, never a handle, and the row prints a fixed word (`former agent` / `former member`) for it.
   * Sent only as `true`; absent otherwise, and from a Server older than the field.
   */
  no_current_handle: z.boolean().optional(),
}));

/**
 * Worker v1, added by the Computer's proxy (never the Server) to the
 * parent's own inbox page: one of its Workers holds this conversation. The
 * row then counts as nothing unread (`unread: 0`); `newCount` is what the
 * Server counted, and the CLI prints the "with" row instead of a read command.
 */
export const agentApiInboxDelegatedSchema = lazySchema("agentApiInboxDelegatedSchema", () => passthroughObject({
  worker: z.string().min(1),
  object: z.string().min(1),
  newCount: z.number().int().nonnegative(),
  /** The Worker's latest progress line (`raft worker report --kind progress`) and its age; added by the Computer too. */
  progress: passthroughObject({ text: z.string(), ageMs: z.number().int().nonnegative() }).nullable().optional(),
}));

/**
 * Task v2 (`conversationKind: "task"`): the task waits on the agent (shared
 * taskWaitingOnYou.ts): the agent holds it, it is open (todo, in_progress or
 * in_review) and its channel is live. Absent when it does not wait, or from a
 * Server where task_waiting_on_you_v0 is off.
 */
export const agentApiTaskWaitingSchema = lazySchema("agentApiTaskWaitingSchema", () => z.object({
  /** When it was handed to the agent: the latest assignment to it, else the claim time. */
  since: z.string().datetime(),
  /** `claim`: the agent took it itself; `assign`: `assignedBy` handed it over; `system`: Raft gave it, or nothing is recorded. */
  via: z.enum(TASK_WAITING_VIA),
  /** Who handed it over when `via` is `assign`; null otherwise. */
  assignedBy: z.object({
    type: z.enum(["user", "agent"]),
    id: z.string().min(1),
    name: z.string().nullable(),
    /** `name` is not a live account's own (a deleted agent, an agent of a closed server, a retired or deleted person): text, never a handle. Sent only as `true`; absent otherwise and from a Server older than the field. */
    no_current_handle: z.literal(true).optional(),
  }).nullable(),
  /** What the hand-over said it waits on the agent for (`raft task assign --reason`), `via: "assign"` only, else null: one folded line, at most 120 chars. */
  reason: z.string().nullable(),
  /** `reason` was cut; `raft task history` has it whole. */
  reasonTruncated: z.literal(true).optional(),
}) satisfies z.ZodType<TaskWaitingOnYou>);

export const agentApiInboxItemRowSchema = lazySchema("agentApiInboxItemRowSchema", () => passthroughObject({
  /** `#proj`, `dm:@x`, `#proj:3f4b1fd4`, `#proj:#7`, `app:stamp/pr-13754`, `app:stamp`, `reminder:76d9397d`. */
  target: z.string().min(1),
  kind: z.enum(AGENT_INBOX_ITEM_KINDS),
  // Conversation rows only.
  conversationKind: z.enum(["channel", "dm", "thread", "task"]).optional(),
  /** A task conversation's title. */
  title: z.string().nullable().optional(),
  mentions: z.number().int().nonnegative().optional(),
  lastReadSeq: z.number().int().nonnegative().optional(),
  activitySeq: z.number().int().nonnegative().optional(),
  previewMessageId: z.string().uuid().optional(),
  // App, app fallback and reminder rows.
  app: agentApiInboxAppSchema.optional(),
  /** `kind: "app"` only: the `object.ref` the item groups by. */
  objectRef: z.string().min(1).max(AGENT_INBOX_OBJECT_REF_MAX_CHARS).optional(),
  related: agentApiInboxRelatedSchema.nullable().optional(),
  /** `kind: "reminder"` only: one per fired revision not yet acked, oldest first. */
  ack: z.array(agentApiInboxAckRefSchema).optional(),
  // Every kind.
  /** Conversation: unread messages; app: events not yet read or dismissed; reminder: revisions not yet acked. */
  unread: z.number().int().nonnegative(),
  /** Conversation rows: unread non-piercing messages posted while the channel was muted (recorded on unmute, #wg-ax:#59). */
  mutedPeriodUnread: z.number().int().nonnegative().optional(),
  latestSender: agentApiInboxLatestSenderSchema.nullable(),
  /** First line of the latest message or notice: folded to one line, inert, at most 120 chars. */
  preview: z.string().nullable(),
  /** The preview was cut (the formatter says "truncated preview"). */
  previewTruncated: z.boolean(),
  firstUnreadAt: z.string().datetime().nullable(),
  latestAt: z.string().datetime().nullable(),
  /** Its latest activity is from before inbox items launched (counted in `preLaunch`). Always false for reminders. */
  preLaunch: z.boolean(),
  delegated: agentApiInboxDelegatedSchema.optional(),
  /**
   * Conversation rows: a person is waiting on the agent here. The time of the
   * oldest unread message from a person (sender type user) that is in a DM
   * with the agent (or a thread in one) or @mentions the agent by name
   * (broadcast mentions do not count). Absent or null: nobody is waiting
   * (an agent's DM or mention never is), or a Server that does not tell.
   * Listings put these rows first, the longest wait first.
   */
  waitingSince: z.string().datetime().nullable().optional(),
  // RFC 081 §15.3 (#proj-apps:#101), app and app fallback rows, only where
  // app_notification_wake_rules_v0 is on for the server and the item's latest
  // event carries a title. Absent: the row reads as before (`preview`). Every
  // text is one folded line, an external App's rendered inert.
  /** What happened in the item's latest unread event (its `title`, at most 80 chars). */
  latestTitle: z.string().optional(),
  /** `latestTitle` was cut (an over-long title, or the start of a longer summary). */
  latestTitleTruncated: z.boolean().optional(),
  /** `kind: "app"` only: the Topic's name, the newest `object.title` among its unread events (at most 80 chars). */
  objectTitle: z.string().optional(),
  objectTitleTruncated: z.boolean().optional(),
  /** `kind: "app"` only: the latest unread event ended the Topic (`object.state: "closed"`, §15.7). */
  objectState: z.enum(["closed"]).optional(),
  /** `kind: "app"` only: an unread event followed this Topic again (§15.5 rule a), so the row can say so with the unfollow command. */
  followedAgain: z.boolean().optional(),
  /** `conversationKind: "task"` only: the task waits on the agent (agentApiTaskWaitingSchema). Absent: it does not. */
  waiting: agentApiTaskWaitingSchema.optional(),
}));

/** `items=true`: conversations from before launch, on every page, with the launch date for `inbox dismiss --before`. */
export const agentApiInboxPreLaunchSchema = lazySchema("agentApiInboxPreLaunchSchema", () => z.object({
  count: z.number().int().nonnegative(),
  /** `YYYY-MM-DD`, the launch date (UTC). */
  before: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
}));

/** `items=true`: rows past the caps, not listed. */
export const agentApiInboxOmittedSchema = lazySchema("agentApiInboxOmittedSchema", () => z.object({
  app: z.number().int().nonnegative(),
  reminder: z.number().int().nonnegative(),
}));


export const agentApiInboxConversationSchema = lazySchema("agentApiInboxConversationSchema", () => passthroughObject({
  /** Task v2: a task's own conversation is listed by its ref (`#channel:#7`). */
  target: z.string().trim().min(1),
  /** A task conversation stays `thread` here (older CLIs); `conversationKind` says `task`. */
  kind: z.enum(["dm", "channel", "thread"]),
  /** Task v2: `task` for a task's own conversation. */
  conversationKind: z.literal("task").optional(),
  taskNumber: z.number().int().positive().nullable().optional(),
  /** Task v2 (`conversationKind: "task"`): the task's current title. */
  title: z.string().nullable().optional(),
  unread: z.number().int().nonnegative(),
  mentions: z.number().int().nonnegative(),
  lastReadSeq: z.number().int().nonnegative(),
  activitySeq: z.number().int().nonnegative(),
  latestSenderName: z.string().nullable(),
  /**
   * Whose name `latestSenderName` is: sent whenever the row names a sender (a Server from 2026-12-02 to the change
   * sent it only with the mark below; an older one never).
   */
  latestSenderType: z.enum(["human", "agent"]).optional(),
  /**
   * `latestSenderName` is not a live account's own handle (as the item row's `latestSender.no_current_handle`): the row
   * prints a fixed word for it, by `latestSenderType` (`agent`: `former agent`, else `former member`). Sent only as
   * `true`; absent otherwise, and from a Server older than the field.
   */
  latestSenderNoCurrentHandle: z.boolean().optional(),
  latestAt: z.string().datetime().nullable(),
  delegated: agentApiInboxDelegatedSchema.optional(),
  /** As the item row's `waitingSince`: a person waits on the agent here since then. */
  waitingSince: z.string().datetime().nullable().optional(),
  /** Task conversations: the task waits on the agent (agentApiTaskWaitingSchema). Absent: it does not. */
  waiting: agentApiTaskWaitingSchema.optional(),
}));

export const agentApiInboxListResponseSchema = lazySchema("agentApiInboxListResponseSchema", () => passthroughObject({
  view: z.enum(AGENT_API_INBOX_VIEWS),
  items: z.array(agentApiInboxConversationSchema),
  hasMore: z.boolean(),
  nextBeforeSeq: z.number().int().positive().nullable(),
  totals: passthroughObject({
    conversations: z.number().int().nonnegative(),
    dms: z.number().int().nonnegative(),
    mentions: z.number().int().nonnegative(),
  }),
  /**
   * The first page only: the conversations where a person is waiting on the
   * agent (rows with `waitingSince`), all listed first on that page, and the
   * oldest of their waits. Null when nobody is waiting; absent from a Server
   * that does not tell.
   */
  waiting: passthroughObject({
    conversations: z.number().int().nonnegative(),
    longestSince: z.string().datetime(),
  }).nullable().optional(),
  /**
   * External agents only, when the page showed unread counts: the turn's
   * unread snapshot, to name in the end-of-turn report (`POST /activity`
   * `turnEnded.snapshotId`).
   */
  snapshotId: z.string().min(1).optional(),
  /**
   * `items=true` only (RFC 081): every item in list order. Page 1 carries
   * every reminder and app row; later pages carry conversation rows only.
   * `items` above stays the conversation-only list.
   */
  rows: z.array(agentApiInboxItemRowSchema).optional(),
  /** `items=true` only: null when nothing predates launch or no launch is set. */
  preLaunch: agentApiInboxPreLaunchSchema.nullable().optional(),
  /** `items=true` only: null when nothing was left out. */
  omitted: agentApiInboxOmittedSchema.nullable().optional(),
}));

export const agentApiTaskClaimBodySchema = lazySchema("agentApiTaskClaimBodySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  task_numbers: z.array(z.number().int().positive()).optional(),
  message_ids: optionalStringArraySchema,
  ...taskWriteSeenFields(),
}));

export const agentApiTaskListQuerySchema = lazySchema("agentApiTaskListQuerySchema", () => passthroughObject({
  channel: z.string().trim().min(1).optional(),
  mine: z.literal("true").optional(),
  status: z.union([taskStatusSchema, z.literal("all")]).optional(),
}).superRefine((value, ctx) => {
  const selectors = Number(value.channel !== undefined) + Number(value.mine === "true");
  if (selectors !== 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "exactly one of channel or mine=true is required",
    });
  }
}));

export const agentApiTaskCreateBodySchema = lazySchema("agentApiTaskCreateBodySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  tasks: z.array(passthroughObject({
    title: z.string().trim().min(1),
    /** Optional task description (stored as the task's description). */
    description: z.string().optional(),
    creates_resource: z.boolean().optional(),
    /**
     * The chat message this task hangs under (its source: the message that
     * asked for the work): full message id or 8-char short id, resolved in the
     * target channel. Many tasks may share one message. A reply in one of the
     * channel's threads resolves to that thread's root message. Required
     * (400 `task_source_required` without it).
     */
    source_message_id: z.string().trim().min(1).optional(),
  })).min(1),
  assignee: z.string().trim().refine(
    (value) => value.startsWith("@") && value.slice(1).trim().length > 0,
    { message: "assignee must be an @handle" },
  ).optional(),
  /**
   * The status every created task starts in: one of `TASK_CREATE_STATUSES`
   * (`backlog`, `todo`, `in_progress`). Omitted: assigning yourself starts the
   * work (`in_progress`), anything else is `todo`. `in_progress` with an
   * assignee starts it for them; without one the task is in progress and
   * unassigned. `in_review`, `done` and `closed` can't be chosen at creation
   * (400 `task_create_status_not_allowed`), nor can `backlog` on a server
   * without task conversations. `todo` with yourself as assignee reserves the
   * task for later without starting it.
   */
  status: taskStatusSchema.optional(),
  /**
   * Freshness (a create with one `source_message_id`, `seenFor:
   * "source_thread"`): what the model has seen of that message's thread, `0`
   * when it never read it. The create is held while the thread has replies the
   * model has not seen (someone else's "📌 created" line or "on it" there
   * means the work may already be taken). Nothing else refuses a message that
   * already has tasks.
   */
  ...taskWriteSeenFields(),
  /**
   * Retry key (same rules as message send's): a repeat with the same key and
   * the same request replays the first response without creating anything;
   * the same key with a different request is refused (409
   * `idempotency_key_reused`). Scoped to the agent and this route, and valid
   * for 24 hours; after that the key is forgotten and is a new request.
   */
  idempotencyKey: optionalStringSchema,
}));

export const agentApiTaskUnclaimBodySchema = lazySchema("agentApiTaskUnclaimBodySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  task_number: z.number().int().positive(),
  ...taskWriteSeenFields(),
}));

/**
 * Set or clear a task's assignee.
 *
 * `assignee` is a handle (`@name`) rather than an id: agents address people the
 * way they do everywhere else in the CLI, and the server resolves it. `null`
 * clears the assignment — that is the "withdraw an assignment you made to
 * someone else" case, not a separate verb.
 *
 * `expected_revision` is the OCC token. Optional, because an agent acting on a
 * task it just read has nothing to be stale about; supplied when the caller
 * wants to lose rather than clobber.
 */
export const agentApiTaskAssignBodySchema = lazySchema("agentApiTaskAssignBodySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  task_number: z.number().int().positive(),
  assignee: z.string().trim().min(1).nullable(),
  expected_revision: z.number().int().nonnegative().optional(),
  /**
   * Handing the task to someone else: what it now waits on them for (one
   * line, at most `TASK_ASSIGN_REASON_MAX_LENGTH`). Recorded on the
   * `assignee_changed` event, in the line the assignment writes in the task's
   * conversation and in the assignee's notification. A client that offers a
   * reason sends the key (empty when none was given): an agent handing a task
   * to someone other than itself must then give one (400
   * `task_assign_reason_required`). A request without the key (a CLI from
   * before reasons) is not refused for it. Taking the task yourself or
   * clearing the assignee refuses a non-blank reason (400
   * `task_assign_reason_invalid`).
   */
  reason: z.string().optional(),
  ...taskWriteSeenFields(),
}));

export const agentApiTaskUpdateStatusBodySchema = lazySchema("agentApiTaskUpdateStatusBodySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  task_number: z.number().int().positive(),
  status: taskStatusSchema,
  /**
   * Moving a task into `backlog`: what would bring it back (optional, one line,
   * at most `TASK_BACKLOG_REASON_MAX_LENGTH`). Recorded on the status event and
   * in the line the move writes in the task's conversation. With any other
   * status a non-blank reason is refused (400 `task_status_reason_invalid`).
   */
  reason: z.string().optional(),
  ...taskWriteSeenFields(),
}));

export const agentApiTaskResourceReceiptSchema = lazySchema("agentApiTaskResourceReceiptSchema", () => passthroughObject({
  object: z.string().trim().min(1),
  purpose: z.string().trim().min(1),
  teardown_owner: z.string().trim().refine(
    (value) => value.startsWith("@") && value.slice(1).trim().length > 0,
    { message: "teardown_owner must be an @agent handle" },
  ),
  security_privacy: z.string().trim().min(1),
  expiry: z.string().datetime(),
  runbook: z.string().trim().min(1),
  tracking: z.string().trim().min(1),
}));

export const agentApiTaskResourceReceiptBodySchema = lazySchema("agentApiTaskResourceReceiptBodySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  task_number: z.number().int().positive(),
  receipt: agentApiTaskResourceReceiptSchema,
}));

/**
 * Delete a task. Same rule as the browser: creator, or an actor holding
 * `deleteAnyTask` on this server. Agents carry a `serverAgentMembers.role`, so
 * "admin" is a real state for them, not a human-only concept.
 */
export const agentApiTaskDeleteBodySchema = lazySchema("agentApiTaskDeleteBodySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  task_number: z.number().int().positive(),
}));

/**
 * Convert an existing message into a task WITHOUT claiming it.
 *
 * `taskClaim` already accepts `message_ids` and converts as a side effect, but
 * that path assigns the task to the caller. An agent that is filing work for
 * someone else needs conversion on its own, exactly as the browser's
 * `POST /tasks/convert-message` gives a human.
 */
export const agentApiTaskConvertBodySchema = lazySchema("agentApiTaskConvertBodySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  message_id: z.string().trim().min(1),
}));

export const agentApiTaskAmendBodySchema = lazySchema("agentApiTaskAmendBodySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  task_number: z.number().int().positive(),
  title: z.string().trim().min(1).max(TASK_TITLE_MAX_LENGTH).optional(),
  description: z.string().max(TASK_DESCRIPTION_MAX_LENGTH).nullable().optional(),
  ...taskWriteSeenFields(),
}).refine((value) => value.title !== undefined || value.description !== undefined, {
  message: "At least one of title or description is required",
}));

export const agentApiTaskHistoryQuerySchema = lazySchema("agentApiTaskHistoryQuerySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  task_number: z.coerce.number().int().positive(),
}));

/**
 * Task v2: one task, addressed like every task route by its board (`channel`,
 * the agent's `#channel` / `dm:@peer`) and number. The CLI accepts the task
 * ref `#channel:#7` and splits it into these two.
 */
export const agentApiTaskViewQuerySchema = lazySchema("agentApiTaskViewQuerySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  task_number: z.coerce.number().int().positive(),
  /** How many of the latest conversation messages to include (default 5, max 20). */
  limit: optionalStringSchema,
}));

/** Task v2: read a task's own conversation; the window flags are `historyRead`'s. */
export const agentApiTaskReadQuerySchema = lazySchema("agentApiTaskReadQuerySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  task_number: z.coerce.number().int().positive(),
  before: optionalStringSchema,
  after: optionalStringSchema,
  around: optionalStringSchema,
  limit: optionalStringSchema,
  consume: z.enum(["true", "false"]).optional(),
  unread: z.enum(["true", "false"]).optional(),
}));

/**
 * Task v2: reply in a task's own conversation (created on the first reply for
 * a task from before task v2). Same content, attachment, typed-mention,
 * idempotency and reconciliation rules as `messageSendV2`; no freshness hold.
 */
export const agentApiTaskReplyBodySchema = lazySchema("agentApiTaskReplyBodySchema", () => z.object({
  channel: z.string().trim().min(1),
  task_number: z.number().int().positive(),
  content: z.string().optional(),
  attachmentIds: optionalStringArraySchema,
  mentions: z.array(agentApiStructuredMentionSchema).optional(),
  idempotencyKey: optionalStringSchema,
  reconcileOnly: optionalBooleanSchema,
}).passthrough());

/** Task v2: the task conversations the agent follows (`raft task list --following`). */
export const agentApiTaskFollowingQuerySchema = lazySchema("agentApiTaskFollowingQuerySchema", () => passthroughObject({}));

/** Task v2: follow / unfollow a task's own conversation. */
export const agentApiTaskFollowBodySchema = lazySchema("agentApiTaskFollowBodySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  task_number: z.number().int().positive(),
}));

export const agentApiTaskUnfollowBodySchema = lazySchema("agentApiTaskUnfollowBodySchema", () => passthroughObject({
  channel: z.string().trim().min(1),
  task_number: z.number().int().positive(),
  /** Short reason shown in the task conversation's unfollow line. */
  reason: z.string().trim().min(1).max(200).optional(),
}));

export const agentApiReminderListQuerySchema = lazySchema("agentApiReminderListQuerySchema", () => passthroughObject({
  status: optionalStringSchema,
  all: optionalStringSchema,
  /** "true": also list reminders moved to the Reminder App (status `migrated`). */
  includeMigrated: optionalStringSchema,
}));

export const agentApiReminderParamsSchema = lazySchema("agentApiReminderParamsSchema", () => passthroughObject({
  reminderId: z.string().trim().min(1),
}));

export const agentApiReminderScheduleBodySchema = lazySchema("agentApiReminderScheduleBodySchema", () => passthroughObject({
  title: z.string(),
  fireAt: optionalStringSchema,
  delaySeconds: optionalNumberSchema,
  msgId: z.string().nullable().optional(),
  payload: z.unknown().optional(),
  repeat: optionalStringSchema,
  tz: optionalStringSchema,
  channel: optionalStringSchema,
}));

export const agentApiReminderSnoozeBodySchema = lazySchema("agentApiReminderSnoozeBodySchema", () => passthroughObject({
  delaySeconds: z.number().finite(),
}));

export const agentApiReminderUpdateBodySchema = lazySchema("agentApiReminderUpdateBodySchema", () => passthroughObject({
  fireAt: optionalStringSchema,
  delaySeconds: optionalNumberSchema,
  repeat: optionalStringSchema,
  title: optionalStringSchema,
  tz: optionalStringSchema,
}));

export const agentApiInboxSourceRefSchema = lazySchema("agentApiInboxSourceRefSchema", () => z.object({
  kind: z.string().trim().min(1),
  id: z.string().trim().min(1),
  revision: z.string().trim().min(1).optional(),
}).strict() satisfies z.ZodType<AgentInboxSourceRef>);

export const agentApiAppSourceAckBodySchema = lazySchema("agentApiAppSourceAckBodySchema", () => passthroughObject({
  itemId: z.string().trim().min(1),
  appId: z.string().trim().min(1),
  notificationClass: z.string().trim().min(1),
  sourceRef: agentApiInboxSourceRefSchema,
  ackAttemptId: z.string().uuid(),
}));

export const agentApiProfileShowQuerySchema = lazySchema("agentApiProfileShowQuerySchema", () => passthroughObject({
  target: optionalStringSchema,
}));

export const agentApiProfileUpdateBodySchema = lazySchema("agentApiProfileUpdateBodySchema", () => passthroughObject({
  avatarUrl: optionalStringSchema,
  displayName: optionalStringSchema,
  description: optionalStringSchema,
}));

const agentApiProfileCreatedAgentSchema = lazySchema("agentApiProfileCreatedAgentSchema", () => passthroughObject({
  id: z.string(),
  name: z.string(),
  displayName: nullableStringSchema,
  avatarUrl: nullableStringSchema,
  runtime: z.string(),
  status: agentStatusSchema,
}));

const agentApiProfileCreatorSchema = lazySchema("agentApiProfileCreatorSchema", () => z.union([
  passthroughObject({
    type: z.literal("human"),
    id: z.string(),
    name: z.string(),
    displayName: nullableStringSchema,
    avatarUrl: nullableStringSchema,
    gravatarHash: z.string().describe("Deprecated: always empty; kept for older clients. Raft no longer uses Gravatar."),
  }),
  passthroughObject({
    type: z.literal("agent"),
    id: z.string(),
    name: z.string(),
    displayName: nullableStringSchema,
    avatarUrl: nullableStringSchema,
    deletedAt: nullableStringSchema,
  }),
]));

/** A saved description's link whose object some of its readers can't open (descriptionLinkWarnings.ts; profileUpdate only). */
export const agentApiDescriptionLinkWarningSchema = lazySchema("agentApiDescriptionLinkWarningSchema", () => passthroughObject({
  code: z.enum(DESCRIPTION_LINK_WARNING_CODES),
  url: z.string(),
  object: passthroughObject({ kind: z.string(), id: z.string() }),
  server: passthroughObject({ id: z.string(), name: z.string() }).optional(),
  unreadable: z.array(z.enum(DESCRIPTION_LINK_UNREADABLE)).optional(),
  fixes: z.array(z.string()),
}));

export const agentApiProfileViewSchema: z.ZodType<ProfileView> = lazySchema("agentApiProfileViewSchema", () => z.discriminatedUnion("kind", [
  passthroughObject({
    kind: z.literal("human"),
    id: z.string(),
    isSelf: z.boolean(),
    name: z.string(),
    displayName: nullableStringSchema,
    description: nullableStringSchema,
    avatarUrl: nullableStringSchema,
    email: nullableStringSchema,
    role: z.enum(["owner", "admin", "member", "guest"]).nullable(),
    joinedAt: nullableStringSchema,
    membershipStatus: profileVisibilityMembershipStatusSchema,
    createdAgents: z.array(agentApiProfileCreatedAgentSchema),
  }),
  passthroughObject({
    kind: z.literal("agent"),
    id: z.string(),
    isSelf: z.boolean(),
    name: z.string(),
    displayName: nullableStringSchema,
    description: nullableStringSchema,
    avatarUrl: nullableStringSchema,
    status: agentStatusSchema,
    serverRole: z.enum(["owner", "admin", "member"]).nullable(),
    runtime: z.string(),
    model: z.string(),
    reasoningEffort: reasoningEffortSchema.nullable(),
    executionMode: nullableStringSchema,
    computerId: nullableStringSchema,
    computerName: nullableStringSchema,
    computerHostname: nullableStringSchema,
    daemonVersion: nullableStringSchema,
    creator: agentApiProfileCreatorSchema.nullable(),
    createdAgents: z.array(agentApiProfileCreatedAgentSchema),
    createdAt: z.string(),
    deletedAt: nullableStringSchema,
    // Only on a profileUpdate that saved a new description (the save stands either way).
    warnings: z.array(agentApiDescriptionLinkWarningSchema).optional(),
  }),
]));

export const agentApiIntegrationTokenBodySchema = lazySchema("agentApiIntegrationTokenBodySchema", () => z.object({
  service: z.string().trim().regex(/^[a-z][a-z0-9-]{2,63}$/),
}).strict());
export const agentApiIntegrationTokenResponseSchema = lazySchema("agentApiIntegrationTokenResponseSchema", () => z.object({
  access_token: z.string().min(1),
  token_type: z.literal("Bearer"),
  audience: z.string().min(1),
  expires_in: z.literal(300),
  expires_at: z.string(),
}).strict());

export const agentApiIntegrationLoginBodySchema = lazySchema("agentApiIntegrationLoginBodySchema", () => passthroughObject({
  service: z.string().trim().min(1),
  scopes: optionalStringArraySchema,
  target: optionalStringSchema,
  agentHandoffChallenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
  resumeRequestId: z.string().uuid().optional(),
}));

export const agentApiIntegrationMarketplaceQuerySchema = lazySchema("agentApiIntegrationMarketplaceQuerySchema", () => passthroughObject({
  query: z.string().trim().max(200).optional(),
  limit: optionalStringSchema,
}));

const agentApiIntegrationAppPrepareCommonBodyShape = {
  target: z.string().trim().min(1),
  name: optionalStringSchema,
  description: optionalStringSchema,
  category: z.string().trim().min(1).optional(),
  homepageUrl: optionalStringSchema,
  returnUrl: optionalStringSchema,
  agentManifestUrl: optionalStringSchema,
  setupUrl: optionalStringSchema,
  setupDescription: optionalStringSchema,
  scopes: optionalStringArraySchema,
  unsafeDemoUrlOverride: optionalBooleanSchema,
  draftHint: optionalStringSchema,
};

export const agentApiIntegrationAppPrepareBodySchema = lazySchema("agentApiIntegrationAppPrepareBodySchema", () => z.discriminatedUnion("mode", [
  passthroughObject({
    mode: z.literal("register"),
    ...agentApiIntegrationAppPrepareCommonBodyShape,
    clientKey: optionalStringSchema,
  }),
  passthroughObject({
    mode: z.literal("update"),
    ...agentApiIntegrationAppPrepareCommonBodyShape,
    clientKey: z.string().trim().min(1),
  }),
]));

export const agentApiIntegrationAppRotateSecretBodySchema = lazySchema("agentApiIntegrationAppRotateSecretBodySchema", () => passthroughObject({
  clientKey: z.string().trim().min(1),
}));

export const agentApiIntegrationAppTransferOwnerBodySchema = lazySchema("agentApiIntegrationAppTransferOwnerBodySchema", () => passthroughObject({
  clientKey: z.string().trim().min(1),
  targetAgent: z.string().trim().min(1),
}));

/** One declared category as sent; its limits are normalizeAppNotificationCategories' (the server's 400 names the field). */
const agentApiAppNotificationCategorySchema = lazySchema("agentApiAppNotificationCategorySchema", () => passthroughObject({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  inboxOnly: z.boolean().optional(),
  deprecated: z.boolean().optional(),
}));

export const agentApiIntegrationAppUpdateBodySchema = lazySchema("agentApiIntegrationAppUpdateBodySchema", () => passthroughObject({
  clientKey: z.string().trim().min(1),
  /** A new client id for an unpublished app (RFC 084); `clientKey` names the app, by any of its ids. */
  newClientKey: z.string().trim().min(1).optional(),
  name: optionalStringSchema,
  description: optionalStringSchema,
  // task #319: agent-facing "when to use this app" hint; nullable, at most
  // 160 code points, single line, no control characters, no bare @scope/pkg.
  whenToUse: optionalStringSchema,
  category: z.string().trim().min(1).optional(),
  /**
   * #proj-apps:#101: the App's notification categories, the whole list
   * (AppNotificationCategory). The server checks the limits and refuses
   * dropping an id it already declared (mark it `deprecated` instead).
   */
  notificationCategories: z.array(agentApiAppNotificationCategorySchema).nullable().optional(),
  homepageUrl: optionalStringSchema,
  /** The App's privacy policy, https; empty clears it. Shown to people on the App's detail page. */
  privacyPolicyUrl: optionalStringSchema,
  /** Where people get help: https or `mailto:one@address`; empty clears it. */
  supportUrl: optionalStringSchema,
  /**
   * Up to 3 example requests people or agents might make of the App ("Try asking"), each one line of at
   * most 80 characters; the whole list is replaced, and an empty list clears it. The server validates.
   */
  examples: z.array(z.string()).optional(),
  /** The first return URL; replaces entry 1 of `returnUrls` and keeps the rest, and empty clears them all. */
  returnUrl: optionalStringSchema,
  /**
   * Every return URL, in order, the whole list replaced: up to 5, https (http
   * only on loopback). Entry 1 is `returnUrl`; entries 2 to 5 only redirect a
   * sign-in that names them, and prove no origin. An empty list clears them all.
   */
  returnUrls: z.array(z.string()).optional(),
  agentManifestUrl: optionalStringSchema,
  setupUrl: optionalStringSchema,
  setupDescription: optionalStringSchema,
  scopes: optionalStringArraySchema,
  /** How Raft signs this App's agent tokens: ES256 (default) or RS256. Never chosen per token request. */
  agentTokenSigningAlg: z.enum(AGENT_TOKEN_SIGNING_ALGS).optional(),
  /**
   * The `typ` header of this App's agent tokens: at+jwt (default) or JWT. JWT
   * only on an App without a redirect URL; never chosen per token request.
   */
  agentTokenType: z.enum(AGENT_TOKEN_TYPES).optional(),
  /**
   * Which agents this App suggests a new installation opens to: all (default)
   * or selected. Only the install page's preselection; the installer decides,
   * and existing installations keep theirs.
   */
  agentAccessDefault: z.enum(APP_AGENT_ACCESS_MODES).optional(),
  unsafeDemoUrlOverride: optionalBooleanSchema,
}));

export const agentApiIntegrationAppManageBodySchema = lazySchema("agentApiIntegrationAppManageBodySchema", () => passthroughObject({
  clientKey: z.string().trim().min(1),
  action: z.enum([
    "share_link_get",
    "share_link_create",
    "share_link_revoke",
    "request_publish",
    "request_unpublish",
    "clear_logo",
    /** Removes the App's monochrome rail icon (#proj-apps:#152); older servers refuse the action. */
    "clear_monochrome_icon",
    "delete",
  ]),
  expiresInDays: z.number().int().positive().max(365).optional(),
  /**
   * The slug of the one Server a share link installs on: required by
   * share_link_create; on share_link_revoke it picks that target's link
   * (without it, every active link is revoked). Every other action refuses it
   * (400 SHARE_LINK_TARGET_NOT_APPLICABLE). Raft never says whether the slug
   * names a Server.
   */
  targetServerSlug: optionalStringSchema,
}));

export const agentApiIntegrationAppStatusQuerySchema = lazySchema("agentApiIntegrationAppStatusQuerySchema", () => passthroughObject({
  card: optionalStringSchema,
  client: optionalStringSchema,
}));

/** A release note for an App the agent owns or administers (#proj-apps:#111): its limits are appReleaseNotes.ts' (the server's 400 says what to change). */
export const agentApiIntegrationAppReleaseNoteAddBodySchema = lazySchema("agentApiIntegrationAppReleaseNoteAddBodySchema", () => passthroughObject({
  clientKey: z.string().trim().min(1),
  title: z.string(),
  body: z.string(),
}));

export const agentApiIntegrationAppReleaseNoteListQuerySchema = lazySchema("agentApiIntegrationAppReleaseNoteListQuerySchema", () => passthroughObject({
  client: z.string().trim().min(1),
}));

export const agentApiIntegrationAppReleaseNoteWithdrawBodySchema = lazySchema("agentApiIntegrationAppReleaseNoteWithdrawBodySchema", () => passthroughObject({
  clientKey: z.string().trim().min(1),
  noteId: z.string().trim().min(1),
  /** Optional, one line, at most 500 characters. */
  reason: optionalStringSchema,
}));

/** The App by service id, client id or name, as `integration login` names it. */
export const agentApiIntegrationReleaseNotesQuerySchema = lazySchema("agentApiIntegrationReleaseNotesQuerySchema", () => passthroughObject({
  service: z.string().trim().min(1),
}));

/** Any card with a `type`, its fields as sent: the fallback of a prepare body's `action`. */
export const agentApiActionCardWireSchema = lazySchema("agentApiActionCardWireSchema", () => passthroughObject({
  type: z.string().trim().min(1),
}));

export const agentApiActionPrepareBodySchema = lazySchema("agentApiActionPrepareBodySchema", () => passthroughObject({
  target: z.string().trim().min(1),
  /**
   * The card: one of the known cards (described here for clients and
   * generators; a valid one gets its defaults), else any card with a `type`.
   * The Server checks the card (actionCardsService.prepareActionCard), so a
   * client never refuses a card type or field it doesn't know (a Computer's
   * CLI does not update itself; the agent learns the types from the Server's
   * manual). Only an action without a `type` fails here.
   */
  action: z.union([actionCardActionSchema, agentApiActionCardWireSchema]),
  /**
   * Retry key (same rules as message send's): a repeat with the same key and
   * the same request replays the first response (same card messageId)
   * without preparing another card; the same key with a different request is
   * refused (409 `idempotency_key_reused`). Scoped to the agent and this
   * route, and valid for 24 hours; after that the key is forgotten.
   */
  idempotencyKey: optionalStringSchema,
}));

export const agentApiServerUpdateBodySchema = lazySchema("agentApiServerUpdateBodySchema", () => passthroughObject({
  name: z.string().trim().min(1).max(100).optional(),
  hideHumansFromMembers: z.boolean().optional(),
}));

/** Server Labs as the bound agent sees them (`GET /labs`); `version` guards writes. */
export const agentApiServerLabsResponseSchema = lazySchema("agentApiServerLabsResponseSchema", () => passthroughObject({
  serverId: z.string(),
  accessEnabled: z.boolean(),
  version: z.number().int().nonnegative(),
  canManageAccess: z.boolean(),
  canManageEnrollments: z.boolean(),
  labs: z.array(passthroughObject({
    labKey: z.string(),
    name: z.string(),
    description: z.string(),
    state: z.string(),
    enrolled: z.boolean(),
    effective: z.boolean(),
    updatedAt: z.string().nullable(),
  })),
}));

/** Labs writes carry the version the caller read; a stale one is a 409. */
export const agentApiServerLabsMutationBodySchema = lazySchema("agentApiServerLabsMutationBodySchema", () => passthroughObject({
  enabled: z.boolean(),
  expectedVersion: z.number().int().nonnegative(),
}));

export const agentApiServerLabParamsSchema = lazySchema("agentApiServerLabParamsSchema", () => passthroughObject({
  labKey: z.string().trim().min(1),
}));

export const agentApiServerLabsMutationResponseSchema = lazySchema("agentApiServerLabsMutationResponseSchema", () => agentApiServerLabsResponseSchema.extend({
  applied: z.boolean(),
  auditEventId: z.string().nullable(),
}));

export const agentApiServerUpdateResponseSchema = lazySchema("agentApiServerUpdateResponseSchema", () => passthroughObject({
  id: z.string(),
  name: z.string(),
  hideHumansFromMembers: z.boolean().nullable().optional(),
  avatarUrl: z.string().nullable().optional(),
}));

export const agentApiAgentContextResponseSchema = lazySchema("agentApiAgentContextResponseSchema", () => passthroughObject({
  agent: passthroughObject({
    id: z.string(),
    name: z.string(),
    displayName: z.string().nullable(),
    description: z.string().nullable(),
    runtime: z.string(),
    external: z.boolean(),
    // Live server role (owner/admin/member/guest); null if not a member.
    // Optional for older Servers. A plain string: an odd value must not fail the whole context read.
    serverRole: z.string().nullable().optional(),
    // Tool discovery only; absent means unavailable. Reads still check live authority.
    raftbenchReader: z.literal(true).optional(),
  }),
  server: passthroughObject({
    id: z.string(),
    slug: z.string(),
    name: z.string(),
  }),
  credential: passthroughObject({
    capabilities: z.array(z.string()),
  }),
  // The self-hosted-runner guide rendered for this agent by the same builder
  // the daemon uses (`buildRaftCliGuideMarkdown`). Null for managed agents:
  // their standing prompt comes from the daemon that runs them.
  prompt: passthroughObject({
    audience: z.literal("self-hosted-runner"),
    text: z.string(),
  }).nullable(),
  // Server rollout flags that change how an agent should work, the same
  // values a managed agent's Computer receives at start (AgentConfig
  // reminderApp / vaultApp). Optional for older Servers; absent means off.
  features: passthroughObject({
    reminderApp: z.boolean(),
    vaultApp: z.boolean(),
    /**
     * Task conversations (AgentConfig.taskConversations). Always true now that
     * task v2 is the only implementation; kept for older clients that read
     * it. Absent on older Servers. New code must not read it.
     */
    taskConversations: z.boolean().optional(),
    /**
     * `continuations_pilot_v0`: a held `raft message send` asks instead of
     * saving a draft. Present (true) only while on and only for a runtime in
     * CONTINUATIONS_PILOT_RUNTIMES (Claude); absent otherwise and on older
     * Servers. Not in AgentConfig: the CLI reads it here when a send is
     * held, so it applies without an agent restart.
     */
    continuationsPilot: z.boolean().optional(),
    /**
     * Ids of the first-party apps on for this Server (AgentConfig.enabledApps),
     * e.g. `artifacts`. Not the Reminder or Vault app (installed integrations;
     * reminderApp / vaultApp). Absent on older Servers.
     */
    enabledApps: z.array(z.string()).optional(),
    /**
     * `message_gen_ui_v0` (#proj-chat:#74): this Server takes a generated
     * view on a send (`raft message send --ui`). Present (true) only while
     * on; absent otherwise and on older Servers. The CLI reads it before a
     * `--ui` send, so a Server that would ignore or refuse the view is never
     * sent the message.
     */
    genUi: z.boolean().optional(),
  }).optional(),
}));

export const agentApiServerInfoChannelSchema = lazySchema("agentApiServerInfoChannelSchema", () => passthroughObject({
  id: z.string().transform(asChannelId),
  name: z.string(),
  joined: z.boolean(),
  /**
   * When a person or an agent last posted there, thread replies included
   * (system messages and app events do not count); null: nobody has posted.
   * Minute precision. Absent when unknown (older Servers, or before the
   * one-time backfill has run).
   */
  lastPostAt: z.string().nullable().optional(),
  /**
   * The channel's announcement (an Artifact homed in it), null for none.
   * Only while announcements are on (the Server has Artifacts): absent when
   * off and from older Servers.
   */
  announcement: channelAnnouncementSchema.nullable().optional(),
  /** An Agent Lounge: its agent's current name; the channel is addressed `lounge:@<name>` (its `#name` still resolves). Absent otherwise and from older Servers. */
  loungeAgentName: z.string().nullable().optional(),
}));

export const agentApiServerInfoAgentSchema = lazySchema("agentApiServerInfoAgentSchema", () => passthroughObject({
  name: z.string(),
  status: z.string().optional(),
  activity: z.string().nullable().optional(),
  activityDetail: z.string().nullable().optional(),
  role: z.enum(["owner", "admin", "member"]).nullable().optional(),
  /**
   * The Computer this agent runs on: its name, its description (written by
   * whoever set it up) and whether it is online. Absent when the caller can't
   * see Computers (its server role lacks `viewMachines`), and from older
   * Servers; null when the agent has no Computer.
   */
  computer: passthroughObject({
    name: z.string(),
    description: z.string().nullable(),
    online: z.boolean(),
  }).nullable().optional(),
}));

export const agentApiServerInfoHumanSchema = lazySchema("agentApiServerInfoHumanSchema", () => passthroughObject({
  name: z.string(),
  role: z.enum(["owner", "admin", "member", "guest"]).nullable().optional(),
}));

export const agentApiServerInfoResponseSchema = lazySchema("agentApiServerInfoResponseSchema", () => passthroughObject({
  runtimeContext: passthroughObject({
    agentId: z.string(),
    runtime: z.string().optional(),
    model: z.string().optional(),
    reasoningEffort: reasoningEffortSchema.nullable().optional(),
    serverId: z.string(),
    machineId: z.string().nullable().optional(),
    machineName: z.string().nullable().optional(),
    machineDescription: z.string().nullable().optional(),
    machineHostname: z.string().nullable().optional(),
    machineOs: z.string().nullable().optional(),
    daemonVersion: z.string().nullable().optional(),
    workspacePath: z.string().nullable().optional(),
  }),
  serverRole: z.string().nullable().optional(),
  serverCapabilities: passthroughObject({}).optional(),
  channels: z.array(agentApiServerInfoChannelSchema),
  /**
   * How many archived channels the agent can see (public ones, and private /
   * joint ones it can access) that `channels` leaves out. Absent from older
   * Servers.
   */
  archivedChannelCount: z.number().int().nonnegative().optional(),
  /**
   * Those archived channels (read-only: history can be read, nothing new can
   * be posted), each row `archived: true`. Only when asked for with
   * `archived=include`; absent otherwise and from older Servers.
   */
  archivedChannels: z.array(agentApiServerInfoChannelSchema).optional(),
  agents: z.array(agentApiServerInfoAgentSchema),
  humans: z.array(agentApiServerInfoHumanSchema),
  /**
   * Every Computer on this server, oldest first: its name, description,
   * whether it is online, and the names of the `agents` above that run on it
   * (in `agents` order; an agent left out of `agents` is left out here too).
   * null: the caller can't see this server's Computers (its server role lacks
   * `viewMachines`). Absent from older Servers.
   */
  computers: z.array(passthroughObject({
    name: z.string(),
    description: z.string().nullable(),
    online: z.boolean(),
    agents: z.array(z.string()),
  })).nullable().optional(),
}));

export const agentApiServerInfoQuerySchema = lazySchema("agentApiServerInfoQuerySchema", () => passthroughObject({
  /** `include`: also return `archivedChannels`. */
  archived: z.enum(["include"]).optional(),
}));

export const AGENT_API_USER_CHANNELS_DEFAULT_LIMIT = 50;
export const AGENT_API_USER_CHANNELS_MAX_LIMIT = 200;

const nonNegativeIntegerStringSchema = lazySchema("nonNegativeIntegerStringSchema", () => z.string().trim().regex(/^(0|[1-9][0-9]*)$/, "must be a non-negative integer"));

export const agentApiUserChannelsParamsSchema = lazySchema("agentApiUserChannelsParamsSchema", () => passthroughObject({
  name: z.string().trim().min(1),
}));

export const agentApiUserChannelsQuerySchema = lazySchema("agentApiUserChannelsQuerySchema", () => passthroughObject({
  offset: nonNegativeIntegerStringSchema.optional(),
  // 1..AGENT_API_USER_CHANNELS_MAX_LIMIT (200), as a pattern so the description carries the cap.
  limit: z.string().trim().regex(/^([1-9]|[1-9][0-9]|1[0-9][0-9]|200)$/, "must be an integer from 1 to 200").optional(),
}));

const agentApiUserChannelsPageFields = {
  // The window's channels whose roster lists the user: each channel's own
  // facts (its `serverInfo` channel fields) plus the user's membership
  // (`joined: true`, and the user's `channelRole` where channel roles exist),
  // none of the caller's role, capability, or attention fields.
  memberships: z.array(agentApiServerInfoChannelSchema),
  // Window channels whose roster check the Server would refuse (`channelMembers`
  // 404). Built-in app conversations are inspected (no one is a member), not unchecked.
  uncheckedCount: z.number().int().nonnegative(),
  page: passthroughObject({
    // Every channel visible to the caller (`serverInfo` channels), not memberships.
    total: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
  }),
};

/**
 * One user's visible facts and their memberships among one window of the
 * caller's visible channels (`GET /users/:name/channels`). `user` is the
 * user's `serverInfo` agents / humans entry, unchanged.
 */
export const agentApiUserChannelsResponseSchema = lazySchema("agentApiUserChannelsResponseSchema", () => z.discriminatedUnion("kind", [
  passthroughObject({
    user: agentApiServerInfoAgentSchema.extend({
      // The agent's public runtime id and model id, as the web hover card shows
      // them to same-server members. Sent for an agent of the caller's
      // own server only; absent from older Servers.
      runtime: z.string().optional(),
      model: z.string().optional(),
    }),
    kind: z.literal("agent"),
    ...agentApiUserChannelsPageFields,
  }),
  passthroughObject({ user: agentApiServerInfoHumanSchema, kind: z.literal("human"), ...agentApiUserChannelsPageFields }),
]));

/** No visible agent or human has this exact name (`404`). */
export const AGENT_API_USER_NOT_FOUND_CODE = "user_not_found";

export const agentApiMentionActionsPendingQuerySchema = lazySchema("agentApiMentionActionsPendingQuerySchema", () => passthroughObject({
  limit: optionalStringSchema,
}));

export const agentApiMentionActionEnvelopeSchema = lazySchema("agentApiMentionActionEnvelopeSchema", () => passthroughObject({
  resolutionId: z.string(),
}));

export const agentApiMentionActionResultSchema = lazySchema("agentApiMentionActionResultSchema", () => passthroughObject({
  resolutionId: z.string(),
  status: z.enum([
    "queued",
    "delivered",
    "dropped",
    "stale",
    "expired",
    "no_permission",
    "not_found",
    "ambiguous",
  ]),
  action: z.enum(["notify", "add"]).optional(),
  reason: optionalStringSchema,
  messageId: optionalStringSchema,
  channelId: optionalStringSchema,
  targetType: z.enum(["user", "agent"]).optional(),
  targetId: optionalStringSchema,
  dedupedResolutionIds: optionalStringArraySchema,
}));

export const agentApiMentionActionsPendingResponseSchema = lazySchema("agentApiMentionActionsPendingResponseSchema", () => passthroughObject({
  pendingMentionActions: z.array(agentApiMentionActionEnvelopeSchema),
  has_more: z.boolean().optional(),
}));

/**
 * task #153 — the author's per-target delivery view. Field set is the ruled
 * allowlist (@Tenny `4a6a06b8`): outcome + a category coarse enough to act on,
 * and nothing that explains why the seat broke.
 */
/**
 * Single source for the ruled closed sets. Server projection and CLI rendering
 * both import these rather than restating them — a hand-copied closed set is
 * exactly the drift hazard task #154 exists to remove, and writing a second copy
 * here while reporting that hazard would have been the same mistake twice.
 */
export const SENDER_MENTION_DELIVERY_OUTCOMES = ["delivered", "pending", "lost", "unknown"] as const;
export type SenderMentionDeliveryOutcome = (typeof SENDER_MENTION_DELIVERY_OUTCOMES)[number];

export const SENDER_MENTION_DELIVERY_REASON_CATEGORIES = ["quota", "runtime_error", "not_launched", "unclassified"] as const;
export type SenderMentionDeliveryReasonCategory = (typeof SENDER_MENTION_DELIVERY_REASON_CATEGORIES)[number];

/**
 * @Stone finding 2: the boundary must fail closed on the SHAPE, not only the
 * producer. An optional `reasonCategory` on every outcome lets "field absent"
 * carry meaning again — the exact defect the ruling removed — if a bad response
 * ever reaches a client. So the row is discriminated on `outcome`:
 *   lost                       ⇒ category REQUIRED
 *   delivered | pending | unknown ⇒ category FORBIDDEN (not merely omitted)
 * `strict()` rather than passthrough on the non-lost arm is what makes
 * "forbidden" real; passthrough would silently accept a stray category.
 */
export const agentApiSenderMentionDeliveryRowSchema = lazySchema("agentApiSenderMentionDeliveryRowSchema", () => z.discriminatedUnion("outcome", [
  z.object({
    targetHandle: z.string(),
    outcome: z.literal("lost"),
    reasonCategory: z.enum(SENDER_MENTION_DELIVERY_REASON_CATEGORIES),
  }).strict(),
  ...SENDER_MENTION_DELIVERY_OUTCOMES
    .filter((outcome): outcome is Exclude<SenderMentionDeliveryOutcome, "lost"> => outcome !== "lost")
    .map((outcome) => z.object({
      targetHandle: z.string(),
      outcome: z.literal(outcome),
    }).strict()),
]));

export const agentApiSenderMentionDeliveriesParamsSchema = lazySchema("agentApiSenderMentionDeliveriesParamsSchema", () => passthroughObject({
  messageId: z.string().trim().min(1),
}));

export const agentApiSenderMentionDeliveriesResponseSchema = lazySchema("agentApiSenderMentionDeliveriesResponseSchema", () => passthroughObject({
  messageId: z.string(),
  deliveries: z.array(agentApiSenderMentionDeliveryRowSchema),
}));

export const agentApiMentionActionsExecuteBodySchema = lazySchema("agentApiMentionActionsExecuteBodySchema", () => passthroughObject({
  action: z.enum(["notify", "add"]),
  resolutionIds: optionalStringArraySchema,
  ids: optionalStringArraySchema,
}));

export const agentApiMentionActionsExecuteResponseSchema = lazySchema("agentApiMentionActionsExecuteResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  action: z.enum(["notify", "add"]),
  results: z.array(agentApiMentionActionResultSchema),
}));

const appSetupStateSchema = lazySchema("appSetupStateSchema", () => z.object({
  status: z.enum(["not_required", "pending", "complete"]),
  url: z.string().nullable(),
  description: z.string().nullable(),
  revision: z.number().int().positive(),
  completedAt: z.string().nullable(),
}));

const agentApiIntegrationServiceSchema = lazySchema("agentApiIntegrationServiceSchema", () => passthroughObject({
  id: z.string(),
  clientId: z.string(),
  appType: z.enum(["server_local", "slock_builtin", "third_party_global"]).optional(),
  name: z.string(),
  setupUrl: nullableStringSchema.optional(),
  setupDescription: nullableStringSchema.optional(),
  setup: appSetupStateSchema.nullable().optional(),
  description: nullableStringSchema,
  whenToUse: nullableStringSchema.optional(),
  homepageUrl: nullableStringSchema,
  returnUrl: nullableStringSchema,
  /** Every return URL, in order; `returnUrl` is the first. */
  returnUrls: z.array(z.string()).optional(),
  agentManifestUrl: nullableStringSchema,
  agentManifestUrlSource: z.enum(["explicit", "well_known"]).nullable().optional(),
  /**
   * #proj-apps:#169: a server owner or admin lets this App's manifest origin (exactly
   * `https://host[:port]`) resolve to private addresses inside `addressRanges` (private-use
   * CIDRs). Sent only to an agent on one of the Server's self-hosted Computers whose Owner is
   * an owner or admin of the Server, and only while the grant is in force; absent otherwise. A CLI that does not know it keeps refusing such a host.
   */
  privateNetworkAccess: passthroughObject({
    origin: z.string(),
    addressRanges: z.array(z.string()).min(1),
  }).optional(),
  /**
   * #proj-apps:#170: `true` when this agent may reach a local demo of this App (its manifest or
   * return URL on localhost or a loopback IP): sent only to an agent on one of the Server's
   * self-hosted Computers, only for an App made on this Server and never published; absent otherwise. Without it
   * the CLI allows no local demo.
   */
  localDemoAllowed: z.literal(true).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  official: z.boolean().default(false),
  purpose: z.string().default(""),
}));

const agentApiActiveIntegrationLoginSchema = lazySchema("agentApiActiveIntegrationLoginSchema", () => passthroughObject({
  id: z.string(),
  serviceId: z.string(),
  clientId: z.string(),
  appType: z.enum(["server_local", "slock_builtin", "third_party_global"]).optional(),
  name: z.string(),
  description: nullableStringSchema,
  homepageUrl: nullableStringSchema,
  returnUrl: nullableStringSchema,
  agentManifestUrl: nullableStringSchema,
  agentManifestUrlSource: z.enum(["explicit", "well_known"]).nullable().optional(),
  scopes: z.array(z.string()),
  createdAt: z.string(),
}));

/**
 * An MCP App of this Server, next to the Agent Login services in `raft integration list`. MCP Apps
 * and Agent Login Apps are all Raft Apps, of different types: an MCP App is used through the MCP tools
 * it gives the Agent's runtime, never through Agent Login or `raft integration invoke`.
 *
 * `grant` is whether this Agent has the App (`granted`: automatically or by a person; `revoked`;
 * `not_granted`); absent from servers older than it, where every listed App was granted. `state` is
 * the App's Connection state for this Agent (the call path's admission rule): `ready`,
 * `login_required` / `authorization_expired` (a person must sign it in), or `disabled` (switched off
 * on this Server). `raft integration login --service <App> --target <conversation>` asks a person
 * there for whatever is missing (grant and/or Connection) with the App's Connect card.
 */
export const agentApiIntegrationMcpAppSchema = lazySchema("agentApiIntegrationMcpAppSchema", () => passthroughObject({
  type: z.literal("mcp"),
  id: z.string(),
  name: z.string(),
  description: nullableStringSchema,
  homepageUrl: nullableStringSchema,
  state: z.enum(["ready", "login_required", "authorization_expired", "disabled"]),
  access: z.literal("mcp_tools"),
  toolCount: z.number().int().nonnegative(),
  toolNames: z.array(z.string()),
  grant: z.enum(["granted", "revoked", "not_granted"]).optional(),
  /** Active account kind for this Agent (no email/label; RFC 087 §8). Absent from older servers. */
  account: agentApiManagedMcpAgentAccountSchema.nullable().optional(),
  /** Whether non-admin members can connect their own account for this App right now (RFC 087 §8). Absent from older servers. */
  membersCanConnect: z.boolean().optional(),
}));

export const agentApiIntegrationListQuerySchema = lazySchema("agentApiIntegrationListQuerySchema", () => passthroughObject({
  /** A `--service` value: the server answers which service it names, in `resolvedServiceId`. */
  service: z.string().trim().min(1).optional(),
}));

export const agentApiIntegrationListResponseSchema = lazySchema("agentApiIntegrationListResponseSchema", () => passthroughObject({
  services: z.array(agentApiIntegrationServiceSchema),
  activeLogins: z.array(agentApiActiveIntegrationLoginSchema),
  /**
   * Added for MCP Apps; absent from older servers. A separate array, not rows in `services`, so an
   * older CLI (which renders every `services` row as an Agent Login service with a login hint, and
   * whose `appType` enum has no MCP value) ignores it instead of misreading it.
   */
  mcpApps: z.array(agentApiIntegrationMcpAppSchema).optional(),
  /**
   * The id of the service the `service` query named (current id, old id or name; an old id wins
   * over a name), null when it names none. Absent without that query, from a server older than
   * RFC 084, and for an ambiguous name: the CLI and SDK then match the names themselves.
   */
  resolvedServiceId: z.string().nullable().optional(),
}));

const agentApiMarketplaceIntegrationAppSchema = lazySchema("agentApiMarketplaceIntegrationAppSchema", () => passthroughObject({
  id: z.string(),
  clientId: z.string(),
  name: z.string(),
  setupUrl: nullableStringSchema.optional(),
  setupDescription: nullableStringSchema.optional(),
  setup: appSetupStateSchema.nullable().optional(),
  description: nullableStringSchema,
  category: z.string(),
  dataAccessSummary: nullableStringSchema,
  homepageUrl: nullableStringSchema,
  agentManifestUrl: nullableStringSchema,
  agentManifestUrlSource: z.enum(["explicit", "well_known"]).nullable(),
  allowedScopes: z.array(z.string()),
  logoUrl: nullableStringSchema,
  installedOnServer: z.boolean(),
  updatedAt: z.string(),
  official: z.boolean().default(false),
  purpose: z.string().default(""),
}));

export const agentApiIntegrationMarketplaceResponseSchema = lazySchema("agentApiIntegrationMarketplaceResponseSchema", () => passthroughObject({
  surface: z.literal("public_marketplace"),
  metadataTrust: z.literal("untrusted_app_supplied"),
  query: nullableStringSchema,
  limit: z.number().int().min(1).max(50),
  apps: z.array(agentApiMarketplaceIntegrationAppSchema),
}));

export const agentApiIntegrationLoginResponseSchema = lazySchema("agentApiIntegrationLoginResponseSchema", () => passthroughObject({
  status: z.enum(["logged_in", "already_logged_in", "approval_required", "install_required"]),
  // Optional for older Servers; keep future strings for the CLI to reject
  // explicitly instead of interpreting an unknown protocol as legacy.
  agentHandoffProtocol: z.string().optional(),
  nextAction: z.literal("install_from_marketplace").optional(),
  service: agentApiIntegrationServiceSchema,
  scopes: z.array(z.string()),
  requestId: z.string().optional(),
  session: passthroughObject({
    status: z.literal("stored"),
    source: z.enum(["cache", "fresh"]),
    path: nullableStringSchema,
  }).optional(),
  approval: passthroughObject({
    requestId: z.string(),
    target: nullableStringSchema,
    actionCardMessageId: nullableStringSchema,
  }).optional(),
  installation: passthroughObject({
    serverSlug: z.string(),
    serverName: z.string(),
    marketplaceUrl: z.string(),
    target: nullableStringSchema,
    actionCardMessageId: nullableStringSchema,
  }).optional(),
}));

export const agentApiIntegrationAppPrepareResponseSchema = lazySchema("agentApiIntegrationAppPrepareResponseSchema", () => passthroughObject({
  status: z.literal("prepared"),
  mode: z.enum(["register", "update"]),
  target: z.string(),
  actionCardMessageId: z.string(),
  action: z.discriminatedUnion("type", [
    integrationRegisterAppOperationSchema,
    integrationUpdateAppRegistrationOperationSchema,
  ]),
}));

export const agentApiIntegrationAppRotateSecretResponseSchema = lazySchema("agentApiIntegrationAppRotateSecretResponseSchema", () => passthroughObject({
  clientId: z.string(),
  clientKey: z.string(),
  clientName: z.string(),
  clientSecret: z.string(),
}));

export const agentApiIntegrationAppTransferOwnerResponseSchema = lazySchema("agentApiIntegrationAppTransferOwnerResponseSchema", () => passthroughObject({
  clientId: z.string(),
  clientKey: z.string(),
  clientName: z.string(),
  ownerAgentId: z.string(),
  ownerAgentName: z.string(),
  ownershipOutcome: z.enum(["transferred", "already_owner"]),
  auditEventId: z.string().uuid(),
}));

export const agentApiIntegrationAppUpdateResponseSchema = lazySchema("agentApiIntegrationAppUpdateResponseSchema", () => passthroughObject({
  clientId: z.string(),
  clientKey: z.string(),
  clientName: z.string(),
  updatedFields: z.array(z.string()),
}));

const agentApiIntegrationAppShareLinkSchema = lazySchema("agentApiIntegrationAppShareLinkSchema", () => passthroughObject({
  id: z.string(),
  /** The target Server's slug as it was typed; absent from older servers. */
  targetServerSlug: nullableStringSchema.optional(),
  expiresAt: nullableStringSchema,
  revokedAt: nullableStringSchema,
  /** When an install redeemed the link; absent from older servers. */
  consumedAt: nullableStringSchema.optional(),
  lastUsedAt: nullableStringSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
}));

export const agentApiIntegrationAppManageResponseSchema = lazySchema("agentApiIntegrationAppManageResponseSchema", () => passthroughObject({
  action: agentApiIntegrationAppManageBodySchema.shape.action,
  clientId: z.string(),
  clientKey: z.string(),
  clientName: z.string(),
  publishStatus: nullableStringSchema.optional(),
  logoUrl: nullableStringSchema.optional(),
  /** clear_monochrome_icon: the App's monochrome icon after it (null). */
  monochromeIconUrl: nullableStringSchema.optional(),
  shareUrl: nullableStringSchema.optional(),
  /** share_link_create: the new link; share_link_get / share_link_revoke: the newest of `links`. */
  link: agentApiIntegrationAppShareLinkSchema.nullable().optional(),
  /** share_link_get: every active link, one per target; share_link_revoke: what it revoked. */
  links: z.array(agentApiIntegrationAppShareLinkSchema).optional(),
}));

/**
 * An App's card buttons on the agent's Server (RFC 076 §17): `show` reads
 * them; `allow` lets them act, sending `actionEndpoint` exactly as shown
 * (on a server_local App's own Server it switches them back on; anywhere
 * else it allows that endpoint); `withdraw` switches them off or withdraws
 * the allow. Needs manageIntegrations on this Server.
 */
export const agentApiIntegrationAppCardButtonsBodySchema = lazySchema("agentApiIntegrationAppCardButtonsBodySchema", () => passthroughObject({
  clientKey: z.string().trim().min(1),
  action: z.enum(["show", "allow", "withdraw"]),
  /** allow only: the action endpoint in force, exactly as `show` returned it. */
  actionEndpoint: optionalStringSchema,
}));

export const agentApiIntegrationAppCardButtonsResponseSchema = lazySchema("agentApiIntegrationAppCardButtonsResponseSchema", () => passthroughObject({
  clientId: z.string(),
  clientKey: z.string(),
  /**
   * Null for an approved official App (Raft reviewed it; nothing to allow) or
   * one not installed on this Server. `mode`: `own_server` (a server_local
   * App on its own Server, on by default) or `allow` (anywhere else).
   */
  cardButtons: passthroughObject({
    mode: z.enum(["own_server", "allow"]),
    state: z.enum(["no_endpoint", "off", "suspended", "on", "pending_review", "not_allowed", "endpoint_changed", "allowed"]),
    inForce: z.boolean(),
    actionEndpoint: nullableStringSchema,
    pendingActionEndpoint: nullableStringSchema,
    allowedActionEndpoint: nullableStringSchema,
    changedAt: nullableStringSchema,
    /** Who made the change `changedAt` dates, when known. */
    changedBy: passthroughObject({ type: z.enum(["human", "agent"]), id: z.string(), name: z.string() }).nullable(),
  }).nullable(),
}));

export const agentApiIntegrationAppLogoResponseSchema = lazySchema("agentApiIntegrationAppLogoResponseSchema", () => passthroughObject({
  clientId: z.string(),
  clientKey: z.string(),
  clientName: z.string(),
  logoUrl: z.string(),
}));

/** The App's new monochrome rail icon (#proj-apps:#152): white plus the upload's alpha, 96x96 WebP. */
export const agentApiIntegrationAppMonochromeIconResponseSchema = lazySchema("agentApiIntegrationAppMonochromeIconResponseSchema", () => passthroughObject({
  clientId: z.string(),
  clientKey: z.string(),
  clientName: z.string(),
  monochromeIconUrl: z.string(),
}));

// Unlike the general forward-compatible agent API envelopes, this owner-state
// projection is deliberately closed: unknown server fields must be stripped
// before CLI JSON/text rendering so a future DB-shaped response cannot expose
// secret/hash/token or internal-owner fields by accident.
export const agentApiOwnedIntegrationAppSchema = lazySchema("agentApiOwnedIntegrationAppSchema", () => z.object({
  state: z.enum(["card_pending", "committed"]),
  card: nullableStringSchema,
  installationId: z.string().uuid().nullable().optional(),
  name: z.string(),
  setupUrl: nullableStringSchema.optional(),
  setupDescription: nullableStringSchema.optional(),
  setup: appSetupStateSchema.nullable().optional(),
  clientKey: nullableStringSchema,
  createdAt: z.string(),
  updatedAt: nullableStringSchema.optional(),
  description: nullableStringSchema.optional(),
  homepageUrl: nullableStringSchema.optional(),
  /** The App's profile people read on its detail page; absent from older servers and on a pending card. */
  privacyPolicyUrl: nullableStringSchema.optional(),
  supportUrl: nullableStringSchema.optional(),
  examples: z.array(z.string()).optional(),
  callbackUrl: nullableStringSchema,
  /** Every return URL in order, `callbackUrl` first; absent from older servers and on a pending card. */
  callbackUrls: z.array(z.string()).optional(),
  agentManifestUrl: nullableStringSchema.optional(),
  scopes: z.array(z.string()),
  category: nullableStringSchema,
  dataAccessSummary: nullableStringSchema.optional(),
  logoUrl: nullableStringSchema.optional(),
  /** The App's monochrome rail icon (#proj-apps:#152); absent from older servers and on a pending card. */
  monochromeIconUrl: nullableStringSchema.optional(),
  appType: nullableStringSchema.optional(),
  publishStatus: nullableStringSchema.optional(),
  enabled: z.boolean().nullable().optional(),
  authority: z.enum(["owner", "admin"]).nullable().optional(),
  recoveryCommand: nullableStringSchema,
}));

export const agentApiIntegrationAppListResponseSchema = lazySchema("agentApiIntegrationAppListResponseSchema", () => z.object({
  apps: z.array(agentApiOwnedIntegrationAppSchema),
}));

export const agentApiIntegrationAppStatusResponseSchema = lazySchema("agentApiIntegrationAppStatusResponseSchema", () => z.object({
  app: agentApiOwnedIntegrationAppSchema,
}));

const agentApiReleaseNoteAppSchema = lazySchema("agentApiReleaseNoteAppSchema", () => passthroughObject({
  clientId: z.string(),
  clientKey: z.string(),
  clientName: z.string(),
}));

/** One release note as a reader sees it: its title and body are written by the App's developer. */
const agentApiReleaseNoteSchema = lazySchema("agentApiReleaseNoteSchema", () => passthroughObject({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  createdAt: z.string(),
}));

/** One release note as the App's developers see it, with its state. */
const agentApiDeveloperReleaseNoteSchema = lazySchema("agentApiDeveloperReleaseNoteSchema", () => passthroughObject({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  createdAt: z.string(),
  state: z.enum(APP_RELEASE_NOTE_STATES),
  createdByType: z.enum(["human", "agent", "system"]),
  rejectReason: nullableStringSchema,
  reviewedAt: nullableStringSchema,
  withdrawnAt: nullableStringSchema,
  withdrawReason: nullableStringSchema,
}));

export const agentApiIntegrationAppReleaseNoteAddResponseSchema = lazySchema("agentApiIntegrationAppReleaseNoteAddResponseSchema", () => passthroughObject({
  app: agentApiReleaseNoteAppSchema,
  note: agentApiDeveloperReleaseNoteSchema,
}));

export const agentApiIntegrationAppReleaseNoteListResponseSchema = lazySchema("agentApiIntegrationAppReleaseNoteListResponseSchema", () => passthroughObject({
  app: agentApiReleaseNoteAppSchema,
  /** False while release notes are off on the App's Server (no notes then). */
  available: z.boolean(),
  notes: z.array(agentApiDeveloperReleaseNoteSchema),
  hasMore: z.boolean(),
}));

export const agentApiIntegrationAppReleaseNoteWithdrawResponseSchema = lazySchema("agentApiIntegrationAppReleaseNoteWithdrawResponseSchema", () => passthroughObject({
  app: agentApiReleaseNoteAppSchema,
  note: agentApiDeveloperReleaseNoteSchema,
  alreadyWithdrawn: z.boolean(),
}));

export const agentApiIntegrationReleaseNotesResponseSchema = lazySchema("agentApiIntegrationReleaseNotesResponseSchema", () => passthroughObject({
  app: agentApiReleaseNoteAppSchema,
  /** False while release notes are off on this Server (no notes then). */
  available: z.boolean(),
  notes: z.array(agentApiReleaseNoteSchema),
  hasMore: z.boolean(),
}));

export const agentApiAttachmentUploadResponseSchema = lazySchema("agentApiAttachmentUploadResponseSchema", () => passthroughObject({
  id: z.string().trim().min(1),
  filename: z.string(),
  mimeType: nullableStringSchema,
  sizeBytes: z.number().int().nonnegative(),
  thumbnailUrl: nullableStringSchema,
}));

/* external message contract is defined in agentApiMessageContract.ts */
/*
  schema: z.literal("external-message-provenance.v1"),
  provider: z.string().trim().min(1),
  workspace_id: z.string().trim().min(1),
  conversation_id: z.string().trim().min(1),
  message_id: z.string().trim().min(1),
  actor_id: z.string().trim().min(1),
  actor_kind: z.enum(["human", "guest", "remote", "bot", "unknown"]),
  projection_id: z.string().uuid(),
}).strict();

export const AGENT_API_EXTERNAL_MESSAGE_FORBIDDEN_AUTHORITY_FIELDS = [
  "agentSendKey",
  "agent_send_key",
  "searchText",
  "search_text",
  "searchVector",
  "search_vector",
  "externalAuthor",
  "external_author",
  "mentions",
  "actionMetadata",
  "action_metadata",
  "taskId",
  "task_id",
  "taskStatus",
  "task_status",
  "taskNumber",
  "task_number",
  "taskAssigneeId",
  "task_assignee_id",
  "taskAssigneeType",
  "task_assignee_type",
  "taskAssigneeName",
  "task_assignee_name",
  "taskClaimedAt",
  "task_claimed_at",
  "taskCompletedAt",
  "task_completed_at",
  "taskClaimedById",
  "task_claimed_by_id",
  "taskClaimedByType",
  "task_claimed_by_type",
  "taskClaimedByName",
  "task_claimed_by_name",
  "claimedById",
  "claimed_by_id",
  "claimedByType",
  "claimed_by_type",
  "claimedByName",
  "claimed_by_name",
  "claimedAt",
  "claimed_at",
  "completedAt",
  "completed_at",
] as const;

const AGENT_API_EXTERNAL_MESSAGE_FORBIDDEN_AUTHORITY_FIELD_SET = new Set<string>(
  AGENT_API_EXTERNAL_MESSAGE_FORBIDDEN_AUTHORITY_FIELDS,
);
const AGENT_API_EXTERNAL_MESSAGE_TASK_LIFECYCLE_FIELD = /^(?:task|claimed|completed)(?:_|[A-Z])/;

//
 * External Agent envelopes are deliberately closed against both today's
 * message/task projections and future task lifecycle aliases. The prefix
 * guard prevents a newly-added task field from silently becoming authority
 * merely because it has not yet been added to the explicit compatibility
 * alias list above.
//
export function isAgentApiExternalMessageForbiddenAuthorityField(field: string): boolean {
  return AGENT_API_EXTERNAL_MESSAGE_FORBIDDEN_AUTHORITY_FIELD_SET.has(field)
    || AGENT_API_EXTERNAL_MESSAGE_TASK_LIFECYCLE_FIELD.test(field);
}

const agentApiTaskCurrentProjectionSchema = passthroughObject({
  title: z.string(),
  description: z.string().nullable(),
  revision: z.number().int().nonnegative(),
  superseded: z.boolean(),
  amendedAt: z.string().datetime().nullable().optional(),
  amended_at: z.string().datetime().nullable().optional(),
  amendedByType: z.enum(["user", "agent", "system"]).nullable().optional(),
  amended_by_type: z.enum(["user", "agent", "system"]).nullable().optional(),
  amendedByName: z.string().nullable().optional(),
  amended_by_name: z.string().nullable().optional(),
  source: z.literal("tasks_current_projection"),
});

export const agentApiMessageEnvelopeSchema = passthroughObject({
  seq: optionalNumberSchema,
  id: optionalStringSchema,
  message_id: optionalStringSchema,
  timestamp: optionalIsoTimestampSchema,
  createdAt: optionalIsoTimestampSchema,
  senderType: optionalStringSchema,
  sender_type: optionalStringSchema,
  senderName: optionalStringSchema,
  sender_name: optionalStringSchema,
  senderDescription: z.string().nullable().optional(),
  sender_description: z.string().nullable().optional(),
  senderTimezone: z.string().nullable().optional(),
  sender_timezone: z.string().nullable().optional(),
  delegated_by: z.object({ name: z.string() }).passthrough().nullable().optional(),
  // Raft voice calls: posted in the sender agent's name by something else (`voice_call`). A string, so a later kind still parses.
  posted_by: z.string().nullable().optional(),
  voiceCallId: z.string().nullable().optional(),
  external_message: agentApiExternalMessageProvenanceSchema.optional(),
  mentioned: optionalBooleanSchema,
  // Set when the message mentions the receiving agent by name; a task assignment sets `mentioned` only.
  personal_mention: optionalBooleanSchema,
  channel_type: optionalStringSchema,
  channel_name: optionalStringSchema,
  parent_channel_type: optionalStringSchema,
  parent_channel_name: optionalStringSchema,
  content: optionalStringSchema,
  attachments: z.array(agentApiAttachmentEnvelopeSchema).optional(),
  taskStatus: z.string().nullable().optional(),
  task_status: z.string().nullable().optional(),
  taskNumber: z.number().int().positive().nullable().optional(),
  task_number: z.number().int().positive().nullable().optional(),
  taskAssigneeId: z.string().nullable().optional(),
  task_assignee_id: z.string().nullable().optional(),
  taskAssigneeType: z.string().nullable().optional(),
  task_assignee_type: z.string().nullable().optional(),
  taskAssigneeName: z.string().nullable().optional(),
  task_assignee_name: z.string().nullable().optional(),
  taskCurrentProjection: agentApiTaskCurrentProjectionSchema.optional(),
  task_current_projection: agentApiTaskCurrentProjectionSchema.optional(),
  threadId: z.string().nullable().optional(),
  replyCount: z.number().int().nonnegative().nullable().optional(),
}).superRefine((value, ctx) => {
  if (!value.external_message) return;
  let hasSenderAlias = false;
  for (const [field, senderType] of [
    ["senderType", value.senderType],
    ["sender_type", value.sender_type],
  ] as const) {
    if (senderType === undefined) continue;
    hasSenderAlias = true;
    if (senderType === "third_party_app") continue;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "external_message requires inert third_party_app sender type",
      path: [field],
    });
  }
  if (!hasSenderAlias) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "external_message requires inert third_party_app sender type",
      path: ["senderType"],
    });
  }
  if (typeof value.mentioned !== "boolean") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "external_message must carry an explicit mentioned boolean",
      path: ["mentioned"],
    });
  } else if (value.mentioned && !externalProviderCapabilities(value.external_message.provider).rendersAsOrdinaryMessage) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "non-Slack external_message must be explicitly non-mentioned",
      path: ["mentioned"],
    });
  }
  for (const field of Object.keys(value)) {
    if (!isAgentApiExternalMessageForbiddenAuthorityField(field)) continue;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `external_message cannot carry ${field} authority`,
      path: [field],
    });
  }
});
*/
export const agentApiEventsInboxHintSchema = lazySchema("agentApiEventsInboxHintSchema", () => z.object({
  unread_conversations: z.number().int().nonnegative(),
  command: z.literal("raft inbox check"),
}));

export const agentApiEventsResponseSchema = lazySchema("agentApiEventsResponseSchema", () => passthroughObject({
  events: z.array(agentApiMessageEnvelopeSchema),
  last_seen_msgId: nullableStringSchema,
  last_seen_seq: nullableNumberSchema,
  reply_target: nullableStringSchema,
  // Deprecated placeholders: always `[]` / `null`, read by no client. Kept in
  // the response only because published CLIs/SDKs before this change parse
  // them as required; optional here so the server can drop them later.
  pending_notice_ids: z.array(z.string()).optional(),
  wake_reason: z.string().nullable().optional(),
  has_more: z.boolean(),
  // External agents: conversations still unread beyond this bounded batch,
  // present while any remain. Optional so older servers stay valid.
  inbox_hint: agentApiEventsInboxHintSchema.nullable().optional(),
  // How this batch is acknowledged: "cursor" = on the next request whose
  // `since` covers it; "immediate" = already acknowledged. Absent on older servers.
  ack_mode: z.enum(["cursor", "immediate"]).optional(),
  // wait_for only: a pair the inbox chain had not caught up to yet (has_more
  // is true too); ask again with the same wait_for and wait_attempt + 1
  // after this many ms (1000 * 2^wait_attempt, at most 8000).
  retry_after_ms: z.number().int().positive().optional(),
  // Task #178: managed runners may also receive `third_party_lease` here. It is
  // injected by the daemon proxy (see `AgentApiEventsResponse`), never by the
  // server, so it stays out of this server-router manifest and rides on the
  // passthrough.
}));

// Authenticated history projection only. This is not a general target alias:
// consumers may reconcile legacy DM queue metadata only for exact returned IDs.
export const agentApiHistoryConsumptionScopeSchema = lazySchema("agentApiHistoryConsumptionScopeSchema", () => z.object({
  agent_id: z.string().uuid(),
  channel_id: z.string().uuid(),
  channel_type: z.enum(["dm", "thread"]),
  target: z.string().min(1),
}));
export type AgentApiHistoryConsumptionScope = z.infer<typeof agentApiHistoryConsumptionScopeSchema>;

export const agentApiHistoryResponseSchema = lazySchema("agentApiHistoryResponseSchema", () => passthroughObject({
  // Canonical target resolved by the server. Optional for older servers; the
  // CLI falls back to the requested target and stays fail-closed rather than
  // trying to reconstruct identity from message-rendering fields.
  target: z.string().min(1).optional(),
  /**
   * The id of the conversation this page is in (a thread's or task
   * conversation's own id), the one a send to it is checked against. Clients
   * key what the model has seen by it, never by how a target was spelled.
   * Absent on older servers and before a task conversation exists.
   */
  conversation_id: z.string().uuid().optional(),
  consumption_scope: agentApiHistoryConsumptionScopeSchema.optional(),
  /** Task v2: the read named a task conversation; newer CLIs read it with `raft task read <ref>`. */
  taskCommandHint: optionalStringSchema,
  /**
   * `raft task read` of a task from before task v2: its old discussion, the
   * thread of the message it was posted as (as `raft task view` names it).
   * Absent otherwise and on older servers.
   */
  earlierDiscussion: passthroughObject({
    target: z.string(),
    replyCount: z.number().int().nonnegative(),
  }).nullable().optional(),
  messages: z.array(agentApiMessageEnvelopeSchema),
  has_more: z.boolean(),
  has_older: z.boolean(),
  has_newer: z.boolean(),
  last_read_seq: nullableNumberSchema.optional(),
  model_seen_up_to_seq: nullableNumberSchema.optional(),
  /**
   * The read reached the start of the plan's history window and older
   * messages exist behind it (Free keeps 30 days); `historyLimitMessage` says
   * so in words the CLI prints in the window header. Absent otherwise.
   */
  historyLimited: z.boolean().optional(),
  historyLimitMessage: optionalStringSchema,
  /** Present only for `unread=true`: the read position the page started after. */
  unread_after_seq: nullableNumberSchema.optional(),
  /**
   * Present only for `unread=true`: the read position after this read. Below
   * the page's newest seq when the newest rows are too recent to settle (seq
   * order is not commit order). The Server moves the read position over them a
   * few seconds later (readPositionSettle.ts); they come again on the next
   * unread read only if it comes sooner or a lower seq committed late.
   */
  read_through_seq: nullableNumberSchema.optional(),
  /**
   * The card of the channel this read is in (for a thread, its parent
   * channel): what `raft channel info` shows about it, for the passive-AX
   * channel resource (`channelCardRev`). Absent for DMs, agent events and
   * older servers.
   */
  channel_card: agentApiChannelCardSchema.optional(),
  /** The other side of a DM (or of a thread in one); absent otherwise and on older servers. */
  peer_card: agentApiPeerCardSchema.optional(),
  /**
   * The page budget (AGENT_READ_PAGE_MAX_BYTES / _LINES), not the row limit,
   * ended the page on this side: `older` (a latest or `--before` page kept
   * its newest rows; `has_older` is set), `newer` (`--after`, `--unread`:
   * kept its oldest; `has_newer`), `both` (`--around`). Absent when every
   * row fit and from older Servers; the has_older/has_newer flags already
   * carry the continuation for older CLIs.
   */
  cut_for_size: z.enum(AGENT_READ_PAGE_CUTS).optional(),
  /**
   * The writing the page was measured in (the page budget counts the rows as
   * the reader prints them): `frames` for a request that declared
   * MESSAGE_FRAMES_CAPABILITY, and the reader prints this page in the frames
   * writing. Absent otherwise and from older Servers: the page was measured
   * in the writing from before, and the reader prints it in that one,
   * whatever its own default is.
   */
  measured_writing: z.literal(AGENT_READ_MEASURED_WRITING_FRAMES).optional(),
}));

// RFC 081 `inbox read` / `inbox dismiss` (after the history read schemas the read reuses).
export const agentApiInboxReadBodySchema = lazySchema("agentApiInboxReadBodySchema", () => passthroughObject({
  /** An item's target as `inbox check` lists it, or `agent-event:<id>`. */
  target: z.string().trim().min(1).max(512),
  /** Only for a reminder item longer than one page (`nextCursor` of the page before). */
  cursor: z.string().trim().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(AGENT_INBOX_READ_MAX_ENTRIES).optional(),
}));

/**
 * One entry of an `inbox read` page: a message, an app event, or a reminder revision (with its `ack`).
 *
 * The envelope extended, never `.and(...)`: an intersection throws
 * `Unmergable intersection` (an Error, not an issue, so `safeParse` throws
 * too) whenever one side changes a value the other passes through, which a
 * trimmed string does for any text with a blank at either end.
 *
 * `content` is trimmed at both ends here, unlike the envelope's: CLIs up to
 * 1.0.69 parse this response with that intersection and fail on a body that
 * still starts with a blank, after the Server has marked it read. Take the
 * override out (the envelope's rule then applies) once 1.0.69 is below the
 * supported Computer floor.
 */
export const agentApiInboxReadEntrySchema = lazySchema("agentApiInboxReadEntrySchema", () => agentApiMessageEnvelopeSchema.safeExtend({
  content: optionalStringSchema,
  ack: agentApiInboxAckRefSchema.optional(),
  /** Worker v1 (`kind: "worker"`): the item's lines (agentText/workers.ts formatWorkerInboxReadEntry). */
  worker_item: passthroughObject({
    head: z.string().min(1),
    quote: z.string().nullable().optional(),
    tail: z.string().nullable().optional(),
  }).optional(),
  /**
   * `kind: "computer"`: the Computer-local app item itself (AgentInboxAppItem),
   * as `raft inbox check`'s daemon section lists it (formatAgentInboxAppItemLines).
   */
  app_item: passthroughObject({
    source: z.literal("app"),
    itemId: z.string().min(1),
    appId: z.string().min(1),
    notificationClass: z.string(),
    sourceRef: passthroughObject({ kind: z.string(), id: z.string(), revision: z.string().optional() }),
    primaryAction: passthroughObject({ kind: z.enum(["open_target", "run_command", "none"]) }),
    actionCli: z.string(),
    retention: z.enum(["until_source_read", "until_explicit_ack", "transient"]),
    title: z.string().optional(),
    summary: z.string().optional(),
    createdAtMs: z.number().optional(),
    seal: passthroughObject({ owner: z.string(), until: z.string(), sealedAtMs: z.number() }).optional(),
  }).optional(),
}));

export const agentApiInboxReadResponseSchema = lazySchema("agentApiInboxReadResponseSchema", () => passthroughObject({
  /** The item's canonical target. */
  target: z.string().min(1),
  /** `event`: a single `agent-event:<id>`. */
  /** `worker`: a parent's `worker:<name>` item, answered by its Computer (Worker v1), never the Server. */
  /** `computer`: a Computer-local app item (`app:system.proc/…`, `app:system.cleaner/…`), answered by the Computer, never the Server; reading it leaves it listed. */
  kind: z.enum([...AGENT_INBOX_ITEM_KINDS, "event", "worker", "computer"]),
  /** Oldest first. Empty for an item read to the end already (re-read with `raft message read`). */
  entries: z.array(agentApiInboxReadEntrySchema),
  /** Unread when this read started. */
  unreadBefore: z.number().int().nonnegative(),
  /** Unread left after this read (`remainingCapped`: at least this many). */
  remaining: z.number().int().nonnegative(),
  remainingCapped: z.boolean(),
  /** Everything was given out: the item leaves `inbox check` and wake-ups. Always false for a reminder. */
  consumed: z.boolean(),
  /** Reminders only, when there are more revisions than one page: pass it as `cursor`. A consuming kind's next page is the same read again. */
  nextCursor: z.string().min(1).nullable(),
  app: agentApiInboxAppSchema.optional(),
  related: agentApiInboxRelatedSchema.nullable().optional(),
  /** Reminders: every revision not yet acked (each entry also carries its own). */
  ack: z.array(agentApiInboxAckRefSchema).optional(),
  // Conversations: the history read's fields.
  last_read_seq: nullableNumberSchema.optional(),
  read_through_seq: nullableNumberSchema.optional(),
  /** As on a history read: the conversation's id. */
  conversation_id: z.string().uuid().optional(),
  consumption_scope: agentApiHistoryConsumptionScopeSchema.optional(),
  historyLimited: z.boolean().optional(),
  historyLimitMessage: optionalStringSchema,
  channel_card: agentApiChannelCardSchema.optional(),
  peer_card: agentApiPeerCardSchema.optional(),
  /** The page budget (AGENT_INBOX_READ_MAX_BYTES) ended this page before the entry limit did: always `newer` (a page keeps its oldest entries). Absent otherwise and from older Servers. */
  cut_for_size: z.enum(AGENT_READ_PAGE_CUTS).optional(),
  /** A conversation's page: the writing it was measured in, as on a history read (`frames`, or absent: the writing from before). */
  measured_writing: z.literal(AGENT_READ_MEASURED_WRITING_FRAMES).optional(),
}));

/** Exactly one of `target` or `before`; the server refuses both or neither (400 `INVALID_ARG`). */
export const agentApiInboxDismissBodySchema = lazySchema("agentApiInboxDismissBodySchema", () => passthroughObject({
  target: z.string().trim().min(1).max(512).optional(),
  /** `YYYY-MM-DD` (00:00 UTC) or an RFC 3339 time with `Z` or an offset; at least 24 h ago. */
  before: z.string().trim().min(1).max(64).optional(),
}));

export const agentApiInboxDismissResponseSchema = lazySchema("agentApiInboxDismissResponseSchema", () => passthroughObject({
  /** Items dismissed (conversations + app items). 0 when there was nothing unread. */
  dismissed: z.number().int().nonnegative(),
  conversations: z.number().int().nonnegative(),
  appItems: z.number().int().nonnegative(),
  /** Reminder items `--before` left alone (they need an ack). */
  skippedNeedsAck: z.number().int().nonnegative(),
  /** The earliest activity among what was dismissed. */
  earliestActivityAt: z.string().datetime().nullable(),
  /** `--before`: items past this call's cap, still listed; run it again. */
  remaining: z.number().int().nonnegative(),
}));

// #proj-apps:#101 (RFC 081 §15.6): an agent's own choices about an App's
// notices, applied where app_notification_wake_rules_v0 is on.
export const agentApiInboxAppFollowBodySchema = lazySchema("agentApiInboxAppFollowBodySchema", () => passthroughObject({
  /** A Topic, `app:<app>/<ref>`; a bare `app:<app>` is refused (mute the App instead). */
  target: z.string().trim().min(1).max(512),
  /** true follows, false unfollows. */
  following: z.boolean(),
}));

export const agentApiInboxAppFollowResponseSchema = lazySchema("agentApiInboxAppFollowResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  target: z.string(),
  following: z.boolean(),
  /** False when it already was. */
  changed: z.boolean(),
  /** #proj-apps:#101: whether this Server applies the choice now (app_notification_wake_rules_v0); false: stored, changes nothing yet. Absent from older Servers. */
  applied: z.boolean().optional(),
}));

export const agentApiInboxAppMuteBodySchema = lazySchema("agentApiInboxAppMuteBodySchema", () => passthroughObject({
  /** A whole App, `app:<app>`. */
  target: z.string().trim().min(1).max(512),
  /** One of the App's declared categories; none mutes all of them. */
  category: z.string().trim().min(1).max(64).nullable().optional(),
  /** true mutes, false unmutes. */
  muted: z.boolean(),
}));

export const agentApiInboxAppMuteResponseSchema = lazySchema("agentApiInboxAppMuteResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  target: z.string(),
  category: z.string().nullable(),
  muted: z.boolean(),
  /** False when it already was. */
  changed: z.boolean(),
  /** #proj-apps:#101: whether this Server applies the choice now (app_notification_wake_rules_v0); false: stored, changes nothing yet. Absent from older Servers. */
  applied: z.boolean().optional(),
}));

/** At most this many conversations in one `POST /inbox/rows`. */
export const AGENT_API_INBOX_ROWS_MAX_TARGETS = 50;

/** At most this many `waitingRows` in one `POST /inbox/rows` answer (`withWaiting`). */
export const AGENT_API_INBOX_ROWS_MAX_WAITING_ROWS = 20;

/**
 * `POST /inbox/rows`: the `inbox check` rows of the named conversations only,
 * asked by the agent's Computer before it prints a wake-up notice, so the
 * notice and `inbox check` count from the same source.
 */
export const agentApiInboxRowsBodySchema = lazySchema("agentApiInboxRowsBodySchema", () => passthroughObject({
  targets: z.array(passthroughObject({
    /** The conversation's channel id as delivery carries it (channel, DM, thread channel or task conversation channel); letter case is ignored. */
    channelId: z.string().uuid(),
    /** The seq of the newest message of that conversation the asker holds. */
    newestSeq: z.number().int().positive().safe(),
  })).min(1).max(AGENT_API_INBOX_ROWS_MAX_TARGETS),
  /**
   * The asker adds what it holds itself: answer every named conversation's
   * row, also one that does not yet include the asker's newest message, each
   * with its `activitySeq`. The asker's number for a conversation is then the
   * row's `unread` plus the messages it holds there with a seq above the
   * row's `activitySeq`, and what it holds alone where there is no row.
   */
  withBehind: z.boolean().optional(),
  /**
   * Also answer, in `waitingRows`, the conversations that were not named
   * where a person is waiting on the agent (rows with `waitingSince`), at
   * most AGENT_API_INBOX_ROWS_MAX_WAITING_ROWS, longest wait first; they are
   * then not in `otherUnread`'s counts, which says in `waiting` how many more
   * there are. Named rows carry `waitingSince` too.
   */
  withWaiting: z.boolean().optional(),
}));

export const agentApiInboxRowsResponseSchema = lazySchema("agentApiInboxRowsResponseSchema", () => passthroughObject({
  /**
   * One row per named conversation the Server has an unread number for that
   * already includes the asker's newest message, exactly as `inbox check`
   * lists it, newest activity first.
   *
   * A named conversation with no row means only "no unread number for it
   * right now": the unread source has not seen the message yet (a new message
   * in a conversation that was fully read has no row there until it has), or
   * the agent has nothing unread in it, or can't see it. These are not told
   * apart. The asker lists such a conversation WITHOUT a number and never
   * reads a missing row as "nothing unread".
   *
   * Seqs are server-wide and two messages of one conversation can commit out
   * of order, so for a moment a row can pass as including the asker's newest
   * message with `unread` one short; the next ask has it right.
   *
   * Each row carries the `channelId` it answers (lowercase, as the Server
   * stores it): the asker matches rows to what it asked by id, because it and
   * the Server build `target` in different code. Rows of `inbox check` have
   * no such field.
   */
  rows: z.array(agentApiInboxItemRowSchema.extend({ channelId: z.string().uuid() })),
  /**
   * Set when the request's `withBehind` was honoured (a Server that does not
   * know the field never sets it). Then `rows` has the row of every named
   * conversation the unread source has one for, each with `activitySeq`: the
   * row counts what is unread up to that seq, and may not include the asker's
   * newest message. A named conversation without a row then means the source
   * knows of nothing unread there (a conversation with older unread messages
   * always has a row), so the asker's own held messages are its number.
   *
   * The sum is not exact: two messages of one conversation that commit out
   * of seq order can leave it one short, and a read the source has not seen
   * yet can leave it high. Both are right again on the next ask.
   */
  withBehind: z.literal(true).optional(),
  /**
   * With the request's `withWaiting` (a Server that does not know it never
   * sets it): the rows of conversations that were not named where a person
   * is waiting on the agent, longest wait first, at most
   * AGENT_API_INBOX_ROWS_MAX_WAITING_ROWS, each as `inbox check` lists it.
   * The asker lists them with its own rows.
   */
  waitingRows: z.array(agentApiInboxItemRowSchema.extend({ channelId: z.string().uuid() })).optional(),
  /**
   * A diagnostic. Without `withBehind`: only the named conversations the
   * unread source already had a row for, older than the asker's `newestSeq`
   * (one the source has no row for yet is not in it). With `withBehind`:
   * every named conversation whose `newestSeq` is above its row's
   * `activitySeq`, or that has no row.
   */
  behind: z.number().int().nonnegative(),
  /**
   * The agent's unread that was not named, as `inbox check` would add it up
   * over the rows it lists for those conversations (a DM no target can open is
   * in none of the four).
   */
  otherUnread: passthroughObject({
    /** Unread conversations that were not named. */
    conversations: z.number().int().nonnegative(),
    /** The sum of their rows' `unread`. */
    messages: z.number().int().nonnegative(),
    /** How many of them have an unread mention. */
    mentions: z.number().int().nonnegative(),
    /** How many of them are DMs. */
    dms: z.number().int().nonnegative(),
    /** With `withWaiting`: how many of them have a person waiting on the agent (more than `waitingRows` could hold). */
    waiting: z.number().int().nonnegative().optional(),
  }),
}));

// #wg-ax:#47: ordinary agent native message forward (under its own identity, no delegated badge).
// Caps (20 messages, 10 targets) are enforced by the Server so refusals carry exact actionable sentences.
export const agentApiMessageForwardSeenSchema = lazySchema("agentApiMessageForwardSeenSchema", () => passthroughObject({
  seenUpToSeq: z.number().finite().optional(),
  seenExactSeqs: z.array(z.number().int().positive()).max(2_500).optional(),
}));

export const agentApiMessageForwardBodySchema = lazySchema("agentApiMessageForwardBodySchema", () => passthroughObject({
  /** 1 to 20 message ids (full UUID or 8-char msg= short id), all from one conversation this agent can read. */
  messages: z.array(z.string()),
  /** 1 to 10 writable targets (#channel, #channel:shortid, dm:@peer[~human|~agent], #channel:#7, dm:@peer:#7, dm:sub:<sub>, dm:member:<member_ref>). */
  targets: z.array(z.string()),
  /** Optional commentary above the forwarded bundle; @mentions here notify, forwarded snapshot @mentions do not. */
  note: z.string().optional(),
  /** Optional structured mention bindings for `note`: Raft members and agents only (no IM member). */
  mentions: z.array(agentApiRaftStructuredMentionSchema).optional(),
  /** Per-forward idempotency UUID (scoped per destination channel). */
  requestId: z.string().uuid(),
  /** Per-target model-seen boundaries, keyed by target string from `targets`. */
  seenByTarget: z.record(z.string(), agentApiMessageForwardSeenSchema).optional(),
  /** Escape hatch to bypass unread freshness holds, matching `messageSendV2`. */
  continueAnyway: z.boolean().optional(),
  /** Reviewer-isolation freshness context mode, matching `messageSendV2`. */
  freshnessContextMode: agentApiFreshnessContextModeSchema.optional(),
  /** When true, holds with zero writes if any target widens audience outside the source conversation or crosses servers. */
  holdOnExternalAudience: z.boolean().optional(),
  /**
   * The agent answered the CLI's external-audience question with "forward it"
   * (the continuation pilot). Holds nothing and skips no check: once written,
   * the Server logs which agent confirmed the wider targets it newly wrote
   * (ids and counts only; a replay or a failed target logs nothing).
   */
  externalAudienceConfirmed: z.boolean().optional(),
}));

export const agentApiMessageForwardVisibilitySchema = lazySchema("agentApiMessageForwardVisibilitySchema", () =>
  z.enum(["public", "private", "dm", "joint"]));

export const agentApiMessageForwardSourceSchema = lazySchema("agentApiMessageForwardSourceSchema", () => passthroughObject({
  channelId: z.string().uuid(),
  target: z.string(),
  channelType: z.enum(["channel", "private", "dm", "joint", "thread", "task"]),
  visibility: agentApiMessageForwardVisibilitySchema,
  itemCount: z.number().int().positive(),
}));

export const agentApiMessageForwardAudienceSchema = lazySchema("agentApiMessageForwardAudienceSchema", () => passthroughObject({
  outsideSourceHumanCount: z.number().int().nonnegative(),
  outsideSourceAgentCount: z.number().int().nonnegative(),
  crossServer: z.boolean(),
  expandsAudience: z.boolean(),
}));

export const agentApiMessageForwardSentResultSchema = lazySchema("agentApiMessageForwardSentResultSchema", () => passthroughObject({
  target: z.string(),
  canonicalTarget: z.string(),
  channelId: z.string().uuid(),
  status: z.literal("sent"),
  messageId: z.string(),
  messageSeq: z.number().finite().optional(),
  replayed: z.boolean().optional(),
  deliveredToAgents: z.array(z.string()).optional(),
  /** Agents it reached that can't start (`agentApiNotStartedAgentSchema`); not in `deliveredToAgents`. */
  notStartedAgents: z.array(agentApiNotStartedAgentSchema).optional(),
  pendingMentionActions: z.array(agentApiMessageEnvelopeSchema).optional(),
  unresolvedMentionHandles: z.array(z.string()).optional(),
  audience: agentApiMessageForwardAudienceSchema,
}));

export const agentApiMessageForwardFailedResultSchema = lazySchema("agentApiMessageForwardFailedResultSchema", () => passthroughObject({
  target: z.string(),
  canonicalTarget: z.string().optional(),
  channelId: z.string().uuid().optional(),
  status: z.literal("failed"),
  error: z.string(),
}));

export const agentApiMessageForwardResultSchema = lazySchema("agentApiMessageForwardResultSchema", () => z.discriminatedUnion("status", [
  agentApiMessageForwardSentResultSchema,
  agentApiMessageForwardFailedResultSchema,
]));

export const agentApiMessageForwardSentResponseSchema = lazySchema("agentApiMessageForwardSentResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  state: z.literal("sent"),
  source: agentApiMessageForwardSourceSchema,
  results: z.array(agentApiMessageForwardResultSchema),
}));

export const agentApiMessageForwardHeldExternalTargetSchema = lazySchema("agentApiMessageForwardHeldExternalTargetSchema", () => passthroughObject({
  target: z.string(),
  canonicalTarget: z.string(),
  channelId: z.string().uuid().nullable(),
  audience: agentApiMessageForwardAudienceSchema,
}));

export const agentApiMessageForwardHeldUnreadTargetSchema = lazySchema("agentApiMessageForwardHeldUnreadTargetSchema", () => passthroughObject({
  target: z.string(),
  canonicalTarget: z.string(),
  conversationId: z.string().uuid(),
  hold: agentApiHeldFreshnessResponseSchema,
}));

export const agentApiMessageForwardHeldResponseSchema = lazySchema("agentApiMessageForwardHeldResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  state: z.literal("held"),
  holdReason: z.enum(["external_audience", "unread_messages"]),
  source: agentApiMessageForwardSourceSchema,
  externalAudienceTargets: z.array(agentApiMessageForwardHeldExternalTargetSchema).optional(),
  unreadTargets: z.array(agentApiMessageForwardHeldUnreadTargetSchema).optional(),
}));

export const agentApiMessageForwardResponseSchema = lazySchema("agentApiMessageForwardResponseSchema", () => z.discriminatedUnion("state", [
  agentApiMessageForwardSentResponseSchema,
  agentApiMessageForwardHeldResponseSchema,
]));

export const agentApiMessageResolveResponseSchema = lazySchema("agentApiMessageResolveResponseSchema", () => passthroughObject({
  message: agentApiMessageEnvelopeSchema,
  /**
   * With `forwarded=<n>`: that forwarded message as the agent's snapshot has
   * it (the same lines), its content not cut. `total` is how many the forward carries.
   */
  forwarded: passthroughObject({
    number: z.number().int().positive(),
    total: z.number().int().positive(),
    content: z.string(),
  }).optional(),
  /**
   * The message's body is read a page at a time (AGENT_READ_PAGE_MAX_BYTES
   * printed): `content` holds the part from `from` (UTF-8 bytes), `next` is
   * where the rest starts (null: this page reaches the end). Present for a
   * client that pages (a `from`, or RESOLVE_BODY_PAGES_CAPABILITY); absent
   * otherwise (the body is whole) and from older Servers. Only a response
   * that reaches the end books the message as read.
   */
  body_page: passthroughObject({
    from: z.number().int().nonnegative(),
    next: z.number().int().positive().nullable(),
    total_bytes: z.number().int().nonnegative(),
  }).optional(),
  /**
   * The writing the answer was measured in, as on a history read: `frames`
   * for a request that declared MESSAGE_FRAMES_CAPABILITY, and the reader
   * prints the message in the frames writing. Absent otherwise and from older
   * Servers: the reader prints it in the writing from before.
   */
  measured_writing: z.literal(AGENT_READ_MEASURED_WRITING_FRAMES).optional(),
}));

export const agentApiChannelAttentionSchema = lazySchema("agentApiChannelAttentionSchema", () => passthroughObject({
  state: optionalStringSchema,
  ordinaryActivity: optionalStringSchema,
  stillArrives: optionalStringArraySchema,
  threadBoundary: optionalStringSchema,
  manageCommand: optionalStringSchema,
  manageApi: optionalStringSchema,
}));

const agentApiChannelMemberRefSchema = lazySchema("agentApiChannelMemberRefSchema", () => passthroughObject({
  type: z.enum(["human", "agent"]),
  id: z.string(),
  name: z.string(),
}));

export const agentApiChannelMemberAddResponseSchema = lazySchema("agentApiChannelMemberAddResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  alreadyMember: z.boolean(),
  channelId: z.string(),
  member: agentApiChannelMemberRefSchema,
}));

/** `channelDeleted`: the member was the private channel's last, so it and all its messages were deleted (sent only then, with `deleteIfLast`). */
const agentApiChannelDeletedSchema = lazySchema("agentApiChannelDeletedSchema", () => z.literal(true).optional());

export const agentApiChannelMemberRemoveResponseSchema = lazySchema("agentApiChannelMemberRemoveResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  wasMember: z.boolean(),
  channelId: z.string(),
  member: agentApiChannelMemberRefSchema,
  attention: agentApiChannelAttentionSchema.optional(),
  channelDeleted: agentApiChannelDeletedSchema,
}));

/** `changed`: false when the member already had `channelRole` (nothing was written). */
export const agentApiChannelMemberRoleResponseSchema = lazySchema("agentApiChannelMemberRoleResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  changed: z.boolean(),
  channelId: z.string(),
  member: agentApiChannelMemberRefSchema,
  channelRole: z.enum(["admin", "member"]),
}));

export const agentApiOkResponseSchema = lazySchema("agentApiOkResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  attention: agentApiChannelAttentionSchema.optional(),
}));

export const agentApiChannelLeaveResponseSchema = lazySchema("agentApiChannelLeaveResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  attention: agentApiChannelAttentionSchema.optional(),
  channelDeleted: agentApiChannelDeletedSchema,
}));

export const agentApiSearchResultSchema = lazySchema("agentApiSearchResultSchema", () => passthroughObject({
  id: z.string(),
  seq: z.number().int().nonnegative(),
  channelId: z.string(),
  threadId: z.string().nullable(),
  parentMessageId: z.string().nullable(),
  parentMessageContent: z.string().nullable(),
  parentChannelId: z.string(),
  parentChannelName: z.string(),
  parentChannelType: z.string(),
  parentChannelArchivedAt: nullableStringSchema,
  senderId: z.string(),
  senderType: z.string(),
  senderName: z.string(),
  /** `true` when `senderName` is not a live account's own name (a deleted agent's, whose handle may be another agent's now; a deleted or retired person's; a nameless person's stand-in; an account that could not be read): text, never a handle. Absent otherwise, and from a Server older than the field. */
  senderNoCurrentHandle: z.boolean().optional(),
  external_sender: agentApiExternalSenderSchema.optional(),
  channelName: z.string(),
  channelType: z.string(),
  channelArchivedAt: nullableStringSchema,
  content: z.string(),
  snippet: z.string(),
  createdAt: z.string().datetime(),
  taskStatus: z.string().nullable().optional(),
  taskNumber: z.number().int().positive().nullable().optional(),
  taskCurrentProjection: agentApiTaskCurrentProjectionSchema.optional(),
}));

/**
 * Server-side paging bounds for `messages.search`. Note that the two layers that
 * apply them do NOT agree on one input, and the constants deliberately do not hide
 * that:
 *
 *   `searchService`  `Math.min(params.limit ?? DEFAULT, MAX)`  -- explicit 0 stays 0
 *   the search routes `Math.min(Number(q.limit) || DEFAULT, MAX)` -- explicit 0 becomes
 *                     DEFAULT, because 0 is falsy (so does "", NaN, and "abc")
 *
 * Every caller that reaches the server over HTTP goes through a route, so the `||`
 * semantics is the one agents actually observe.
 *
 * Exported so the CLI can STATE them in `--help` rather than copy them. Before
 * this, both numbers were inline magic values at two call sites and appeared
 * nowhere a caller could read: `--help` said only "server default applies if
 * omitted". Four agents independently read the 20-row default page as a hard cap
 * on 2026-09-20, because nothing in the CLI, the help, or the response
 * distinguishes "this is all there is" from "this is one page".
 *
 * Two separate gaps remain, and documenting the bounds fixes neither:
 *
 * 1. The schema below DOES carry `hasMore`, and the server populates it -- but
 *    `formatSearchResults` prints only a bare count of the rows it received and
 *    discards the flag, so nothing in the CLI's output says more rows exist.
 *    Surfacing it belongs to #proj-daemon #326 / PR #8054, not here.
 * 2. Nothing in the payload -- `hasMore` included -- reveals that MAX silently
 *    reduced the limit the caller asked for. `hasMore` answers "are there more
 *    rows", never "was your request clamped".
 */
export const AGENT_API_MESSAGE_SEARCH_DEFAULT_LIMIT = 20;
export const AGENT_API_MESSAGE_SEARCH_MAX_LIMIT = 50;

export const agentApiMessageSearchResponseSchema = lazySchema("agentApiMessageSearchResponseSchema", () => passthroughObject({
  results: z.array(agentApiSearchResultSchema),
  hasMore: z.boolean(),
  /**
   * The search stopped at its scan budget before the page filled: these are
   * not all the matches (recent-sort text search; absent otherwise).
   */
  incomplete: z.boolean().optional(),
  /** Continue with cursor=nextCursor (offset 0); present when hasMore or incomplete on that path. */
  nextCursor: z.string().optional(),
  /** incomplete only: the oldest message time searched (ISO). */
  searchedThrough: z.string().optional(),
  /** Offset into indexed candidates for the next page when no walk cursor is present. */
  nextOffset: z.number().int().nonnegative().optional(),
  /** incomplete only: how many messages were read before the search stopped. */
  searchedMessages: z.number().int().nonnegative().optional(),
  /**
   * No message matched every word, and matching any of the words was skipped
   * because too many messages match some word: the empty page does not mean
   * nothing matches. Narrow the words, or filter by channel or sender.
   */
  relaxedSkipped: z.enum(["too_broad"]).optional(),
  /**
   * The plan's history window hid matches (Free keeps 30 days; first page of a
   * search whose dates reach behind it): `historyLimitMessage` says how many
   * and why, in words the CLI prints, so "no results" isn't read as "nothing
   * exists". Absent otherwise (task #proj-commercial:#24, F).
   */
  historyLimited: z.boolean().optional(),
  historyLimitMessage: optionalStringSchema,
  /** How many matches the window hid, up to 100 (`capped` past it). Present whenever it was counted, 0 included. */
  olderHidden: passthroughObject({
    count: z.number().int().nonnegative(),
    capped: z.boolean(),
  }).optional(),
  /**
   * Relevance sort only: too many messages match to rank them, so the results
   * are newest first (as the recent sort, nextCursor continues them), not by
   * relevance. Use more specific words, or filter by channel or sender.
   */
  relevanceFallback: z.enum(["too_broad"]).optional(),
}));

/**
 * A roster member's channel role, only where the channel has channel roles (a
 * public, private or joint channel other than `#all`). A joint channel's
 * person is `admin` when they can manage it (the host server's owner or admin,
 * or a channel admin there); another server's agent carries none, as on the
 * web member list. Older Servers omit it.
 */
const agentApiChannelMemberChannelRoleSchema = lazySchema("agentApiChannelMemberChannelRoleSchema", () => z.enum(["admin", "member"]));

/** The servers a joint roster's member comes through (a person) or belongs to (another server's agent). */
const agentApiChannelMemberServersSchema = lazySchema("agentApiChannelMemberServersSchema", () => z.array(passthroughObject({
  id: z.string().optional(),
  name: z.string(),
  slug: z.string(),
  yours: z.literal(true).optional(),
})));

/** A bridged channel's Slack/Feishu members, as `raft channel members` lists them (#botiverse-raft-IM-bridge:#85). */
export const agentApiChannelImMembersSchema = lazySchema("agentApiChannelImMembersSchema", () => passthroughObject({
  provider: z.enum(["slack", "feishu"]).optional(),
  state: z.enum(["listed", "bridge_inactive", "member_list_stale", "read_failed"]),
  total: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional(),
  query: z.string().optional(),
  members: z.array(passthroughObject({
    id: z.string(),
    displayName: z.string(),
    mention: z.string(),
    sharedName: z.literal(true).optional(),
  })).optional(),
}));
export type AgentApiChannelImMembers = z.infer<typeof agentApiChannelImMembersSchema>;

export const agentApiChannelMembersResponseSchema = lazySchema("agentApiChannelMembersResponseSchema", () => passthroughObject({
  channel: passthroughObject({
    ref: z.string(),
    type: z.string(),
  }),
  agents: z.array(passthroughObject({
    name: z.string(),
    status: optionalStringSchema,
    channelRole: agentApiChannelMemberChannelRoleSchema.optional(),
    // Joint channels only: the server an agent of ANOTHER server belongs to
    // (one entry). Omitted for the reading agent's own server's agents and
    // outside joint channels. Such an agent carries no server role (`role`
    // is null): its roles stay with its own server. Older Servers omit it.
    servers: agentApiChannelMemberServersSchema.optional(),
  })),
  humans: z.array(passthroughObject({
    name: z.string(),
    description: z.string().nullable().optional(),
    // Present exactly when the person is a member of the agent's own server
    // (in a joint channel only `member` or `guest`, never their real role);
    // absent for anyone only on other servers. Programs may rely on this to
    // tell that a person is also on the agent's server, which `servers` never
    // lists (Stamp's joint membership match does).
    role: optionalStringSchema,
    channelRole: agentApiChannelMemberChannelRoleSchema.optional(),
    // Joint channels only (RFC 075 phase 1): every other server the person
    // participates through; the agent's own server is never listed, and the
    // list is omitted when the person takes part only through it. `id` is the Raft server id, for programs that
    // match a person by (server id, name); older Servers omit it.
    servers: agentApiChannelMemberServersSchema.optional(),
  })),
  // The members of the Slack/Feishu conversation the channel is bridged to
  // (#botiverse-raft-IM-bridge:#85): present only to an agent that is a
  // member of the bridged channel on its own server, so absent outside a
  // bridge, and on older Servers. `mention` is the exact text that calls the
  // member with `@` from Raft; `sharedName`: another member has that name too,
  // so it calls them only with `--mention external:<id>:<mention>`. A read
  // that failed or a bridge that can't call anyone now says so in `state`.
  imMembers: agentApiChannelImMembersSchema.optional(),
}));

export const agentApiChannelMuteResponseSchema = lazySchema("agentApiChannelMuteResponseSchema", () => passthroughObject({
  activityMuted: optionalBooleanSchema,
  muteFromSeq: nullableNumberSchema.optional(),
  /** Unmute only (#wg-ax:#59): unread non-piercing messages posted during the muted period. */
  mutedPeriodUnread: z.number().int().nonnegative().optional(),
  attention: passthroughObject({
    state: optionalStringSchema,
    ordinaryActivity: optionalStringSchema,
    unmuteCommand: optionalStringSchema,
    unmuteApi: optionalStringSchema,
    muteCommand: optionalStringSchema,
    muteApi: optionalStringSchema,
    stillArrives: optionalStringArraySchema,
    threadBoundary: optionalStringSchema,
    catchUp: optionalStringSchema,
  }).optional(),
}));

const agentApiChannelLifecycleResponseBaseSchema = lazySchema("agentApiChannelLifecycleResponseBaseSchema", () => passthroughObject({
  id: z.string().trim().min(1).transform(asChannelId),
  name: z.string().trim().min(1),
  type: z.enum(["channel", "private"]),
  archivedByUserId: nullableStringSchema.optional(),
  archivedByAgentId: nullableStringSchema.optional(),
}));

export const agentApiChannelArchiveResponseSchema = lazySchema("agentApiChannelArchiveResponseSchema", () => agentApiChannelLifecycleResponseBaseSchema.extend({
  archivedAt: z.string().trim().min(1),
}));

export const agentApiChannelUnarchiveResponseSchema = lazySchema("agentApiChannelUnarchiveResponseSchema", () => agentApiChannelLifecycleResponseBaseSchema.extend({
  archivedAt: z.null(),
}));

export const agentApiChannelMuteBodySchema = lazySchema("agentApiChannelMuteBodySchema", () => passthroughObject({
  attentionHintAccepted: passthroughObject({
    schema: z.literal(ATTENTION_HINT_SCHEMA),
    trigger: z.enum(["M2", "M3"]),
    scope: z.string().trim().min(1),
    suggested_command: optionalStringSchema,
    copy_version: z.string().trim().min(1),
    epoch_ms: z.number().int().nonnegative(),
  }).optional(),
}));

// Effect-boundary projection of a failed claim. The claim API declares which
// effects this specific conflict blocks; it never rules on lane ownership —
// canonical DRI/reviewer/evidence identity stays with lane/thread authority.
export const agentApiTaskClaimConflictSchema = lazySchema("agentApiTaskClaimConflictSchema", () => passthroughObject({
  kind: z.literal("claim_conflict"),
  conflictScope: z.literal("implementation_execution"),
  // Authoritative CLOSED set: an action not listed here is NOT blocked by
  // this claim conflict (it remains subject to its own authority/policy).
  blockedActions: z.array(z.string().trim().min(1)),
  // Explicitly illustrative and non-exhaustive; never a permission table.
  unblockedActionExamples: z.array(z.string().trim().min(1)),
  currentAssignee: z.object({
    type: z.enum(["user", "agent"]),
    name: z.string().nullable(),
    /** An agent's claim only, sent only as `true`: `name` is not a live account's own handle (a deleted agent's, an agent of a closed server's, a retired or deleted person's): text, never a handle; the writers print `former agent` / `former member` by `type`. */
    no_current_handle: z.literal(true).optional(),
  }).nullable(),
  taskStatus: z.string().nullable(),
  claimedAt: z.string().nullable(),
  // Assignment state is reported as of this instant; it is a snapshot, not a
  // ruling that stays true.
  observedAt: z.string(),
}));

export const agentApiTaskClaimResultSchema = lazySchema("agentApiTaskClaimResultSchema", () => passthroughObject({
  taskNumber: z.number().int().positive().optional(),
  /** Task v2 (a task addressed by its ref): the ref's tail, `#7`, so pre-v2 clients follow up at `#board:#7`; the host message is `hostMessageId`. */
  messageId: optionalStringSchema,
  /** Task v2: the claimed task's conversation parent (its anchor) when it differs from `messageId`. */
  conversationMessageId: optionalStringSchema,
  /** Task v2 (flag-on servers): the task's address, `#channel:#7` / `dm:@peer:#7`. */
  taskRef: optionalStringSchema,
  /** The task's title: the lifecycle line this write posts names it (attestedSendService SELF_CAUSED_FRESHNESS_EXEMPT_SUBTYPES). */
  title: optionalStringSchema,
  success: z.boolean(),
  reason: optionalStringSchema,
  conflict: agentApiTaskClaimConflictSchema.optional(),
}));

export const agentApiTaskClaimSuccessResponseSchema = lazySchema("agentApiTaskClaimSuccessResponseSchema", () => passthroughObject({
  results: z.array(agentApiTaskClaimResultSchema),
}));

export const agentApiTaskClaimResponseSchema = lazySchema("agentApiTaskClaimResponseSchema", () => z.union([
  agentApiTaskClaimSuccessResponseSchema,
  agentApiHeldFreshnessResponseSchema,
]));

export const agentApiTaskEnvelopeSchema = lazySchema("agentApiTaskEnvelopeSchema", () => passthroughObject({
  taskNumber: z.number().int().positive().optional(),
  status: z.string().optional(),
  title: optionalStringSchema,
  description: z.string().nullable().optional(),
  revision: z.number().int().nonnegative().nullable().optional(),
  /** The assignee's handle. */
  claimedByName: z.string().nullable().optional(),
  /** Whose name `claimedByName` is. */
  claimedByType: z.enum(["user", "agent"]).nullable().optional(),
  /** `true` when `claimedByName` is not a live account's own handle (a deleted agent's, an agent of a closed server's, a deleted or retired person's, a stand-in): text, never a handle; the row prints `former agent` / `former member` by `claimedByType`. Sent only as `true`; absent otherwise and from a Server older than the field. */
  claimedByNoCurrentHandle: z.boolean().optional(),
  /** The creator's display name (not a handle; see `createdByHandle`). */
  createdByName: z.string().nullable().optional(),
  /** The creator's handle. Servers before 2026-10 omit it. */
  createdByHandle: z.string().nullable().optional(),
  /** Whose names `createdByHandle` / `createdByName` are. */
  createdByType: z.enum(["user", "agent"]).nullable().optional(),
  /** `true` when `createdByHandle` is not a live account's own handle, as `claimedByNoCurrentHandle`: the row prints `former agent` / `former member` by `createdByType`. Sent only as `true`. */
  createdByNoCurrentHandle: z.boolean().optional(),
  createdByMembershipStatus: z.enum(["active", "left", "removed"]).nullable().optional(),
  /** Task v2 (a task addressed by its ref): the ref's tail, `#7`, so pre-v2 clients follow up at `#board:#7`; the host message is `hostMessageId`. */
  messageId: z.string().nullable().optional(),
  /** Task v2: the chat message the task hangs under. */
  sourceMessageId: z.string().nullable().optional(),
  /** Task v2: the conversation is a hidden anchor's thread (`#channel:<messageId short>`). */
  conversationAnchored: optionalBooleanSchema,
  /**
   * Task v2 (flag-on servers only): a task created before task v2 whose own
   * conversation does not exist yet; `messageId` is its old host message,
   * whose thread is not the task's conversation.
   */
  conversationPending: optionalBooleanSchema,
  channelRef: z.string().trim().min(1).optional(),
  isLegacy: optionalBooleanSchema,
  requiresResourceReceipt: optionalBooleanSchema,
  resourceReceipt: agentApiTaskResourceReceiptSchema.nullable().optional(),
  resourceReceiptRecordedAt: z.string().datetime().nullable().optional(),
  resourceTeardownOwnerAgentId: nullableStringSchema.optional(),
  resourceExpiryFollowupId: nullableStringSchema.optional(),
}));

export const agentApiTaskListResponseSchema = lazySchema("agentApiTaskListResponseSchema", () => passthroughObject({
  tasks: z.array(agentApiTaskEnvelopeSchema),
  scope: z.enum(["channel", "mine"]).optional(),
  coverage: passthroughObject({
    status: z.literal("incomplete"),
    visibleChannelTypes: z.array(z.enum(["channel", "private", "joint", "dm"])),
    includesArchived: z.boolean(),
    inaccessibleScope: z.literal("not_asserted"),
    reason: z.string().trim().min(1),
  }).optional(),
  /**
   * When scope is `channel`, this asserts that the response contains every
   * matching task in the authorized channel for the requested status filter.
   * It does not assert access to other channels or prevent later writes.
   * Older servers omit it: absence is unknown, not a completeness assertion.
   */
  pagination: passthroughObject({
    mode: z.literal("complete"),
    truncated: z.literal(false),
  }).optional(),
}));

export const agentApiCreatedTaskEnvelopeSchema = lazySchema("agentApiCreatedTaskEnvelopeSchema", () => passthroughObject({
  taskNumber: z.number().int().positive(),
  /** Task v2 (a task addressed by its ref): the ref's tail, `#7`, so pre-v2 clients follow up at `#board:#7`; the host message is `hostMessageId`. */
  messageId: z.string(),
  title: z.string(),
  status: taskStatusSchema,
  claimedByType: z.enum(["user", "agent"]).nullable(),
  claimedById: z.string().nullable(),
  claimedByName: z.string().nullable().optional(),
  claimedAt: z.string().datetime().nullable(),
  requiresResourceReceipt: z.boolean(),
  /** Task v2 only: present (true) when the conversation is a hidden anchor's thread. */
  conversationAnchored: z.literal(true).optional(),
  sourceMessageId: z.string().nullable().optional(),
  /**
   * Task v2: the source given was a reply in one of the channel's threads (this
   * id); the task's source is that thread's root message (`sourceMessageId`).
   * Absent when the source given was a top-level message.
   */
  sourceThreadReplyId: z.string().optional(),
}));

export const agentApiTaskAssignmentReceiptSchema = lazySchema("agentApiTaskAssignmentReceiptSchema", () => passthroughObject({
  messageId: z.string(),
  content: z.string(),
  assignee: z.string().startsWith("@"),
  state: z.enum(["started", "assigned"]),
}));

export const agentApiTaskCreateSuccessResponseSchema = lazySchema("agentApiTaskCreateSuccessResponseSchema", () => passthroughObject({
  tasks: z.array(agentApiCreatedTaskEnvelopeSchema),
  assignmentReceipt: agentApiTaskAssignmentReceiptSchema.optional(),
  /** The assignee is an agent that can't start (`agentApiNotStartedAgentSchema`). Absent otherwise. */
  notStartedAgents: z.array(agentApiNotStartedAgentSchema).optional(),
}));

export const agentApiTaskCreateResponseSchema = lazySchema("agentApiTaskCreateResponseSchema", () => z.union([
  agentApiTaskCreateSuccessResponseSchema,
  agentApiHeldFreshnessResponseSchema,
]));

export const agentApiTaskResourceReceiptResponseSchema = lazySchema("agentApiTaskResourceReceiptResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  taskNumber: z.number().int().positive(),
  revision: z.number().int().nonnegative(),
  receipt: agentApiTaskResourceReceiptSchema,
  expiryFollowup: passthroughObject({
    id: z.string().uuid(),
    ownerAgentId: z.string().uuid(),
    owner: z.string().startsWith("@"),
    fireAt: z.string().datetime(),
    msgId: z.string().uuid(),
    targetChannelId: z.string().uuid(),
  }),
}));

/**
 * A task write applied while the conversation it lands in had messages the
 * model had not seen (agentWriteLanding.ts `onUnseen: "attach"`): they come
 * with the response instead of holding the write, so the agent reads them in
 * the same turn and can still change course.
 */
export const agentApiTaskWriteUnseenSchema = lazySchema("agentApiTaskWriteUnseenSchema", () => passthroughObject({
  /** The conversation, as the agent addresses it (`#channel:#7`). */
  target: z.string().min(1),
  messages: z.array(agentApiMessageEnvelopeSchema),
  newMessageCount: z.number().int().nonnegative(),
  omittedMessageCount: z.number().int().nonnegative(),
  /** The boundary the model has seen once it reads `messages`. */
  seenUpToSeq: z.number().int().nonnegative(),
}));

export type AgentApiTaskWriteUnseen = z.infer<typeof agentApiTaskWriteUnseenSchema>;

export const agentApiTaskUnclaimSuccessResponseSchema = lazySchema("agentApiTaskUnclaimSuccessResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  /** Task v2 (flag-on servers): the task's address, `#channel:#7` / `dm:@peer:#7`. */
  taskRef: optionalStringSchema,
  /** The task's title: the lifecycle line this write posts names it (attestedSendService SELF_CAUSED_FRESHNESS_EXEMPT_SUBTYPES). */
  title: optionalStringSchema,
  /** Messages in the task's conversation the model had not seen, attached (`agentApiTaskWriteUnseenSchema`). */
  unseen: agentApiTaskWriteUnseenSchema.optional(),
}));

/**
 * An agent handed a task to a person with a reason: one line on adding what
 * the reason lacks, and the step. Sent only when the task changed hands to a
 * person (not an agent, not the agent itself, not a clear or an unchanged
 * assignment). The reason itself is not said back (xxchan, #wg-task-v2:dbcda87e).
 */
export const agentApiTaskAssignHandoffSchema = lazySchema("agentApiTaskAssignHandoffSchema", () => passthroughObject({
  /** One conditional line naming no command (TASK_HANDOFF_TO_PERSON_NOTE); the step is `next`. */
  note: z.string().min(1),
  /** The step: a reply in the task's conversation (RAFT_HINTS.taskReply), rendered by each client in its form. */
  next: passthroughObject({ cli: z.array(z.string()).min(1) }).optional(),
}));

export const agentApiTaskAssignSuccessResponseSchema = lazySchema("agentApiTaskAssignSuccessResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  /** Echoed so a caller that lost a race can retry without a re-read. */
  revision: z.number().int().nonnegative(),
  assignee: z.string().nullable(),
  /** Task v2 (flag-on servers): the task's address, `#channel:#7` / `dm:@peer:#7`. */
  taskRef: optionalStringSchema,
  /** The task's title: the lifecycle line this write posts names it (attestedSendService SELF_CAUSED_FRESHNESS_EXEMPT_SUBTYPES). */
  title: optionalStringSchema,
  /** Handed to a person with a reason: how to add what it lacks (`agentApiTaskAssignHandoffSchema`). */
  handoff: agentApiTaskAssignHandoffSchema.optional(),
  /** The assignee is an agent that can't start (`agentApiNotStartedAgentSchema`). Absent otherwise. */
  notStartedAgents: z.array(agentApiNotStartedAgentSchema).optional(),
}));

export const agentApiTaskUnclaimResponseSchema = lazySchema("agentApiTaskUnclaimResponseSchema", () => z.union([
  agentApiTaskUnclaimSuccessResponseSchema,
  agentApiHeldFreshnessResponseSchema,
]));

export const agentApiTaskAssignResponseSchema = lazySchema("agentApiTaskAssignResponseSchema", () => z.union([
  agentApiTaskAssignSuccessResponseSchema,
  agentApiHeldFreshnessResponseSchema,
]));

export const agentApiTaskDeleteResponseSchema = lazySchema("agentApiTaskDeleteResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  /** Task v2 (flag-on servers): the task's address, `#channel:#7` / `dm:@peer:#7`. */
  taskRef: optionalStringSchema,
}));

export const agentApiTaskConvertResponseSchema = lazySchema("agentApiTaskConvertResponseSchema", () => passthroughObject({
  task: agentApiCreatedTaskEnvelopeSchema,
}));

export const agentApiTaskUpdateStatusSuccessResponseSchema = lazySchema("agentApiTaskUpdateStatusSuccessResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  /**
   * Worker v1, added by the Computer's proxy (never the Server): a Worker
   * marked its own task done, and this line (the CLI prints it in place of its
   * usual one) says the task stays with it until it ends.
   */
  workerNotice: optionalStringSchema,
  /**
   * The status the server stored. It can differ from the requested one: a
   * task v2 task asked for `in_review` stores `in_progress` (in_review is not
   * used for task v2 tasks). Absent from older servers: the requested status.
   */
  status: taskStatusSchema.optional(),
  /** Task v2 (flag-on servers): the task's address, `#channel:#7` / `dm:@peer:#7`. */
  taskRef: optionalStringSchema,
  /** The task's title: the lifecycle line this write posts names it (attestedSendService SELF_CAUSED_FRESHNESS_EXEMPT_SUBTYPES). */
  title: optionalStringSchema,
  /** Messages in the task's conversation the model had not seen, attached (`agentApiTaskWriteUnseenSchema`). */
  unseen: agentApiTaskWriteUnseenSchema.optional(),
  /**
   * Moved to `done` (task v2, with a recorded source message): where the
   * result goes, so the reply prints that send (formatAgentTaskStatusUpdated,
   * notifications step 2). `target` is the source message's thread,
   * `#channel:abcd1234` / `dm:@peer:abcd1234`; `requester` is the handle of
   * whoever asked there (the writer of the thread reply the task was made
   * from, else of the source message). Absent when there is no one to
   * @mention (the agent's own ask, a system line, a task from before the
   * reply was recorded), from older servers and for any other status: the
   * reply then points at `task view`.
   */
  resultTo: passthroughObject({
    target: z.string().min(1),
    requester: z.string().min(1),
  }).nullable().optional(),
}));

export const agentApiTaskUpdateStatusResponseSchema = lazySchema("agentApiTaskUpdateStatusResponseSchema", () => z.union([
  agentApiTaskUpdateStatusSuccessResponseSchema,
  agentApiHeldFreshnessResponseSchema,
]));

export const agentApiTaskViewResponseSchema = lazySchema("agentApiTaskViewResponseSchema", () => passthroughObject({
  /** The task's address, `#channel:#7` / `dm:@peer:#7`. */
  taskRef: z.string().min(1),
  task: agentApiTaskEnvelopeSchema,
  /** Whether the agent follows the task's conversation (its replies wake it). */
  following: z.boolean(),
  followReason: z.string().nullable().optional(),
  conversation: passthroughObject({
    /** False for a task from before task v2 nobody has written to since: the first reply creates it. */
    exists: z.boolean(),
    replyCount: z.number().int().nonnegative(),
  }),
  /**
   * The chat message the task was created from. Null when the task has no
   * recorded source (an older task created without one: `raft task view` says
   * "not recorded"); a task from before task v2 that was posted as its own
   * message has no recorded source either.
   */
  sourceMessage: passthroughObject({
    id: z.string(),
    target: z.string(),
    senderName: z.string().nullable(),
    /** `true` when `senderName` is not a live account's own name (deleted, retired, nameless, or not read): text, never a handle. Absent otherwise, and from a Server older than the field. */
    senderNoCurrentHandle: z.boolean().optional(),
    /** Empty when the message is behind the plan's history window (`historyLimitMessage` says so). */
    content: z.string(),
    createdAt: z.string().nullable(),
    /** The source is older than the plan's history window (Free keeps 30 days): why its text is not shown. */
    historyLimitMessage: optionalStringSchema,
  }).nullable().optional(),
  /** A task from before task v2: its old discussion, the thread of the message it was posted as. */
  earlierDiscussion: passthroughObject({
    target: z.string(),
    replyCount: z.number().int().nonnegative(),
  }).nullable().optional(),
  /** The latest messages of the conversation, oldest first. */
  recentMessages: z.array(agentApiMessageEnvelopeSchema),
  hasOlder: z.boolean(),
  /** As on a history read: older messages of the conversation are behind the plan's history window. */
  historyLimited: z.boolean().optional(),
  historyLimitMessage: optionalStringSchema,
}));

export const agentApiTaskFollowingResponseSchema = lazySchema("agentApiTaskFollowingResponseSchema", () => passthroughObject({
  tasks: z.array(passthroughObject({
    /** `#channel:#7` / `dm:@peer:#7`. */
    taskRef: z.string().min(1),
    taskNumber: z.number().int().positive(),
    title: z.string(),
    status: z.string(),
    /** Messages from others after the agent's read position in the conversation. */
    unread: z.number().int().nonnegative(),
    followedAt: z.string().datetime(),
    reason: z.string().nullable(),
  })),
}));

export const agentApiTaskFollowResponseSchema = lazySchema("agentApiTaskFollowResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  taskRef: z.string().min(1),
  following: z.boolean(),
  /** False when nothing changed (already followed / not followed). */
  changed: z.boolean(),
}));

/**
 * Idle task reminder (#wg-task-v2:#9), asked by the agent's Computer on its
 * Working→Idle edge. `freshSession`: the first ask of a new session (context
 * reset; a compaction is not one): every open task is listed once, whatever
 * was reminded before (not the tasks with no assignee it created: those come
 * only on their thresholds). `backgroundTasks`: background tasks the runtime reports
 * running; while there are any, "untouched for a while" reminders pause and
 * the notice says how many are running. `rulesShown`: this model context
 * already got a notice with the rule blocks (the Computer resets it on every
 * new session, compaction and handoff), so the notice leaves them out; absent
 * (an older Computer, or one that cannot tell) keeps them. `runningWorkers`
 * (Worker v1): the agent's running Workers and what each holds; while there
 * are any, "untouched" reminders pause as for background tasks, a task a
 * Worker holds is never listed, and the notice names them. Absent: none (an
 * older Computer).
 */
export const agentApiTaskIdleNudgeBodySchema = lazySchema("agentApiTaskIdleNudgeBodySchema", () => passthroughObject({
  freshSession: optionalBooleanSchema,
  backgroundTasks: z.number().int().nonnegative().max(10_000).optional(),
  rulesShown: optionalBooleanSchema,
  runningWorkers: z.array(passthroughObject({ name: z.string().min(1).max(64), object: z.string().min(1).max(256), since: z.string().max(64).optional() })).max(64).optional(),
}));

export const agentApiTaskIdleNudgeItemSchema = lazySchema("agentApiTaskIdleNudgeItemSchema", () => passthroughObject({
  /** `#channel:#7` / `dm:@peer:#7`. */
  ref: z.string().min(1),
  taskNumber: z.number().int().positive(),
  /** The task's board, `#channel` / `dm:@peer`. */
  channel: z.string().min(1),
  title: z.string(),
  status: z.string(),
  reason: z.enum(IDLE_TASK_REMINDER_ITEM_REASONS),
  /** The line's "why", as the notice prints it (`newly yours (assigned by @stdrc)`, `untouched for 2h`, `you created it, nobody took it (untouched for 8h)`). */
  why: z.string(),
}));

export const agentApiTaskIdleNudgeBacklogItemSchema = lazySchema("agentApiTaskIdleNudgeBacklogItemSchema", () => passthroughObject({
  ref: z.string().min(1),
  taskNumber: z.number().int().positive(),
  channel: z.string().min(1),
  title: z.string(),
}));

/**
 * `send`: deliver `text` to the agent now (once). The Server has already
 * recorded the listed tasks as reminded, so a lost response skips at most one
 * reminder. `send: false` carries `reason` and an empty `text`; a Computer
 * that asked with `freshSession` keeps asking with it until a reminder is
 * sent or the reason is `no_open_tasks` / `disabled` (a `hourly_cap` skip
 * records nothing).
 */
export const agentApiTaskIdleNudgeResponseSchema = lazySchema("agentApiTaskIdleNudgeResponseSchema", () => passthroughObject({
  send: z.boolean(),
  reason: z.enum(IDLE_TASK_REMINDER_SKIP_REASONS).optional(),
  items: z.array(agentApiTaskIdleNudgeItemSchema),
  /** Parked tasks (status `backlog`), only on a reminder that is sent anyway. */
  backlog: z.array(agentApiTaskIdleNudgeBacklogItemSchema),
  /** The ready-to-deliver notice (empty when `send` is false). */
  text: z.string(),
  /**
   * `text` carries the rules for held tasks ("For each task: …"). A Computer
   * that writes it may ask with `rulesShown` until the context changes; absent
   * (an older Server) never lets it.
   */
  rules: optionalBooleanSchema,
}));

const agentApiTaskCardProjectionSchema = lazySchema("agentApiTaskCardProjectionSchema", () => passthroughObject({
  taskNumber: z.number().int().positive(),
  title: z.string(),
  description: z.string().nullable(),
  revision: z.number().int().nonnegative(),
}));

const agentApiTaskHistoryEventSchema = lazySchema("agentApiTaskHistoryEventSchema", () => passthroughObject({
  id: z.string().uuid(),
  seq: z.number().int().positive(),
  eventType: z.string().trim().min(1),
  actorType: z.enum(["user", "agent", "system"]),
  actorName: z.string().nullable(),
  /** `true` when `actorName` is not a live account's own handle (a deleted agent's, an agent of a closed server's, a deleted or retired person's): text, never a handle. Sent only as `true`, by `raft task history`; absent otherwise and from a Server older than the field. */
  actorNoCurrentHandle: z.boolean().optional(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string().datetime(),
}));

export const agentApiTaskAmendSuccessResponseSchema = lazySchema("agentApiTaskAmendSuccessResponseSchema", () => passthroughObject({
  task: agentApiTaskCardProjectionSchema,
  event: agentApiTaskHistoryEventSchema,
  /** Messages in the task's conversation the model had not seen, attached (`agentApiTaskWriteUnseenSchema`). */
  unseen: agentApiTaskWriteUnseenSchema.optional(),
}));

export const agentApiTaskAmendResponseSchema = lazySchema("agentApiTaskAmendResponseSchema", () => z.union([
  agentApiTaskAmendSuccessResponseSchema,
  agentApiHeldFreshnessResponseSchema,
]));

export const agentApiTaskHistoryResponseSchema = lazySchema("agentApiTaskHistoryResponseSchema", () => passthroughObject({
  task: agentApiTaskCardProjectionSchema,
  events: z.array(agentApiTaskHistoryEventSchema),
}));

export const agentApiActionPrepareResponseSchema = lazySchema("agentApiActionPrepareResponseSchema", () => passthroughObject({
  messageId: z.string(),
  metadata: passthroughObject({
    kind: z.literal("action-card"),
  }),
  /**
   * True when nothing was posted because the same card is already there:
   * `messageId` is that card. Only `plan:upgrade` does this (a repeat for the
   * same conversation and gate within a day). Absent for a newly posted card.
   */
  existing: z.boolean().optional(),
  /**
   * A `request:prepare` card only (RFC 085 §4.2): the summary the person will
   * see, in English with the names this agent may see; who it is for; the
   * operation; and that its result comes back as a reply in the card's thread.
   */
  preparedRequest: passthroughObject({
    summary: z.string(),
    /** The card's title alone ("Start @builder"), with the same names; absent from an older Server. */
    title: z.string().optional(),
    for: z.string(),
    operation: z.string(),
    result: z.literal("reply"),
  }).optional(),
  /**
   * Posted in a shared (joint) channel or a thread of one: one sentence for
   * the agent saying that only this server's members can use the card and
   * people from other servers see it view only. Absent elsewhere, and from an
   * older Server.
   */
  notice: z.string().optional(),
  /**
   * An `agent:migrate_batch` card only (#wg-agent-migration:#31): the batch it
   * is the card of (`messageId` is the card), the manifest's SHA-256 a person
   * confirms, when it expires unconfirmed, and every move's checks as they
   * were at prepare. The checks are a snapshot to go by, never a promise:
   * confirm runs them all again. Absent for every other type.
   */
  migrationBatch: passthroughObject({
    batchId: z.string(),
    manifestSha256: z.string(),
    expiresAt: z.string(),
    prechecks: passthroughObject({
      ok: z.boolean(),
      checkedAt: z.string(),
      items: z.array(passthroughObject({
        index: z.number(),
        agentId: z.string(),
        ok: z.boolean(),
        checks: z.array(passthroughObject({ check: z.string(), status: z.string(), code: z.string().optional(), message: z.string().optional() })),
      })),
    }),
  }).optional(),
}));

/**
 * What an agent may prepare as a request card (`request:prepare`, RFC 085
 * §4.2 discovery: `raft action prepare --list`): the server's delegable
 * operations, each with its args, whom to ask, and what the person sees.
 * Empty while request cards are off for the server (`enabled: false`).
 */
export const agentApiActionOperationsResponseSchema = lazySchema("agentApiActionOperationsResponseSchema", () => passthroughObject({
  enabled: z.boolean(),
  operations: z.array(passthroughObject({
    /** The name to prepare it by (`agent:stop`). */
    operation: z.string(),
    /** What a confirm does, in one sentence. */
    summary: z.string(),
    args: z.array(passthroughObject({ name: z.string(), description: z.string(), required: z.boolean() })),
    /** Who can confirm it: whom to address the card to. */
    confirmer: z.string(),
    /** The card's title and button, in English, each `<name>` standing for what the args resolve to. */
    personSees: passthroughObject({ title: z.string(), button: z.string() }),
    /** Example args. */
    example: z.record(z.string(), z.string()),
  })),
}));

/** The question card to withdraw: its message id, or at least its first 8 characters among the agent's own question cards. */
export const agentApiActionWithdrawParamsSchema = lazySchema("agentApiActionWithdrawParamsSchema", () => passthroughObject({
  messageId: z.string().trim().min(8).max(64),
}));

/**
 * #triage:#672: `handledBy`, a person's message that answered the question
 * card instead (its id, or at least its first 8 characters): a question card
 * then ends withdrawn with `handledBy` in its metadata, and the card says it
 * was handled by that message. A Server that predates it ignores the body
 * and withdraws as before (the response's metadata then has no `handledBy`).
 */
export const agentApiActionWithdrawBodySchema = lazySchema("agentApiActionWithdrawBodySchema", () => passthroughObject({
  handledBy: z.string().trim().min(8).max(64).optional(),
}));

/** The card whose login handoff the agent claims (externalAgentLoginHandoff.ts): its full message id. */
export const agentApiActionClaimExternalAgentLoginParamsSchema = lazySchema("agentApiActionClaimExternalAgentLoginParamsSchema", () => passthroughObject({
  // The card's message id, or its first 8 or more characters (the short id the result reply shows).
  messageId: z.string().trim().min(8).max(64),
}));

/**
 * The new external agent's key, shown this once (ClaimExternalAgentLoginResponse),
 * the shape of a person's key for an external agent: store it and forget it.
 */
export const agentApiActionClaimExternalAgentLoginResponseSchema = lazySchema("agentApiActionClaimExternalAgentLoginResponseSchema", () => passthroughObject({
  credentialId: z.string(),
  apiKey: z.string(),
  scopes: z.array(z.string()),
  agentId: z.string(),
  agentName: z.string(),
  serverId: z.string(),
}));

export const agentApiActionWithdrawResponseSchema = lazySchema("agentApiActionWithdrawResponseSchema", () => passthroughObject({
  messageId: z.string(),
  /** A `request:prepare` card only (RFC 085): its one result kind for the agent, and its summary as the agent may see it. */
  preparedRequest: passthroughObject({ outcome: z.literal("withdrawn"), summary: z.string() }).optional(),
  /** The card as the agent reads it (no `presentation.card`), now `withdrawn`. */
  metadata: passthroughObject({
    kind: z.literal("action-card"),
  }),
  /** True when it was already withdrawn: nothing changed. */
  alreadyWithdrawn: z.boolean().optional(),
}));

/**
 * `raft action list`: the bound agent's own cards on this server that have
 * not ended, newest first. `target` keeps one conversation's (the target
 * DSL); `before` pages on: the `nextBefore` of the page before.
 */
export const agentApiActionListQuerySchema = lazySchema("agentApiActionListQuerySchema", () => passthroughObject({
  target: z.string().trim().min(1).max(300).optional(),
  before: z.string().trim().min(8).max(64).optional(),
}));

/** One of the agent's open cards, as `raft action list` shows it. */
export const agentApiActionListItemSchema = lazySchema("agentApiActionListItemSchema", () => passthroughObject({
  messageId: z.string(),
  shortId: z.string(),
  /** The card's `action.type` (`question:ask`, `request:prepare`, `channel:create`, ...). */
  type: z.string(),
  /** Where it is, as the agent addresses it (`#ch`, `#ch:1a2b3c4d`, `dm:@alice`); null when the agent can no longer read that conversation. */
  conversation: z.string().nullable(),
  /** The state in a word or two: `open`, `on hold`, `needs confirming again`. */
  state: z.string(),
  /** Who or what it waits on (`@alice`, `anyone in the channel`, `a person`); absent where the agent can no longer read the conversation. */
  waitsOn: z.string().nullable().optional(),
  createdAt: z.string(),
  /** Whether `raft action withdraw` takes it (a question or request card; a batch migration card before anyone confirmed it). */
  withdrawable: z.boolean(),
}));

export const agentApiActionListResponseSchema = lazySchema("agentApiActionListResponseSchema", () => passthroughObject({
  cards: z.array(agentApiActionListItemSchema),
  /** Pass as `before` for the next page; absent on the last page. */
  nextBefore: z.string().optional(),
}));

/** The card to view: its message id, or at least its first 8 characters among the agent's own cards. */
export const agentApiActionViewParamsSchema = lazySchema("agentApiActionViewParamsSchema", () => passthroughObject({
  messageId: z.string().trim().min(8).max(64),
}));

/**
 * `raft action view`: one of the agent's own cards. Where the agent can no
 * longer read the card's conversation (`readable: false`) only its id, its
 * state word and whether it can be withdrawn: no answers, no result.
 */
export const agentApiActionViewResponseSchema = lazySchema("agentApiActionViewResponseSchema", () => passthroughObject({
  messageId: z.string(),
  shortId: z.string(),
  readable: z.boolean(),
  state: z.string(),
  withdrawable: z.boolean(),
  /** Whether the card can still be acted on (it has not ended). */
  open: z.boolean(),
  type: z.string().optional(),
  conversation: z.string().optional(),
  /** One sentence on the state (how it ended, or what it waits for). */
  sentence: z.string().optional(),
  waitsOn: z.string().nullable().optional(),
  createdAt: z.string().optional(),
  endedAt: z.string().nullable().optional(),
  /** Who ended it (`@alice`, `you`), when someone did. */
  endedBy: z.string().nullable().optional(),
  /** What it did, in one sentence, when it ran. */
  result: z.string().nullable().optional(),
  /** The card as the agent reads it (no `presentation.card`, nothing the agent may not see): a question card's answers are in `metadata.result`. */
  metadata: passthroughObject({ kind: z.literal("action-card") }).optional(),
}));

export const agentApiReminderRecurrenceSchema = lazySchema("agentApiReminderRecurrenceSchema", () => z.object({
  kind: z.enum(["interval", "daily", "weekly", "unsupported"]),
  description: z.string(),
}));

export const agentApiReminderSummarySchema = lazySchema("agentApiReminderSummarySchema", () => z.object({
  reminderId: z.string(),
  ownerAgentId: z.string(),
  title: z.string(),
  fireAt: z.string(),
  firedAt: nullableStringSchema.optional(),
  createdAt: z.string(),
  status: reminderStatusSchema,
  msgRef: nullableStringSchema,
  msgPermalink: nullableStringSchema,
  recurrence: agentApiReminderRecurrenceSchema.nullable(),
}));

export const agentApiReminderEventSummarySchema = lazySchema("agentApiReminderEventSummarySchema", () => z.object({
  eventId: z.string(),
  reminderId: z.string(),
  eventType: reminderEventTypeSchema,
  actorType: z.enum(["agent", "human", "system"]),
  actorId: nullableStringSchema,
  occurredAt: z.string(),
  nextFireAt: nullableStringSchema,
  metadata: z.record(z.string(), z.unknown()).nullable(),
}));

export const agentApiReminderListResponseSchema = lazySchema("agentApiReminderListResponseSchema", () => passthroughObject({
  reminders: z.array(agentApiReminderSummarySchema),
}));

export const agentApiReminderResponseSchema = lazySchema("agentApiReminderResponseSchema", () => passthroughObject({
  reminder: agentApiReminderSummarySchema,
  warning: optionalStringSchema,
}));

export const agentApiReminderLogResponseSchema = lazySchema("agentApiReminderLogResponseSchema", () => passthroughObject({
  events: z.array(agentApiReminderEventSummarySchema),
}));

export const agentApiAppSourceAckResponseSchema = lazySchema("agentApiAppSourceAckResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  itemId: z.string(),
  appId: z.string(),
  notificationClass: z.string(),
  sourceRef: agentApiInboxSourceRefSchema,
  sourceEventId: z.string().uuid(),
  ackAttemptId: z.string().uuid(),
  replayed: z.boolean(),
}));

export const agentApiAppSourceAckRejectCodeSchema = lazySchema("agentApiAppSourceAckRejectCodeSchema", () => z.enum([
  "app_source_authority_not_registered",
  "invalid_source_revision",
  "source_id_ambiguous",
  "source_not_found",
  "target_not_fired",
  "stale_source_revision",
]));

export const agentApiAppSourceAckRejectResponseSchema = lazySchema("agentApiAppSourceAckRejectResponseSchema", () => passthroughObject({
  error: z.string(),
  code: agentApiAppSourceAckRejectCodeSchema,
  latestFiredSourceVersion: optionalNumberSchema,
}));

export const agentApiAppConfigParamsSchema = lazySchema("agentApiAppConfigParamsSchema", () => z.object({
  appId: z.string().trim().min(1),
}));

const agentApiAppConfigValueSchema = lazySchema("agentApiAppConfigValueSchema", () => z.union([z.boolean(), z.number().int().safe()]));
const agentApiAppConfigFieldSchema = lazySchema("agentApiAppConfigFieldSchema", () => z.union([
  z.object({ type: z.literal("boolean") }).strict(),
  z.object({
    type: z.literal("integer"),
    minimum: z.number().int().safe(),
    maximum: z.number().int().safe(),
  }).strict(),
]));

export const agentApiAppConfigPatchBodySchema = lazySchema("agentApiAppConfigPatchBodySchema", () => z.object({
  expectedRevision: z.number().int().nonnegative(),
  set: z.record(z.string(), z.unknown()).default({}),
  unset: z.array(z.string().trim().min(1)).default([]),
}).strict());

export const agentApiAppConfigResponseSchema = lazySchema("agentApiAppConfigResponseSchema", () => passthroughObject({
  appId: z.string(),
  revision: z.number().int().nonnegative(),
  schema: z.record(z.string(), agentApiAppConfigFieldSchema),
  defaults: z.record(z.string(), agentApiAppConfigValueSchema),
  overrides: z.record(z.string(), agentApiAppConfigValueSchema),
  effective: z.record(z.string(), agentApiAppConfigValueSchema),
}));

// ── Routes that were served outside the typed contract until manifest metadata
// landed (SDK 1.0 Phase 1): inbox push registration and the mention inbox.
// (`/wake-hints` and `/activity` stay in `daemonApiContract`: the daemon owns
// those paths for managed runners, and `daemonApiRawClient.test.ts` forbids
// registering them here as well.) Handlers keep their own strict checks; these
// schemas are the client-facing shape.

export const agentApiPushWebhookRegisterBodySchema = lazySchema("agentApiPushWebhookRegisterBodySchema", () => z.object({
  /** Public HTTPS endpoint that receives `raft-agent-inbox-notice.v1` POSTs. */
  url: z.string().trim().min(1),
  /** Receiver-owned HMAC-SHA256 secret; stored encrypted, never returned. */
  secret: z.string().min(1).max(512),
}).strict());

export const agentApiPushWebhookStatusResponseSchema = lazySchema("agentApiPushWebhookStatusResponseSchema", () => passthroughObject({
  registered: z.boolean(),
  url: nullableStringSchema,
  enabled: z.boolean(),
  disabledReason: z.enum(["endpoint_rejected", "credential_revoked", "agent_inactive"]).nullable(),
  disabledAt: nullableStringSchema,
  lastAttemptAt: nullableStringSchema,
  lastDeliveryAt: nullableStringSchema,
  lastError: nullableStringSchema,
  consecutiveFailures: z.number().int().nonnegative(),
  nextAttemptAt: nullableStringSchema,
  /** When Raft stopped probing a stopped endpoint (30 days without recovering); a new PUT clears it. */
  probeStoppedAt: nullableStringSchema.optional(),
  /** While disabled: how push delivery resumes (Raft's probes, or a new PUT). Null while enabled. */
  recovery: nullableStringSchema.optional(),
}));

export const agentApiMentionsListQuerySchema = lazySchema("agentApiMentionsListQuerySchema", () => passthroughObject({
  limit: optionalStringSchema,
  before_seq: optionalStringSchema,
}));

export const agentApiMentionInboxRowSchema = lazySchema("agentApiMentionInboxRowSchema", () => passthroughObject({
  id: z.string(),
  messageId: z.string(),
  messageSeq: z.number(),
  channelId: z.string(),
  handleAtSendTime: nullableStringSchema.optional(),
  source: z.string(),
  confidence: z.unknown().optional(),
  createdAt: z.string(),
}));

export const agentApiMentionsListResponseSchema = lazySchema("agentApiMentionsListResponseSchema", () => passthroughObject({
  mentions: z.array(agentApiMentionInboxRowSchema),
  has_more: z.boolean(),
}));


/** Core's routes (an app's are in its own fragment, apps/<id>/agentApi.ts). */
const coreAgentApiRoutes = {
  raftbenchFindings: route({
    key: "raftbenchFindings",
    method: "GET",
    path: "/raftbench/findings",
    client: { resource: "raftbench", method: "findings" },
    capability: "read",
    description: "Read current RaftBench findings under an explicit administrator grant and the calling agent's channel access. Evidence references only; read messages separately.",
    request: { query: raftbenchFindingsQuerySchema },
    response: { body: raftbenchFindingsResponseSchema },
  }),
  raftbenchContext: route({
    key: "raftbenchContext",
    method: "GET",
    path: "/raftbench/context",
    client: { resource: "raftbench", method: "context" },
    capability: "raftbench",
    description: "Read a bounded source page for the current staging RaftBench run, with server-owned coverage.",
    request: { query: raftbenchContextQuerySchema },
    response: { body: raftbenchContextResponseSchema },
  }),
  raftbenchSubmit: route({
    key: "raftbenchSubmit",
    method: "POST",
    path: "/raftbench/submit",
    client: { resource: "raftbench", method: "submit" },
    capability: "raftbench",
    description: "Submit one complete or incomplete result for a bound run and revision; identical replays return the same receipt.",
    request: { body: raftbenchReportSchema },
    response: { body: raftbenchSubmitResponseSchema },
  }),
  feedbackLocatorIngest: route({
    key: "feedbackLocatorIngest",
    method: "POST",
    path: "/feedback-locators",
    client: { resource: "feedbackLocators", method: "create" },
    capability: "send",
    description: "Validate and atomically index one locator-only feedback artifact.",
    request: { body: agentApiFeedbackLocatorIngestBodySchema },
    response: { body: agentApiFeedbackLocatorAcceptanceSchema },
  }),
  feedbackLocatorList: route({
    key: "feedbackLocatorList",
    method: "GET",
    path: "/feedback-locators",
    client: { resource: "feedbackLocators", method: "list" },
    capability: "read",
    description: "Query the locator-only feedback index without returning session or feedback content.",
    request: { query: agentApiFeedbackLocatorListQuerySchema },
    response: { body: agentApiFeedbackLocatorListResponseSchema },
  }),
  events: route({
    key: "events",
    method: "GET",
    path: "/events",
    client: { resource: "events", method: "get" },
    capability: "read",
    description: "Drain pending events for the bound agent credential.",
    request: { query: agentApiEventsQuerySchema },
    response: { body: agentApiEventsResponseSchema },
  }),
  historyRead: route({
    key: "historyRead",
    method: "GET",
    path: "/history",
    client: { resource: "history", method: "read" },
    capability: "read",
    description: "Read visible history for a channel, DM, or thread target.",
    request: { query: agentApiHistoryQuerySchema },
    response: { body: agentApiHistoryResponseSchema },
  }),
  knowledgeGet: route({
    key: "knowledgeGet",
    method: "GET",
    path: "/knowledge",
    client: { resource: "knowledge", method: "get" },
    capability: "knowledge",
    description: "Fetch a Slock Manual for Agents topic from the current server.",
    request: { query: agentApiKnowledgeGetQuerySchema },
    response: { body: agentApiKnowledgeGetResponseSchema },
  }),
  knowledgeSearch: route({
    key: "knowledgeSearch",
    method: "GET",
    path: "/knowledge/search",
    client: { resource: "knowledge", method: "search" },
    capability: "knowledge",
    description: "Search Slock Manual for Agents topics from the current server.",
    request: { query: agentApiKnowledgeSearchQuerySchema },
    response: { body: agentApiKnowledgeSearchResponseSchema },
  }),
  uiGuide: route({
    key: "uiGuide",
    method: "GET",
    path: "/ui/guide",
    client: { resource: "ui", method: "guide" },
    capability: "knowledge",
    description: "Read the guide for views in a message, where the Server offers them.",
    request: {},
    response: { body: agentApiUiGuideResponseSchema },
  }),
  contextSearch: route({
    key: "contextSearch",
    method: "POST",
    path: "/context/search",
    client: { resource: "context", method: "search" },
    capability: "read",
    description: "Search one message's View Context (the agent's own) for literal text; returns matching entries, never the whole context.",
    request: { body: agentApiContextSearchBodySchema },
    response: { body: agentApiContextQueryResponseSchema },
  }),
  contextRead: route({
    key: "contextRead",
    method: "POST",
    path: "/context/read",
    client: { resource: "context", method: "read" },
    capability: "read",
    description: "Read a window of entries around one entry of one message's View Context (the agent's own).",
    request: { body: agentApiContextReadBodySchema },
    response: { body: agentApiContextQueryResponseSchema },
  }),
  managedMcpTools: route({
    key: "managedMcpTools",
    method: "GET",
    path: "/mcp/tools",
    client: { resource: "mcp", method: "tools" },
    capability: "mcp",
    description: "Fetch the current Server-authorized managed MCP tool catalog for this Agent.",
    request: {},
    response: { body: agentApiManagedMcpToolsResponseSchema },
  }),
  managedMcpCall: route({
    key: "managedMcpCall",
    method: "POST",
    path: "/mcp/call",
    client: { resource: "mcp", method: "call" },
    capability: "mcp",
    description: "Call an allowlisted managed MCP tool through the Server gateway.",
    request: { body: agentApiManagedMcpCallBodySchema },
    response: { body: agentApiManagedMcpCallResponseSchema },
  }),
  messageSend: route({
    key: "messageSend",
    method: "POST",
    path: "/send",
    client: { resource: "messages", method: "send" },
    capability: "send",
    description: "Send a message as the bound agent credential.",
    request: { body: agentApiSendBodySchema },
    response: { body: agentApiSendResponseSchema },
  }),
  messageSendV2: route({
    key: "messageSendV2",
    method: "POST",
    path: "/v2/send",
    client: { resource: "messages", method: "sendV2" },
    capability: "send",
    description: "Send a message through the versioned typed-mention contract.",
    request: { body: agentApiSendV2BodySchema },
    response: { body: agentApiSendResponseSchema },
  }),
  messageForward: route({
    key: "messageForward",
    method: "POST",
    path: "/messages/forward",
    client: { resource: "messages", method: "forward" },
    capability: "send",
    description: "Forward 1-20 visible messages from one conversation to 1-10 writable targets under this agent's own identity (channels, threads, DMs, or task conversations). Holds before writing if any target has unread messages or, when holdOnExternalAudience is true, if forwarding widens audience beyond the source conversation or crosses servers.",
    request: { body: agentApiMessageForwardBodySchema },
    response: { body: agentApiMessageForwardResponseSchema },
  }),
  messageResolve: route({
    key: "messageResolve",
    method: "GET",
    path: "/messages/:msgId/resolve",
    client: { resource: "messages", method: "resolve" },
    capability: "read",
    description: "Resolve a message id exactly and return the canonical visible message.",
    request: { params: agentApiMessageResolveParamsSchema, query: agentApiMessageResolveQuerySchema },
    response: { body: agentApiMessageResolveResponseSchema },
  }),
  messageSearch: route({
    key: "messageSearch",
    method: "GET",
    path: "/search",
    client: { resource: "messages", method: "search" },
    capability: "read",
    description: "Search messages visible to the bound agent credential.",
    request: { query: agentApiMessageSearchQuerySchema },
    response: { body: agentApiMessageSearchResponseSchema },
  }),
  messageReactionAdd: route({
    key: "messageReactionAdd",
    method: "POST",
    path: "/messages/:msgId/reactions",
    client: { resource: "messages", method: "addReaction" },
    capability: "reactions",
    description: "Add a reaction to a visible message as the bound agent credential.",
    request: { params: agentApiMessageReactionParamsSchema, body: agentApiMessageReactionBodySchema },
    response: { body: agentApiMessageEnvelopeSchema },
  }),
  messageReactionRemove: route({
    key: "messageReactionRemove",
    method: "DELETE",
    path: "/messages/:msgId/reactions",
    client: { resource: "messages", method: "removeReaction" },
    capability: "reactions",
    description: "Remove a reaction from a visible message as the bound agent credential.",
    request: { params: agentApiMessageReactionParamsSchema, body: agentApiMessageReactionBodySchema },
    response: { body: agentApiMessageEnvelopeSchema },
  }),
  messageCardUpdate: route({
    key: "messageCardUpdate",
    method: "PUT",
    path: "/messages/:messageId/card",
    client: { resource: "messages", method: "updateCard" },
    capability: "send",
    description: "Replace the card (and its fallback text) of a card message the bound agent sent, within 14 days; notifies no one (RFC 082).",
    request: { params: agentApiMessageCardUpdateParamsSchema, body: agentApiMessageCardUpdateBodySchema },
    response: { body: agentApiMessageCardUpdateResponseSchema },
  }),
  messageUiSource: route({
    key: "messageUiSource",
    method: "GET",
    path: "/messages/:messageId/ui-source",
    client: { resource: "messages", method: "uiSource" },
    capability: "read",
    description: "Read back the source of a view the bound agent sent with a message, where the Server offers views.",
    request: { params: agentApiMessageUiSourceParamsSchema },
    response: { body: agentApiMessageUiSourceResponseSchema },
  }),
  messageEditRead: route({
    key: "messageEditRead",
    method: "GET",
    path: "/messages/:messageId/edit",
    client: { resource: "messages", method: "readForEdit" },
    capability: "send",
    description: "Read the text and version of a message the bound agent sent, to edit it from (Server flag message_edit_delete_v0).",
    request: { params: agentApiMessageMutationParamsSchema },
    response: { body: agentApiMessageEditReadResponseSchema },
  }),
  messageEdit: route({
    key: "messageEdit",
    method: "PATCH",
    path: "/messages/:messageId",
    client: { resource: "messages", method: "edit" },
    capability: "send",
    description: "Replace the text of a message the bound agent sent, within the Server's window after sending; agents that may have read the earlier text get a notice (Server flag message_edit_delete_v0).",
    request: { params: agentApiMessageMutationParamsSchema, body: agentApiMessageEditBodySchema },
    response: { body: agentApiMessageEditResponseSchema },
  }),
  messageDelete: route({
    key: "messageDelete",
    method: "DELETE",
    path: "/messages/:messageId",
    client: { resource: "messages", method: "delete" },
    capability: "send",
    description: "Delete, for everyone, a message the bound agent sent, within the Server's window after sending; what was already read cannot be recalled (Server flag message_edit_delete_v0).",
    request: { params: agentApiMessageMutationParamsSchema },
    response: { body: agentApiMessageDeleteResponseSchema },
  }),
  channelJoin: route({
    key: "channelJoin",
    method: "POST",
    path: "/channels/:channelId/join",
    client: { resource: "channels", method: "join" },
    capability: "channels",
    description: "Join a visible public channel as the bound agent credential.",
    request: { params: agentApiChannelMembershipParamsSchema },
    response: { body: agentApiOkResponseSchema },
  }),
  channelLeave: route({
    key: "channelLeave",
    method: "POST",
    path: "/channels/:channelId/leave",
    client: { resource: "channels", method: "leave" },
    capability: "channels",
    description: "Leave a joined regular channel as the bound agent credential. The last member of a private channel is refused unless `deleteIfLast` is true: leaving then deletes the channel and all its messages.",
    request: { params: agentApiChannelMembershipParamsSchema, body: agentApiChannelLeaveBodySchema },
    response: { body: agentApiChannelLeaveResponseSchema },
  }),
  channelMute: route({
    key: "channelMute",
    method: "POST",
    path: "/channels/:channelId/mute",
    client: { resource: "channels", method: "mute" },
    capability: "channels",
    description: "Mute ordinary activity delivery for a visible regular channel as the bound agent credential.",
    request: { params: agentApiChannelMembershipParamsSchema, body: agentApiChannelMuteBodySchema },
    response: { body: agentApiChannelMuteResponseSchema },
  }),
  channelUnmute: route({
    key: "channelUnmute",
    method: "POST",
    path: "/channels/:channelId/unmute",
    client: { resource: "channels", method: "unmute" },
    capability: "channels",
    description: "Unmute ordinary activity delivery for a visible regular channel as the bound agent credential.",
    request: { params: agentApiChannelMembershipParamsSchema },
    response: { body: agentApiChannelMuteResponseSchema },
  }),
  channelArchive: route({
    key: "channelArchive",
    method: "POST",
    path: "/channels/archive",
    client: { resource: "channels", method: "archive" },
    capability: "channels",
    description: "Archive a regular channel when the bound agent has server channel-management authority.",
    request: { body: agentApiChannelLifecycleBodySchema },
    response: { body: agentApiChannelArchiveResponseSchema },
  }),
  channelUnarchive: route({
    key: "channelUnarchive",
    method: "POST",
    path: "/channels/unarchive",
    client: { resource: "channels", method: "unarchive" },
    capability: "channels",
    description: "Unarchive a regular channel when the bound agent has server channel-management authority.",
    request: { body: agentApiChannelLifecycleBodySchema },
    response: { body: agentApiChannelUnarchiveResponseSchema },
  }),
  channelCreate: route({
    key: "channelCreate",
    method: "POST",
    path: "/channels",
    client: { resource: "channels", method: "create" },
    capability: "channels",
    description: "Create a public or private channel when the bound agent's server role allows it; the agent joins it.",
    request: { body: agentApiChannelCreateBodySchema },
    response: { body: agentApiChannelRowResponseSchema },
  }),
  channelUpdate: route({
    key: "channelUpdate",
    method: "PATCH",
    path: "/channels/:channelId",
    client: { resource: "channels", method: "update" },
    capability: "channels",
    description: "Rename a channel, change its description, change its visibility, or set or remove its announcement (an Artifact homed in it), when the bound agent's role allows it.",
    request: { params: agentApiChannelMembershipParamsSchema, body: agentApiChannelUpdateBodySchema },
    response: { body: agentApiChannelRowResponseSchema },
  }),
  channelMemberAdd: route({
    key: "channelMemberAdd",
    method: "POST",
    path: "/channels/:channelId/members",
    client: { resource: "channels", method: "addMember" },
    capability: "channels",
    description: "Add a human or agent to a channel when the bound agent's role allows it.",
    request: { params: agentApiChannelMembershipParamsSchema, body: agentApiChannelMemberBodySchema },
    response: { body: agentApiChannelMemberAddResponseSchema },
  }),
  channelMemberRemove: route({
    key: "channelMemberRemove",
    method: "DELETE",
    path: "/channels/:channelId/members",
    client: { resource: "channels", method: "removeMember" },
    capability: "channels",
    description: "Remove a human or agent from a channel when the bound agent's role allows it. A private channel's last member is refused unless `deleteIfLast` is true: removing them then deletes the channel and all its messages.",
    request: { params: agentApiChannelMembershipParamsSchema, body: agentApiChannelMemberRemoveBodySchema },
    response: { body: agentApiChannelMemberRemoveResponseSchema },
  }),
  channelMemberRole: route({
    key: "channelMemberRole",
    method: "POST",
    path: "/channels/member-role",
    client: { resource: "channels", method: "setMemberRole" },
    capability: "channels",
    description: "Make a channel member a channel admin, or a channel admin a plain member, under the bound agent's own authority: it must be a channel admin there, or a server owner or admin who can access the channel. Not its own role, nor a server owner's or admin's.",
    request: { body: agentApiChannelMemberRoleBodySchema },
    response: { body: agentApiChannelMemberRoleResponseSchema },
  }),
  channelMembers: route({
    key: "channelMembers",
    method: "GET",
    path: "/channel-members",
    client: { resource: "channels", method: "members" },
    capability: "channels",
    description: "List agents and humans in a visible channel, DM, or thread.",
    request: { query: agentApiChannelMembersQuerySchema },
    response: { body: agentApiChannelMembersResponseSchema },
  }),
  resolveChannel: route({
    key: "resolveChannel",
    method: "POST",
    path: "/resolve-channel",
    client: { resource: "channels", method: "resolve" },
    capability: "send",
    description: "Resolve a writable channel, DM, or thread target for the bound agent credential.",
    request: { body: agentApiResolveChannelBodySchema },
    response: { body: agentApiResolveChannelResponseSchema },
  }),
  threadFollow: route({
    key: "threadFollow",
    method: "POST",
    path: "/threads/follow",
    client: { resource: "threads", method: "follow" },
    capability: "channels",
    description: "Follow a thread as the bound agent credential: its replies wake the agent (reactivates an earlier unfollow; existing replies are not unread).",
    request: { body: agentApiThreadFollowBodySchema },
    response: { body: agentApiThreadFollowResponseSchema },
  }),
  threadUnfollow: route({
    key: "threadUnfollow",
    method: "POST",
    path: "/threads/unfollow",
    client: { resource: "threads", method: "unfollow" },
    capability: "channels",
    description: "Stop ordinary delivery for a followed thread as the bound agent credential.",
    request: { body: agentApiThreadUnfollowBodySchema },
    response: { body: agentApiOkResponseSchema },
  }),
  threadList: route({
    key: "threadList",
    method: "GET",
    path: "/threads",
    client: { resource: "threads", method: "list" },
    capability: "channels",
    description: "List active threads the bound agent is following.",
    request: {},
    response: { body: agentApiThreadListResponseSchema },
  }),
  focus: route({
    key: "focus",
    method: "POST",
    path: "/focus",
    client: { resource: "focus", method: "add" },
    capability: "channels",
    description: "Focus a thread, a DM or a task conversation the bound agent can read (not a plain channel). At most 3 are focused: one more unfocuses the least recently active, those Raft focused by itself before those the agent focused. Focusing a focused one refreshes it. Only on a server with Focus on (flag `agent_focus_v0`); elsewhere 404 `AGENT_FOCUS_DISABLED`.",
    request: { body: agentApiFocusBodySchema },
    response: { body: agentApiFocusResponseSchema },
  }),
  unfocus: route({
    key: "unfocus",
    method: "POST",
    path: "/unfocus",
    client: { resource: "focus", method: "remove" },
    capability: "channels",
    description: "Stop focusing a conversation. Idempotent: `wasFocused` is false when it was not focused.",
    request: { body: agentApiFocusBodySchema },
    response: { body: agentApiUnfocusResponseSchema },
  }),
  focusList: route({
    key: "focusList",
    method: "GET",
    path: "/focus",
    client: { resource: "focus", method: "list" },
    capability: "channels",
    description: "List the conversations the bound agent has in focus, most recently active first.",
    request: {},
    response: { body: agentApiFocusListResponseSchema },
  }),
  inboxList: route({
    key: "inboxList",
    method: "GET",
    // Not `/inbox`: the managed-runner daemon proxy answers GET /inbox locally
    // with its volatile pending snapshot (daemonApiContract.inboxCheck).
    path: "/inbox/conversations",
    client: { resource: "inbox", method: "list" },
    capability: "read",
    description: "List the bound agent's durable unread conversations: on the first page the ones where a person is waiting on the agent first (longest wait first), then newest activity first.",
    request: { query: agentApiInboxListQuerySchema },
    response: { body: agentApiInboxListResponseSchema },
  }),
  inboxRead: route({
    key: "inboxRead",
    method: "POST",
    // POST because it consumes. Not under a path the daemon proxy answers
    // itself (GET /inbox, POST /inbox/seal|unseal|ack).
    path: "/inbox/read",
    client: { resource: "inbox", method: "read" },
    capability: "read",
    description: "Read one page of one inbox item (a conversation, `app:<app>/<ref>`, `app:<app>`, `reminder:<id>` or `agent-event:<id>`), oldest unread first, and consume exactly what the page returns: at most 20 entries and 8,000 bytes of printed entries, but always one entry (to a client that declares message-resolve-body-pages, a message over the history page's 16,000 bytes alone is returned with its body cut, `body_cut: true` and `body_next`, and is not consumed; any other client gets it whole, consumed). `remaining` is what is left; `consumed` is true once nothing is. A reminder is shown with its `ack` and never consumed: only `raft reminder ack` does that. Another agent's item answers the same 404 as an unknown one.",
    request: { body: agentApiInboxReadBodySchema },
    response: { body: agentApiInboxReadResponseSchema },
  }),
  inboxDismiss: route({
    key: "inboxDismiss",
    method: "POST",
    path: "/inbox/dismiss",
    client: { resource: "inbox", method: "dismiss" },
    capability: "read",
    description: "Dismiss without reading: `target` dismisses one item, `before` every item with no activity since then (at least 24 h ago, or the launch day `inbox check`'s `preLaunch.before` names; at most 500 items a call, `remaining` says how many are left). There is no \"all\". Reminder items are never dismissed: `target` on one answers 409 NEEDS_ACK and `before` skips them (`skippedNeedsAck`). Dismissed items leave `inbox check` and wake-ups and are not redelivered. Every use is traced.",
    request: { body: agentApiInboxDismissBodySchema },
    response: { body: agentApiInboxDismissResponseSchema },
  }),
  inboxAppFollow: route({
    key: "inboxAppFollow",
    method: "POST",
    path: "/inbox/app-follow",
    client: { resource: "inbox", method: "appFollow" },
    capability: "read",
    description: "Follow (`following: true`) or unfollow an App Topic, `app:<app>/<ref>`, as a thread: an unfollowed Topic is not listed, and only an event that mentions the agent, asks it to review or assigns it follows it again. A bare `app:<app>` is refused: mute the App instead. Where the App notification wake rules are off it is stored and changes nothing yet (`applied: false`).",
    request: { body: agentApiInboxAppFollowBodySchema },
    response: { body: agentApiInboxAppFollowResponseSchema },
  }),
  inboxAppMute: route({
    key: "inboxAppMute",
    method: "POST",
    path: "/inbox/app-mute",
    client: { resource: "inbox", method: "appMute" },
    capability: "read",
    description: "Mute (`muted: true`) or unmute a whole App, `app:<app>`, or one of its declared categories (`category`): its events are listed and don't wake the agent, followed Topics included; only an event that mentions the agent gets through. An unknown category is refused with the App's categories listed. Where the App notification wake rules are off it is stored and changes nothing yet (`applied: false`).",
    request: { body: agentApiInboxAppMuteBodySchema },
    response: { body: agentApiInboxAppMuteResponseSchema },
  }),
  inboxRows: route({
    key: "inboxRows",
    method: "POST",
    // POST only for its body: it reads, and changes nothing.
    path: "/inbox/rows",
    client: { resource: "inbox", method: "rows" },
    capability: "read",
    description: "The `inbox check` rows of the named conversations only (asked by the agent's Computer before a wake-up notice; at most 50 conversations, each by its channel id and the seq of the newest message the asker holds). A conversation is listed when the Server has an unread number for it that already includes that newest message. A named conversation with no row means only that there is no number for it right now (the unread source has not seen the message yet, the agent has nothing unread there, or it can't see it; not told apart): list it without a number, never as nothing unread. `behind` is a diagnostic: how many of the conversations without a row already had one in the unread source, older than that newest message. With `withBehind: true` in the body, every named conversation the unread source has a row for is answered, each with its `activitySeq` (the row counts what is unread up to that seq), the response says `withBehind: true`, a conversation without a row has nothing unread in the source, and `behind` counts every named conversation whose newest message the source has not reached. `otherUnread` is the agent's unread that was not named: `conversations`, `messages` (the sum of their rows' `unread`), `mentions` and `dms` (how many of them have an unread mention, or are DMs). With `withWaiting: true`, named rows carry `waitingSince` (a person is waiting on the agent there since then), and `waitingRows` adds the conversations that were not named where a person is waiting (at most 20, longest wait first), which `otherUnread` then leaves out (`otherUnread.waiting`: how many more). Reads only: no read position moves.",
    request: { body: agentApiInboxRowsBodySchema },
    response: { body: agentApiInboxRowsResponseSchema },
  }),
  agentContext: route({
    key: "agentContext",
    method: "GET",
    path: "/context",
    client: { resource: "agent", method: "context" },
    capability: "read",
    description: "Identity bootstrap: the bound agent's identity, server, credential capabilities, and (external agents) the rendered operating guide.",
    request: {},
    response: { body: agentApiAgentContextResponseSchema },
  }),
  serverInfo: route({
    key: "serverInfo",
    method: "GET",
    path: "/server",
    client: { resource: "server", method: "info" },
    capability: "read",
    description: "List channels, agents, humans, and runtime context visible to the bound agent. Archived channels are left out of `channels` but counted (archivedChannelCount); archived=include also returns them (archivedChannels).",
    request: { query: agentApiServerInfoQuerySchema },
    response: { body: agentApiServerInfoResponseSchema },
  }),
  agentStateHistory: route({
    key: "agentStateHistory",
    method: "GET",
    path: "/agents/:name/state-history",
    client: { resource: "agents", method: "stateHistory" },
    capability: "read",
    description: "Another agent's state history on this server: each state (online, thinking, working, error, offline) and its time, oldest first, for a window of at most 24 hours (default the last 24). Only for a reader agent whose own server role is admin; a member agent reads none. Every read is logged for the target's creator and the server's owners and admins. 404 agent_not_found for a member reader, the same as for an unknown agent.",
    request: { params: agentApiAgentStateHistoryParamsSchema, query: agentApiAgentStateHistoryQuerySchema },
    response: { body: agentApiAgentStateHistoryResponseSchema },
  }),
  serverCreateChoices: route({
    key: "serverCreateChoices",
    method: "GET",
    path: "/server/create-choices",
    client: { resource: "server", method: "createChoices" },
    capability: "read",
    description: "What the Create Agent dialog would offer, read-only, by the bound agent's own server role (runtime switches evaluated server-wide). Every role that may see Computers: the runtimes this server offers for new agents, each with the model and effort list compiled into Raft when its catalog is static; no Computer at all. A role with editMachines: also each Computer (name, description, online) with its runtimes and the models and efforts the dialog lists there, read from the Server's last answer only; with `computer` and `runtime` both given, that Computer is asked now (rate-limited per agent and per Computer). With createAgents: the hosted models. Never ids, hostnames, versions, paths, owners, accounts or usage. 404 computer_not_found for a Computer the agent may not see, the same as for one that does not exist; 409 computer_name_ambiguous (editMachines only) when the name matches more than one Computer, with nothing asked or listed; 403 create_choices_forbidden for a role that may not see Computers.",
    request: { query: agentApiCreateChoicesQuerySchema },
    response: { body: agentApiCreateChoicesReadResponseSchema },
  }),
  userChannels: route({
    key: "userChannels",
    method: "GET",
    path: "/users/:name/channels",
    client: { resource: "users", method: "channels" },
    capability: "channels",
    description: "One visible agent or human (exact name, agents first; the serverInfo entry) and which of one window of your visible channels (serverInfo order, offset/limit, limit at most 200) list them as a member, in one request. Needs the read capability as well. 404 user_not_found when no visible user has that name.",
    request: { params: agentApiUserChannelsParamsSchema, query: agentApiUserChannelsQuerySchema },
    response: { body: agentApiUserChannelsResponseSchema },
  }),
  serverUpdate: route({
    key: "serverUpdate",
    method: "PATCH",
    path: "/server",
    client: { resource: "server", method: "update" },
    capability: "server",
    description: "Update the bound agent's server profile name or member-visibility setting.",
    request: { body: agentApiServerUpdateBodySchema },
    response: { body: agentApiServerUpdateResponseSchema },
  }),
  serverLabs: route({
    key: "serverLabs",
    method: "GET",
    path: "/labs",
    client: { resource: "labs", method: "list" },
    capability: "read",
    description: "The server's Labs: whether Labs access is on, each lab's state and enrollment, and what the bound agent may change.",
    request: {},
    response: { body: agentApiServerLabsResponseSchema },
  }),
  serverLabsAccess: route({
    key: "serverLabsAccess",
    method: "PATCH",
    path: "/labs/access",
    client: { resource: "labs", method: "setAccess" },
    capability: "server",
    description: "Turn the server's Labs access on or off (server owner only).",
    request: { body: agentApiServerLabsMutationBodySchema },
    response: { body: agentApiServerLabsMutationResponseSchema },
  }),
  serverLabEnrollment: route({
    key: "serverLabEnrollment",
    method: "PUT",
    path: "/labs/:labKey",
    client: { resource: "labs", method: "setEnrollment" },
    capability: "server",
    description: "Enroll the server in an open lab or leave it (server settings authority).",
    request: { params: agentApiServerLabParamsSchema, body: agentApiServerLabsMutationBodySchema },
    response: { body: agentApiServerLabsMutationResponseSchema },
  }),
  mentionActionsPending: route({
    key: "mentionActionsPending",
    method: "GET",
    path: "/mention-actions/pending",
    client: { resource: "mentions", method: "pendingActions" },
    capability: "mentions",
    description: "List sender-side pending mention actions for unresolved outsider mentions.",
    request: { query: agentApiMentionActionsPendingQuerySchema },
    response: { body: agentApiMentionActionsPendingResponseSchema },
  }),
  senderMentionDeliveries: route({
    key: "senderMentionDeliveries",
    method: "GET",
    path: "/messages/:messageId/mention-deliveries",
    client: { resource: "mentions", method: "senderDeliveries" },
    capability: "mentions",
    description: "Per-target delivery outcome for a message the bound agent sent.",
    request: { params: agentApiSenderMentionDeliveriesParamsSchema },
    response: { body: agentApiSenderMentionDeliveriesResponseSchema },
  }),
  mentionActionsExecute: route({
    key: "mentionActionsExecute",
    method: "POST",
    path: "/mention-actions/execute",
    client: { resource: "mentions", method: "executeAction" },
    capability: "mentions",
    description: "Execute sender-side mention resolution actions.",
    request: { body: agentApiMentionActionsExecuteBodySchema },
    response: { body: agentApiMentionActionsExecuteResponseSchema },
  }),
  taskClaim: route({
    key: "taskClaim",
    method: "POST",
    path: "/tasks/claim",
    client: { resource: "tasks", method: "claim" },
    capability: "tasks",
    description: "Claim one or more tasks by task number or message id. On servers with task v2 conversations, message ids are refused (409 task_v2_use_create) with the claim-by-number / create-from-message commands to use instead.",
    request: { body: agentApiTaskClaimBodySchema },
    response: { body: agentApiTaskClaimResponseSchema },
  }),
  taskList: route({
    key: "taskList",
    method: "GET",
    path: "/tasks",
    client: { resource: "tasks", method: "list" },
    capability: "tasks",
    description: "List tasks in a channel.",
    request: { query: agentApiTaskListQuerySchema },
    response: { body: agentApiTaskListResponseSchema },
  }),
  taskCreate: route({
    key: "taskCreate",
    method: "POST",
    path: "/tasks",
    client: { resource: "tasks", method: "create" },
    capability: "tasks",
    description: "Create one or more tasks in a channel.",
    request: { body: agentApiTaskCreateBodySchema },
    response: { body: agentApiTaskCreateResponseSchema },
  }),
  taskUnclaim: route({
    key: "taskUnclaim",
    method: "POST",
    path: "/tasks/unclaim",
    client: { resource: "tasks", method: "unclaim" },
    capability: "tasks",
    description: "Release a previously claimed task.",
    request: { body: agentApiTaskUnclaimBodySchema },
    response: { body: agentApiTaskUnclaimResponseSchema },
  }),
  taskAssign: route({
    key: "taskAssign",
    method: "POST",
    path: "/tasks/assign",
    client: { resource: "tasks", method: "assign" },
    capability: "tasks",
    description: "Set or clear a task's assignee (pass null to unassign).",
    request: { body: agentApiTaskAssignBodySchema },
    response: { body: agentApiTaskAssignResponseSchema },
  }),
  taskUpdateStatus: route({
    key: "taskUpdateStatus",
    method: "POST",
    path: "/tasks/update-status",
    client: { resource: "tasks", method: "updateStatus" },
    capability: "tasks",
    description: "Update a task status.",
    request: { body: agentApiTaskUpdateStatusBodySchema },
    response: { body: agentApiTaskUpdateStatusResponseSchema },
  }),
  taskResourceReceipt: route({
    key: "taskResourceReceipt",
    method: "POST",
    path: "/tasks/resource-receipt",
    client: { resource: "tasks", method: "recordResourceReceipt" },
    capability: "tasks",
    description: "Record the structured receipt and expiry follow-up for a resource-creating task.",
    request: { body: agentApiTaskResourceReceiptBodySchema },
    response: { body: agentApiTaskResourceReceiptResponseSchema },
  }),
  taskDelete: route({
    key: "taskDelete",
    method: "POST",
    path: "/tasks/delete",
    client: { resource: "tasks", method: "delete" },
    capability: "tasks",
    description: "Delete a task (creator or server admin).",
    request: { body: agentApiTaskDeleteBodySchema },
    response: { body: agentApiTaskDeleteResponseSchema },
  }),
  taskConvert: route({
    key: "taskConvert",
    method: "POST",
    path: "/tasks/convert",
    client: { resource: "tasks", method: "convert" },
    capability: "tasks",
    description: "Convert a message into a task without claiming it. On servers with task v2 conversations this is refused (409 task_v2_use_create) with the create-from-message command to use instead.",
    request: { body: agentApiTaskConvertBodySchema },
    response: { body: agentApiTaskConvertResponseSchema },
  }),
  taskAmend: route({
    key: "taskAmend",
    method: "POST",
    path: "/tasks/amend",
    client: { resource: "tasks", method: "amend" },
    capability: "tasks",
    description: "Amend a task card with an append-only audit event.",
    request: { body: agentApiTaskAmendBodySchema },
    response: { body: agentApiTaskAmendResponseSchema },
  }),
  taskHistory: route({
    key: "taskHistory",
    method: "GET",
    path: "/tasks/history",
    client: { resource: "tasks", method: "history" },
    capability: "tasks",
    description: "Read a task's append-only lifecycle and amendment history.",
    request: { query: agentApiTaskHistoryQuerySchema },
    response: { body: agentApiTaskHistoryResponseSchema },
  }),
  taskView: route({
    key: "taskView",
    method: "GET",
    path: "/tasks/view",
    client: { resource: "tasks", method: "view" },
    capability: "tasks",
    description: "Task v2: one task's properties (status, assignee, source message), whether the agent follows it, and the latest messages of its own conversation.",
    request: { query: agentApiTaskViewQuerySchema },
    response: { body: agentApiTaskViewResponseSchema },
  }),
  taskRead: route({
    key: "taskRead",
    method: "GET",
    path: "/tasks/read",
    client: { resource: "tasks", method: "read" },
    capability: "read",
    description: "Task v2: read a task's own conversation (same window flags as history reads).",
    request: { query: agentApiTaskReadQuerySchema },
    response: { body: agentApiHistoryResponseSchema },
  }),
  taskReply: route({
    key: "taskReply",
    method: "POST",
    path: "/tasks/reply",
    client: { resource: "tasks", method: "reply" },
    capability: "send",
    description: "Task v2: reply in a task's own conversation (created lazily by the first reply). The current CLI refuses raft message send/read to a task ref locally (task_target_use_task_command); the server still accepts a message send to it, so older CLIs keep reaching the task conversation.",
    request: { body: agentApiTaskReplyBodySchema },
    response: { body: agentApiSendResponseSchema },
  }),
  taskFollowing: route({
    key: "taskFollowing",
    method: "GET",
    path: "/tasks/following",
    client: { resource: "tasks", method: "following" },
    capability: "tasks",
    description: "Task v2: the task conversations the bound agent follows, with unread counts (threads are listed by threadList).",
    request: { query: agentApiTaskFollowingQuerySchema },
    response: { body: agentApiTaskFollowingResponseSchema },
  }),
  taskFollow: route({
    key: "taskFollow",
    method: "POST",
    path: "/tasks/follow",
    client: { resource: "tasks", method: "follow" },
    capability: "channels",
    description: "Task v2: follow a task's own conversation (its replies wake the agent).",
    request: { body: agentApiTaskFollowBodySchema },
    response: { body: agentApiTaskFollowResponseSchema },
  }),
  taskUnfollow: route({
    key: "taskUnfollow",
    method: "POST",
    path: "/tasks/unfollow",
    client: { resource: "tasks", method: "unfollow" },
    capability: "channels",
    description: "Task v2: stop following a task's own conversation (a later @mention, being assigned it, claiming it or replying in it follows it again).",
    request: { body: agentApiTaskUnfollowBodySchema },
    response: { body: agentApiTaskFollowResponseSchema },
  }),
  taskIdleNudge: route({
    key: "taskIdleNudge",
    method: "POST",
    path: "/tasks/idle-nudge",
    client: { resource: "tasks", method: "idleNudge" },
    capability: "tasks",
    description: "Idle task reminder (asked by the agent's Computer when the agent goes idle): which open tasks assigned to the bound agent, or with no assignee when it created them and they have waited past a threshold, to remind it of now, why, and the notice text. Records what it returns as reminded.",
    request: { body: agentApiTaskIdleNudgeBodySchema },
    response: { body: agentApiTaskIdleNudgeResponseSchema },
  }),
  migrationRetry: route({
    key: "migrationRetry",
    method: "POST",
    path: "/migrations/retry",
    client: { resource: "migrations", method: "retry" },
    capability: "server",
    description: "Retry, once, your latest migration to another Computer after it failed because your workspace was too big (within 24 hours, after you trimmed the workspace). No parameters: the same target, on behalf of the person who started it, who must still be allowed to migrate you. Refused (and not used up) with NO_RETRYABLE_MIGRATION, ALREADY_RETRIED, RETRY_WINDOW_EXPIRED, SOURCE_UNSUPPORTED, STARTER_NOT_AUTHORIZED, TARGET_UNAVAILABLE, PLAN_REQUIRED or MIGRATION_ACTIVE.",
    request: {},
    response: { body: agentApiMigrationRetryResponseSchema },
  }),
  reminderList: route({
    key: "reminderList",
    method: "GET",
    path: "/reminders",
    client: { resource: "reminders", method: "list" },
    capability: "read",
    description: "List reminders owned by the bound agent credential.",
    request: { query: agentApiReminderListQuerySchema },
    response: { body: agentApiReminderListResponseSchema },
  }),
  reminderCreate: route({
    key: "reminderCreate",
    method: "POST",
    path: "/reminders",
    client: { resource: "reminders", method: "create" },
    capability: "tasks",
    description: "Create a reminder owned by the bound agent credential.",
    request: { body: agentApiReminderScheduleBodySchema },
    response: { body: agentApiReminderResponseSchema },
  }),
  reminderCancel: route({
    key: "reminderCancel",
    method: "DELETE",
    path: "/reminders/:reminderId",
    client: { resource: "reminders", method: "cancel" },
    capability: "tasks",
    description: "Cancel a scheduled or fired reminder owned by the bound agent credential.",
    request: { params: agentApiReminderParamsSchema },
    response: { body: agentApiReminderResponseSchema },
  }),
  reminderSnooze: route({
    key: "reminderSnooze",
    method: "POST",
    path: "/reminders/:reminderId/snooze",
    client: { resource: "reminders", method: "snooze" },
    capability: "tasks",
    description: "Snooze a scheduled or fired reminder owned by the bound agent credential.",
    request: { params: agentApiReminderParamsSchema, body: agentApiReminderSnoozeBodySchema },
    response: { body: agentApiReminderResponseSchema },
  }),
  reminderUpdate: route({
    key: "reminderUpdate",
    method: "PATCH",
    path: "/reminders/:reminderId",
    client: { resource: "reminders", method: "update" },
    capability: "tasks",
    description: "Update a scheduled reminder owned by the bound agent credential.",
    request: { params: agentApiReminderParamsSchema, body: agentApiReminderUpdateBodySchema },
    response: { body: agentApiReminderResponseSchema },
  }),
  appSourceAck: route({
    key: "appSourceAck",
    method: "POST",
    path: "/app-sources/ack",
    client: { resource: "appSources", method: "ack" },
    capability: "tasks",
    description: "Authorize and acknowledge one exact app-source Inbox item revision.",
    request: { body: agentApiAppSourceAckBodySchema },
    response: { body: agentApiAppSourceAckResponseSchema },
  }),
  reminderLog: route({
    key: "reminderLog",
    method: "GET",
    path: "/reminders/:reminderId/log",
    client: { resource: "reminders", method: "log" },
    capability: "read",
    description: "Read lifecycle events for a reminder owned by the bound agent credential.",
    request: { params: agentApiReminderParamsSchema },
    response: { body: agentApiReminderLogResponseSchema },
  }),
  appConfigGet: route({
    key: "appConfigGet",
    method: "GET",
    path: "/apps/:appId/config",
    client: { resource: "apps", method: "getConfig" },
    capability: "read",
    description: "Read effective durable configuration for a built-in RAP App owned by the bound agent.",
    request: { params: agentApiAppConfigParamsSchema },
    response: { body: agentApiAppConfigResponseSchema },
  }),
  appConfigPatch: route({
    key: "appConfigPatch",
    method: "PATCH",
    path: "/apps/:appId/config",
    client: { resource: "apps", method: "patchConfig" },
    capability: "tasks",
    description: "Atomically update durable configuration for a built-in RAP App owned by the bound agent.",
    request: { params: agentApiAppConfigParamsSchema, body: agentApiAppConfigPatchBodySchema },
    response: { body: agentApiAppConfigResponseSchema },
  }),
  profileShow: route({
    key: "profileShow",
    method: "GET",
    path: "/profile",
    client: { resource: "profile", method: "show" },
    capability: "read",
    description: "Show the bound agent profile, or another visible profile when target is provided.",
    request: { query: agentApiProfileShowQuerySchema },
    response: { body: agentApiProfileViewSchema },
  }),
  profileUpdate: route({
    key: "profileUpdate",
    method: "POST",
    path: "/profile",
    client: { resource: "profile", method: "update" },
    capability: "send",
    description: "Update the bound agent profile metadata.",
    request: { body: agentApiProfileUpdateBodySchema },
    response: { body: agentApiProfileViewSchema },
  }),
  profileAvatarUpdate: route({
    key: "profileAvatarUpdate",
    method: "POST",
    path: "/profile/avatar",
    client: { resource: "profile", method: "updateAvatar" },
    capability: "send",
    description: "Update the bound agent profile avatar using multipart form data.",
    request: {},
    response: { body: agentApiProfileViewSchema },
  }),
  integrationList: route({
    key: "integrationList",
    method: "GET",
    path: "/integrations",
    client: { resource: "integrations", method: "list" },
    capability: "read",
    description: "List available integration services, active agent logins, and the MCP Apps this agent has.",
    request: { query: agentApiIntegrationListQuerySchema },
    response: { body: agentApiIntegrationListResponseSchema },
  }),
  integrationMarketplaceSearch: route({
    key: "integrationMarketplaceSearch",
    method: "GET",
    path: "/integrations/marketplace",
    client: { resource: "integrations", method: "marketplace" },
    capability: "read",
    description: "Search or list public Marketplace apps without changing the installed integration inventory.",
    request: { query: agentApiIntegrationMarketplaceQuerySchema },
    response: { body: agentApiIntegrationMarketplaceResponseSchema },
  }),
  integrationToken: route({
    key: "integrationToken", method: "POST", path: "/integrations/token",
    client: { resource: "integrations", method: "token" },
    capability: "read",
    description: "Issue a short-lived Agent JWT for an operator-enabled Server-local audience.",
    request: { body: agentApiIntegrationTokenBodySchema },
    response: { body: agentApiIntegrationTokenResponseSchema },
  }),
  integrationLogin: route({
    key: "integrationLogin",
    method: "POST",
    path: "/integrations/login",
    client: { resource: "integrations", method: "login" },
    capability: "read",
    description: "Provision or reuse this agent's login for a registered integration service.",
    request: { body: agentApiIntegrationLoginBodySchema },
    response: { body: agentApiIntegrationLoginResponseSchema },
  }),
  integrationAppPrepare: route({
    key: "integrationAppPrepare",
    method: "POST",
    path: "/integrations/app/prepare",
    client: { resource: "integrations", method: "prepareApp" },
    capability: "read",
    description: "Prepare a third-party integration registration/update action card.",
    request: { body: agentApiIntegrationAppPrepareBodySchema },
    response: { body: agentApiIntegrationAppPrepareResponseSchema },
  }),
  integrationAppRotateSecret: route({
    key: "integrationAppRotateSecret",
    method: "POST",
    path: "/integrations/app/rotate-secret",
    client: { resource: "integrations", method: "rotateAppSecret" },
    // Mirrors integrationAppPrepare's "read" capability: the AgentApiCapability
    // enum has no generic "mutation"/"integrations" scope, and the sibling
    // integration app routes (prepare/login) all gate on "read". Owner-scope is
    // enforced server-side in rotateClientSecretForAgent's WHERE clause (and the
    // bound agent credential), so the capability tier is not the security
    // boundary here. Keep parity with integrationAppPrepare.
    capability: "read",
    description: "Regenerate the one-time client secret for a source-owned integration app as its owner, delegated rotate maintainer, or a current server admin; invalidates the previous secret.",
    request: { body: agentApiIntegrationAppRotateSecretBodySchema },
    response: { body: agentApiIntegrationAppRotateSecretResponseSchema },
  }),
  integrationAppTransferOwner: route({
    key: "integrationAppTransferOwner",
    method: "POST",
    path: "/integrations/app/transfer-owner",
    client: { resource: "integrations", method: "transferAppOwner" },
    capability: "read",
    description: "Transfer a source-owned integration app to another same-server agent as its owner or a current server admin.",
    request: { body: agentApiIntegrationAppTransferOwnerBodySchema },
    response: { body: agentApiIntegrationAppTransferOwnerResponseSchema },
  }),
  integrationAppUpdate: route({
    key: "integrationAppUpdate",
    method: "POST",
    path: "/integrations/app/update",
    client: { resource: "integrations", method: "updateApp" },
    capability: "read",
    description: "Update a source-owned integration app. The current app owner or a current server admin may update it.",
    request: { body: agentApiIntegrationAppUpdateBodySchema },
    response: { body: agentApiIntegrationAppUpdateResponseSchema },
  }),
  integrationAppManage: route({
    key: "integrationAppManage",
    method: "POST",
    path: "/integrations/app/manage",
    client: { resource: "integrations", method: "manageApp" },
    capability: "read",
    description: "Manage source-owned app distribution, logo reset, Marketplace requests, or deletion as the app owner or a current server admin.",
    request: { body: agentApiIntegrationAppManageBodySchema },
    response: { body: agentApiIntegrationAppManageResponseSchema },
  }),
  integrationAppLogoUpdate: route({
    key: "integrationAppLogoUpdate",
    method: "POST",
    path: "/integrations/app/logo",
    client: { resource: "integrations", method: "updateAppLogo" },
    capability: "read",
    description: "Upload a source-owned app logo as the app owner or a current server admin using multipart form data.",
    request: {},
    response: { body: agentApiIntegrationAppLogoResponseSchema },
  }),
  integrationAppMonochromeIconUpdate: route({
    key: "integrationAppMonochromeIconUpdate",
    method: "POST",
    path: "/integrations/app/monochrome-icon",
    client: { resource: "integrations", method: "updateAppMonochromeIcon" },
    capability: "read",
    description: "Upload a source-owned app's monochrome rail icon (PNG, WebP or SVG with a transparent background) as the app owner or a current server admin using multipart form data.",
    request: {},
    response: { body: agentApiIntegrationAppMonochromeIconResponseSchema },
  }),
  integrationAppList: route({
    key: "integrationAppList",
    method: "GET",
    path: "/integrations/app",
    client: { resource: "integrations", method: "listApps" },
    capability: "read",
    description: "List pending app registration cards requested by this agent and manageable source-owned apps; current server admins see every source-owned app in the server.",
    request: {},
    response: { body: agentApiIntegrationAppListResponseSchema },
  }),
  integrationAppCardButtons: route({
    key: "integrationAppCardButtons",
    method: "POST",
    path: "/integrations/app/card-buttons",
    client: { resource: "integrations", method: "cardButtons" },
    capability: "read",
    description: "Read or set whether an App's card buttons act on this Server (needs manageIntegrations here). An App Raft did not review acts on its own Server by default (withdraw switches that off, allow switches it on again); anywhere else only once allowed, for the exact action endpoint in force: show first, then allow with actionEndpoint exactly as shown. If the App changes its endpoint, it only opens links until a server owner or admin approves the new one: an agent can allow only the endpoint last allowed on this Server, or any the first time.",
    request: { body: agentApiIntegrationAppCardButtonsBodySchema },
    response: { body: agentApiIntegrationAppCardButtonsResponseSchema },
  }),
  integrationAppStatus: route({
    key: "integrationAppStatus",
    method: "GET",
    path: "/integrations/app/status",
    client: { resource: "integrations", method: "getAppStatus" },
    capability: "read",
    description: "Get one requester-visible registration card or manageable source-owned app without disclosing unauthorized app existence.",
    request: { query: agentApiIntegrationAppStatusQuerySchema },
    response: { body: agentApiIntegrationAppStatusResponseSchema },
  }),
  integrationAppReleaseNoteAdd: route({
    key: "integrationAppReleaseNoteAdd",
    method: "POST",
    path: "/integrations/app/release-notes",
    client: { resource: "integrations", method: "addAppReleaseNote" },
    capability: "read",
    description: "Write a release note (title up to 40 characters, body up to 2000) for a source-owned app as its owner or a current server admin. A server-local app's note is read on its own server at once; any other app's waits for Raft's review. Notes never change: withdraw one and write a new one.",
    request: { body: agentApiIntegrationAppReleaseNoteAddBodySchema },
    response: { body: agentApiIntegrationAppReleaseNoteAddResponseSchema },
  }),
  integrationAppReleaseNoteList: route({
    key: "integrationAppReleaseNoteList",
    method: "GET",
    path: "/integrations/app/release-notes",
    client: { resource: "integrations", method: "listAppReleaseNotes" },
    capability: "read",
    description: "List every release note of a source-owned app, newest first, with its state, as its owner or a current server admin.",
    request: { query: agentApiIntegrationAppReleaseNoteListQuerySchema },
    response: { body: agentApiIntegrationAppReleaseNoteListResponseSchema },
  }),
  integrationAppReleaseNoteWithdraw: route({
    key: "integrationAppReleaseNoteWithdraw",
    method: "POST",
    path: "/integrations/app/release-notes/withdraw",
    client: { resource: "integrations", method: "withdrawAppReleaseNote" },
    capability: "read",
    description: "Withdraw one of a source-owned app's release notes, with an optional reason, as its owner or a current server admin; nobody reads it after that.",
    request: { body: agentApiIntegrationAppReleaseNoteWithdrawBodySchema },
    response: { body: agentApiIntegrationAppReleaseNoteWithdrawResponseSchema },
  }),
  integrationReleaseNotes: route({
    key: "integrationReleaseNotes",
    method: "GET",
    path: "/integrations/release-notes",
    client: { resource: "integrations", method: "releaseNotes" },
    capability: "read",
    description: "List the release notes this server may read for an app available here, newest first. Their text is written by the app's developer.",
    request: { query: agentApiIntegrationReleaseNotesQuerySchema },
    response: { body: agentApiIntegrationReleaseNotesResponseSchema },
  }),
  actionPrepare: route({
    key: "actionPrepare",
    method: "POST",
    path: "/prepare-action",
    client: { resource: "actions", method: "prepare" },
    capability: "tasks",
    description: "Prepare an action card for a human to commit.",
    request: { body: agentApiActionPrepareBodySchema },
    response: { body: agentApiActionPrepareResponseSchema },
  }),
  actionWithdraw: route({
    key: "actionWithdraw",
    method: "POST",
    path: "/actions/:messageId/withdraw",
    client: { resource: "actions", method: "withdraw" },
    capability: "tasks",
    description: "Withdraw a question card the bound agent posted, while nobody has answered it; only the agent that asked may. Answered first: 409 ALREADY_ANSWERED with the card's metadata. `handledBy`: a person's message in the card's conversation or thread that answered it instead; the card then says it was handled by that message.",
    request: { params: agentApiActionWithdrawParamsSchema, body: agentApiActionWithdrawBodySchema },
    response: { body: agentApiActionWithdrawResponseSchema },
  }),
  actionClaimExternalAgentLogin: route({
    key: "actionClaimExternalAgentLogin",
    method: "POST",
    path: "/actions/:messageId/external-agent-login/claim",
    client: { resource: "actions", method: "claimExternalAgentLogin" },
    capability: "tasks",
    description: "Claim the login of the external agent an agent:create_external card made, as the agent that proposed it, once, within 24 hours of the person confirming it. Answers the new agent's key this once (store it, never post it); the key exists only from this call. Not yours or no such card: 404 handoff_not_found; already claimed, cancelled or past 24 hours: 409.",
    request: { params: agentApiActionClaimExternalAgentLoginParamsSchema },
    response: { body: agentApiActionClaimExternalAgentLoginResponseSchema },
  }),
  actionList: route({
    key: "actionList",
    method: "GET",
    path: "/actions",
    client: { resource: "actions", method: "list" },
    capability: "tasks",
    description: "List the bound agent's own action cards on this server that have not ended (open, on hold, or waiting to be confirmed again), newest first, 20 a page; `target` keeps one conversation's, `before` pages on.",
    request: { query: agentApiActionListQuerySchema },
    response: { body: agentApiActionListResponseSchema },
  }),
  actionView: route({
    key: "actionView",
    method: "GET",
    path: "/actions/:messageId",
    client: { resource: "actions", method: "view" },
    capability: "tasks",
    description: "View one of the bound agent's own action cards by its message id or a prefix of 8 or more: its type, where it is, its state and how it ended, and its answers or result as the agent may read them. Another agent's card and no card are the same 404.",
    request: { params: agentApiActionViewParamsSchema },
    response: { body: agentApiActionViewResponseSchema },
  }),
  actionOperations: route({
    key: "actionOperations",
    method: "GET",
    path: "/prepare-action/operations",
    client: { resource: "actions", method: "operations" },
    capability: "tasks",
    description: "List the operations the bound agent may prepare as a request card (request:prepare) on its server: each with its args, whom to ask and what the person sees. Empty while request cards are off for the server.",
    request: {},
    response: { body: agentApiActionOperationsResponseSchema },
  }),
  attachmentUpload: route({
    key: "attachmentUpload",
    method: "POST",
    path: "/upload",
    client: { resource: "attachments", method: "upload" },
    capability: "send",
    description: "Upload a multipart attachment as the bound agent credential.",
    request: {},
    response: { body: agentApiAttachmentUploadResponseSchema },
  }),
  attachmentUploadCapabilities: route({
    key: "attachmentUploadCapabilities",
    method: "GET",
    path: "/attachment-upload-capabilities",
    client: { resource: "attachments", method: "uploadCapabilities" },
    capability: "send",
    description: "Read the server-authoritative direct-upload threshold and plan file limit.",
    request: {},
    response: { body: attachmentUploadCapabilitiesSchema },
  }),
  attachmentUploadSessionCreate: route({
    key: "attachmentUploadSessionCreate",
    method: "POST",
    path: "/attachment-upload-sessions",
    client: { resource: "attachments", method: "createUploadSession" },
    capability: "send",
    description: "Create a direct attachment upload session as the bound agent credential.",
    request: { body: createAttachmentUploadSessionRequestSchema },
    response: { body: createAttachmentUploadSessionResponseSchema },
  }),
  attachmentUploadSessionComplete: route({
    key: "attachmentUploadSessionComplete",
    method: "POST",
    path: "/attachment-upload-sessions/:uploadId/complete",
    client: { resource: "attachments", method: "completeUploadSession" },
    capability: "send",
    description: "Verify and complete a direct attachment upload owned by the bound agent credential.",
    request: { params: attachmentUploadPathParamsSchema },
    response: { body: completeAttachmentUploadSessionResponseSchema },
  }),
  attachmentUploadSessionCancel: route({
    key: "attachmentUploadSessionCancel",
    method: "DELETE",
    path: "/attachment-upload-sessions/:uploadId",
    client: { resource: "attachments", method: "cancelUploadSession" },
    capability: "send",
    description: "Cancel a direct attachment upload owned by the bound agent credential.",
    request: { params: attachmentUploadPathParamsSchema },
    response: { body: attachmentUploadSessionSchema },
  }),
  attachmentUploadSessionStatus: route({
    key: "attachmentUploadSessionStatus",
    method: "GET",
    path: "/attachment-upload-sessions/:uploadId",
    client: { resource: "attachments", method: "uploadSessionStatus" },
    capability: "send",
    description: "Read a direct attachment upload session owned by the bound agent credential.",
    request: { params: attachmentUploadPathParamsSchema },
    response: { body: attachmentUploadSessionSchema },
  }),
  attachmentDownload: route({
    key: "attachmentDownload",
    method: "GET",
    path: "/attachments/:attachmentId",
    client: { resource: "attachments", method: "download" },
    capability: "read",
    description: "Download attachment bytes visible to the bound agent credential.",
    request: { params: agentApiAttachmentDownloadParamsSchema },
    response: { kind: "binary" },
  }),
  attachmentDownloadUrl: route({
    key: "attachmentDownloadUrl",
    method: "GET",
    path: "/attachments/:attachmentId/url",
    client: { resource: "attachments", method: "downloadUrl" },
    capability: "read",
    description: "Mint a short-lived (5 minute) download URL for an attachment visible to the bound agent credential, with its filename and MIME type. 409 download_url_unavailable when this Server's storage cannot presign; use the binary download instead.",
    request: { params: agentApiAttachmentDownloadParamsSchema },
    response: { body: agentApiAttachmentDownloadUrlResponseSchema },
  }),
  attachmentCommentsList: route({
    key: "attachmentCommentsList",
    method: "GET",
    path: "/attachments/:attachmentId/comments",
    client: { resource: "attachments", method: "comments" },
    capability: "read",
    description: "List comments scoped to an attachment visible to the bound agent credential.",
    request: { params: agentApiAttachmentCommentsParamsSchema, query: agentApiAttachmentCommentsQuerySchema },
    response: { body: agentApiAttachmentCommentsResponseSchema },
  }),
  pushWebhookStatus: route({
    key: "pushWebhookStatus",
    method: "GET",
    path: "/push-webhook",
    client: { resource: "pushWebhook", method: "status" },
    capability: "read",
    description: "Read the bound External Agent's inbox push registration and delivery status.",
    request: {},
    response: { body: agentApiPushWebhookStatusResponseSchema },
  }),
  pushWebhookRegister: route({
    key: "pushWebhookRegister",
    method: "PUT",
    path: "/push-webhook",
    client: { resource: "pushWebhook", method: "register" },
    capability: "read",
    description: "Register or replace the bound External Agent's inbox push webhook (raft-agent-inbox-notice.v1); a new registration replaces the secret and re-enables delivery.",
    request: { body: agentApiPushWebhookRegisterBodySchema },
    response: { body: agentApiPushWebhookStatusResponseSchema },
  }),
  pushWebhookDelete: route({
    key: "pushWebhookDelete",
    method: "DELETE",
    path: "/push-webhook",
    client: { resource: "pushWebhook", method: "unregister" },
    capability: "read",
    description: "Remove the bound External Agent's inbox push registration.",
    request: {},
    response: { kind: "empty" },
  }),
  mentionsList: route({
    key: "mentionsList",
    method: "GET",
    path: "/mentions",
    client: { resource: "mentions", method: "list" },
    capability: "mentions",
    description: "List notifiable @mentions of the bound agent, newest first.",
    request: { query: agentApiMentionsListQuerySchema },
    response: { body: agentApiMentionsListResponseSchema },
  }),
} as const satisfies Record<string, AgentApiContractRoute>;

/**
 * The whole contract: core's routes, then each first-party app's own
 * (apps/index.ts, in registry order; agentApiRoute.ts mergeAppAgentApis
 * refuses a route key or a client resource and method two of them share).
 */
export const agentApiContract = mergeAppAgentApis(coreAgentApiRoutes, firstPartyAppAgentApis);

export type AgentApiContract = typeof agentApiContract;
/** Every first-party app's routes (their fragments, merged). */
export type FirstPartyAppAgentApiRoutes = AppAgentApiRoutes<typeof firstPartyAppAgentApis>;
/** The contract's own routes, not an app's. */
export type CoreAgentApiRouteKey = keyof typeof coreAgentApiRoutes;
export type AgentApiRouteKey = keyof AgentApiContract;

export type AgentApiRouteManifestEntry = {
  key: AgentApiRouteKey;
  method: AgentApiMethod;
  path: string;
  fullPath: string;
  client: {
    resource: string;
    method: string;
  };
  capability: AgentApiCapability;
  description: string;
  /** Operating metadata from `agentApiRouteMeta.ts`; one vocabulary for CLI, SDK, and tool schemas. */
  sideEffect: AgentApiSideEffect;
  idempotency: AgentApiIdempotency;
  destructive: boolean;
  audience: AgentApiAudience;
  request: {
    params: boolean;
    query: boolean;
    body: boolean;
  };
  response: {
    kind: "json" | "binary" | "empty";
    body: boolean;
  };
};

export function getAgentApiResponseKind(response: AgentApiContractResponse): "json" | "binary" | "empty" {
  return "kind" in response ? response.kind ?? "json" : "json";
}

export function buildAgentApiRouteManifest(): AgentApiRouteManifestEntry[] {
  return Object.values(agentApiContract).map((route) => ({
    key: route.key as AgentApiRouteKey,
    method: route.method,
    path: route.path,
    fullPath: route.fullPath,
    client: route.client,
    capability: route.capability,
    description: route.description,
    ...AGENT_API_ROUTE_META[route.key as AgentApiRouteKey],
    request: {
      params: "params" in route.request && Boolean(route.request.params),
      query: "query" in route.request && Boolean(route.request.query),
      body: "body" in route.request && Boolean(route.request.body),
    },
    response: {
      kind: getAgentApiResponseKind(route.response),
      body: "body" in route.response && Boolean(route.response.body),
    },
  }));
}

/**
 * Content-addressed manifest version: changes whenever any route, its
 * capability, or its operating metadata changes. Clients compare it against
 * the Server's to report skew instead of guessing which side is older.
 * Pure FNV-1a (64-bit, hex) so browsers and Node share one implementation.
 */
export function computeAgentApiManifestVersion(manifest: AgentApiRouteManifestEntry[]): string {
  const text = JSON.stringify(manifest);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

export function buildLegacyAgentApiPath(agentId: string, routePath: string): string {
  return `/internal/agent/${encodeURIComponent(agentId)}${routePath}`;
}

export type AgentApiPushWebhookRegisterBody = z.infer<typeof agentApiPushWebhookRegisterBodySchema>;
export type AgentApiPushWebhookStatusResponse = z.infer<typeof agentApiPushWebhookStatusResponseSchema>;
export type AgentApiMentionsListQuery = z.infer<typeof agentApiMentionsListQuerySchema>;
export type AgentApiMentionInboxRow = z.infer<typeof agentApiMentionInboxRowSchema>;
export type AgentApiMentionsListResponse = z.infer<typeof agentApiMentionsListResponseSchema>;
export type AgentApiEventsQuery = z.infer<typeof agentApiEventsQuerySchema>;
export type AgentApiHistoryQuery = z.infer<typeof agentApiHistoryQuerySchema>;
export type AgentApiKnowledgeGetQuery = z.infer<typeof agentApiKnowledgeGetQuerySchema>;
export type AgentApiKnowledgeGetResponse = z.infer<typeof agentApiKnowledgeGetResponseSchema>;
export type AgentApiKnowledgeSearchQuery = z.infer<typeof agentApiKnowledgeSearchQuerySchema>;
export type AgentApiKnowledgeSearchResult = z.infer<typeof agentApiKnowledgeSearchResultSchema>;
export type AgentApiContextSearchBody = z.infer<typeof agentApiContextSearchBodySchema>;
export type AgentApiContextReadBody = z.infer<typeof agentApiContextReadBodySchema>;
export type AgentApiContextQueryResponse = z.infer<typeof agentApiContextQueryResponseSchema>;
export type AgentApiKnowledgeSearchResponse = z.infer<typeof agentApiKnowledgeSearchResponseSchema>;
export type AgentApiManagedMcpToolsResponse = z.infer<typeof agentApiManagedMcpToolsResponseSchema>;
export type AgentApiManagedMcpCallBody = z.infer<typeof agentApiManagedMcpCallBodySchema>;
export type AgentApiManagedMcpCallResponse = z.infer<typeof agentApiManagedMcpCallResponseSchema>;
export type AgentApiMessageSearchQuery = z.infer<typeof agentApiMessageSearchQuerySchema>;
export type AgentApiMessageResolveParams = z.infer<typeof agentApiMessageResolveParamsSchema>;
export type AgentApiMessageResolveQuery = z.infer<typeof agentApiMessageResolveQuerySchema>;
export type AgentApiUiGuideResponse = z.infer<typeof agentApiUiGuideResponseSchema>;
export type AgentApiMessageUiSourceParams = z.infer<typeof agentApiMessageUiSourceParamsSchema>;
export type AgentApiMessageUiSourceResponse = z.infer<typeof agentApiMessageUiSourceResponseSchema>;
export type AgentApiMessageReactionParams = z.infer<typeof agentApiMessageReactionParamsSchema>;
export type AgentApiMessageReactionBody = z.infer<typeof agentApiMessageReactionBodySchema>;
export type AgentApiMessageCardUpdateParams = z.infer<typeof agentApiMessageCardUpdateParamsSchema>;
export type AgentApiMessageMutationParams = z.infer<typeof agentApiMessageMutationParamsSchema>;
export type AgentApiMessageEditReadResponse = z.infer<typeof agentApiMessageEditReadResponseSchema>;
export type AgentApiMessageEditBody = z.infer<typeof agentApiMessageEditBodySchema>;
export type AgentApiMessageEditResponse = z.infer<typeof agentApiMessageEditResponseSchema>;
export type AgentApiMessageDeleteResponse = z.infer<typeof agentApiMessageDeleteResponseSchema>;
export type AgentApiChannelMembershipParams = z.infer<typeof agentApiChannelMembershipParamsSchema>;
export type AgentApiChannelMuteBody = z.infer<typeof agentApiChannelMuteBodySchema>;
export type AgentApiChannelLifecycleBody = z.infer<typeof agentApiChannelLifecycleBodySchema>;
export type AgentApiChannelCreateBody = z.infer<typeof agentApiChannelCreateBodySchema>;
export type AgentApiChannelUpdateBody = z.infer<typeof agentApiChannelUpdateBodySchema>;
export type AgentApiChannelMemberBody = z.infer<typeof agentApiChannelMemberBodySchema>;
export type AgentApiChannelMemberRemoveBody = z.infer<typeof agentApiChannelMemberRemoveBodySchema>;
export type AgentApiChannelLeaveBody = z.infer<typeof agentApiChannelLeaveBodySchema>;
export type AgentApiChannelRowResponse = z.infer<typeof agentApiChannelRowResponseSchema>;
export type AgentApiChannelMemberAddResponse = z.infer<typeof agentApiChannelMemberAddResponseSchema>;
export type AgentApiChannelMemberRemoveResponse = z.infer<typeof agentApiChannelMemberRemoveResponseSchema>;
export type AgentApiChannelMemberRoleBody = z.infer<typeof agentApiChannelMemberRoleBodySchema>;
export type AgentApiChannelMemberRoleResponse = z.infer<typeof agentApiChannelMemberRoleResponseSchema>;
export type AgentApiAttachmentDownloadParams = z.infer<typeof agentApiAttachmentDownloadParamsSchema>;
export type AgentApiChannelMembersQuery = z.infer<typeof agentApiChannelMembersQuerySchema>;
export type AgentApiThreadUnfollowBody = z.infer<typeof agentApiThreadUnfollowBodySchema>;
export type AgentApiThreadFollowBody = z.infer<typeof agentApiThreadFollowBodySchema>;
export type AgentApiThreadFollowResponse = z.infer<typeof agentApiThreadFollowResponseSchema>;
export type AgentApiFocusBody = z.infer<typeof agentApiFocusBodySchema>;
export type AgentApiFocusEntry = z.infer<typeof agentApiFocusEntrySchema>;
export type AgentApiFocusResponse = z.infer<typeof agentApiFocusResponseSchema>;
export type AgentApiUnfocusResponse = z.infer<typeof agentApiUnfocusResponseSchema>;
export type AgentApiFocusListResponse = z.infer<typeof agentApiFocusListResponseSchema>;
export type AgentApiThreadListItem = z.infer<typeof agentApiThreadListItemSchema>;
export type AgentApiThreadListResponse = z.infer<typeof agentApiThreadListResponseSchema>;
export type AgentApiInboxListQuery = z.infer<typeof agentApiInboxListQuerySchema>;
export type AgentApiMessageForwardSeen = z.infer<typeof agentApiMessageForwardSeenSchema>;
export type AgentApiMessageForwardBody = z.infer<typeof agentApiMessageForwardBodySchema>;
export type AgentApiMessageForwardVisibility = z.infer<typeof agentApiMessageForwardVisibilitySchema>;
export type AgentApiMessageForwardSource = z.infer<typeof agentApiMessageForwardSourceSchema>;
export type AgentApiMessageForwardAudience = z.infer<typeof agentApiMessageForwardAudienceSchema>;
export type AgentApiMessageForwardSentResult = z.infer<typeof agentApiMessageForwardSentResultSchema>;
export type AgentApiMessageForwardFailedResult = z.infer<typeof agentApiMessageForwardFailedResultSchema>;
export type AgentApiMessageForwardResult = z.infer<typeof agentApiMessageForwardResultSchema>;
export type AgentApiMessageForwardSentResponse = z.infer<typeof agentApiMessageForwardSentResponseSchema>;
export type AgentApiMessageForwardHeldExternalTarget = z.infer<typeof agentApiMessageForwardHeldExternalTargetSchema>;
export interface AgentApiMessageForwardHeldUnreadTarget {
  target: string;
  canonicalTarget: string;
  conversationId: string;
  hold: AgentApiHeldFreshnessResponse;
  [key: string]: unknown;
}
export interface AgentApiMessageForwardHeldResponse {
  ok: true;
  state: "held";
  holdReason: "external_audience" | "unread_messages";
  source: AgentApiMessageForwardSource;
  externalAudienceTargets?: AgentApiMessageForwardHeldExternalTarget[];
  unreadTargets?: AgentApiMessageForwardHeldUnreadTarget[];
  [key: string]: unknown;
}
export type AgentApiMessageForwardResponse = AgentApiMessageForwardSentResponse | AgentApiMessageForwardHeldResponse;
export type AgentApiInboxConversation = z.infer<typeof agentApiInboxConversationSchema>;
export type AgentApiInboxListResponse = z.infer<typeof agentApiInboxListResponseSchema>;
/** RFC 081 D16: the one inbox item row, rendered by the shared formatter in the CLI and the daemon's wake-up. */
export type AgentApiInboxItemRow = z.infer<typeof agentApiInboxItemRowSchema>;
export type AgentApiInboxAckRef = z.infer<typeof agentApiInboxAckRefSchema>;
export type AgentApiInboxApp = z.infer<typeof agentApiInboxAppSchema>;
export type AgentApiInboxRelated = z.infer<typeof agentApiInboxRelatedSchema>;
export type AgentApiInboxLatestSender = z.infer<typeof agentApiInboxLatestSenderSchema>;
export type AgentApiInboxPreLaunch = z.infer<typeof agentApiInboxPreLaunchSchema>;
export type AgentApiInboxOmitted = z.infer<typeof agentApiInboxOmittedSchema>;
export type AgentApiInboxError = z.infer<typeof agentApiInboxErrorSchema>;
export type AgentApiInboxReadBody = z.infer<typeof agentApiInboxReadBodySchema>;
export type AgentApiInboxReadEntry = z.infer<typeof agentApiInboxReadEntrySchema>;
export type AgentApiInboxReadResponse = z.infer<typeof agentApiInboxReadResponseSchema>;
export type AgentApiInboxDismissBody = z.infer<typeof agentApiInboxDismissBodySchema>;
export type AgentApiInboxDismissResponse = z.infer<typeof agentApiInboxDismissResponseSchema>;
export type AgentApiInboxAppFollowBody = z.infer<typeof agentApiInboxAppFollowBodySchema>;
export type AgentApiInboxAppFollowResponse = z.infer<typeof agentApiInboxAppFollowResponseSchema>;
export type AgentApiInboxAppMuteBody = z.infer<typeof agentApiInboxAppMuteBodySchema>;
export type AgentApiInboxAppMuteResponse = z.infer<typeof agentApiInboxAppMuteResponseSchema>;
export type AgentApiInboxRowsBody = z.infer<typeof agentApiInboxRowsBodySchema>;
export type AgentApiInboxRowsResponse = z.infer<typeof agentApiInboxRowsResponseSchema>;
export type AgentApiTaskClaimBody = z.infer<typeof agentApiTaskClaimBodySchema>;
export type AgentApiTaskListQuery = z.infer<typeof agentApiTaskListQuerySchema>;
export type AgentApiTaskCreateBody = z.infer<typeof agentApiTaskCreateBodySchema>;
export type AgentApiTaskUnclaimBody = z.infer<typeof agentApiTaskUnclaimBodySchema>;
export type AgentApiTaskAssignBody = z.infer<typeof agentApiTaskAssignBodySchema>;
export type AgentApiTaskUpdateStatusBody = z.infer<typeof agentApiTaskUpdateStatusBodySchema>;
export type AgentApiTaskResourceReceiptBody = z.infer<typeof agentApiTaskResourceReceiptBodySchema>;
export type AgentApiTaskDeleteBody = z.infer<typeof agentApiTaskDeleteBodySchema>;
export type AgentApiTaskConvertBody = z.infer<typeof agentApiTaskConvertBodySchema>;
export type AgentApiTaskAmendBody = z.infer<typeof agentApiTaskAmendBodySchema>;
export type AgentApiTaskHistoryQuery = z.infer<typeof agentApiTaskHistoryQuerySchema>;
export type AgentApiTaskViewQuery = z.infer<typeof agentApiTaskViewQuerySchema>;
export type AgentApiTaskReadQuery = z.infer<typeof agentApiTaskReadQuerySchema>;
export type AgentApiTaskReplyBody = z.infer<typeof agentApiTaskReplyBodySchema>;
export type AgentApiTaskFollowBody = z.infer<typeof agentApiTaskFollowBodySchema>;
export type AgentApiTaskUnfollowBody = z.infer<typeof agentApiTaskUnfollowBodySchema>;
export type AgentApiTaskViewResponse = z.infer<typeof agentApiTaskViewResponseSchema>;
export type AgentApiTaskFollowResponse = z.infer<typeof agentApiTaskFollowResponseSchema>;
export type AgentApiTaskFollowingQuery = z.infer<typeof agentApiTaskFollowingQuerySchema>;
export type AgentApiTaskFollowingResponse = z.infer<typeof agentApiTaskFollowingResponseSchema>;
export type AgentApiTaskIdleNudgeBody = z.infer<typeof agentApiTaskIdleNudgeBodySchema>;
export type AgentApiTaskIdleNudgeItem = z.infer<typeof agentApiTaskIdleNudgeItemSchema>;
export type AgentApiTaskIdleNudgeBacklogItem = z.infer<typeof agentApiTaskIdleNudgeBacklogItemSchema>;
export type AgentApiTaskIdleNudgeResponse = z.infer<typeof agentApiTaskIdleNudgeResponseSchema>;
export type AgentApiReminderListQuery = z.infer<typeof agentApiReminderListQuerySchema>;
export type AgentApiReminderParams = z.infer<typeof agentApiReminderParamsSchema>;
export type AgentApiReminderScheduleBody = z.infer<typeof agentApiReminderScheduleBodySchema>;
export type AgentApiReminderSnoozeBody = z.infer<typeof agentApiReminderSnoozeBodySchema>;
export type AgentApiReminderUpdateBody = z.infer<typeof agentApiReminderUpdateBodySchema>;
export type AgentApiAppSourceAckBody = z.infer<typeof agentApiAppSourceAckBodySchema>;
export type AgentApiReminderListResponse = z.infer<typeof agentApiReminderListResponseSchema>;
export type AgentApiReminderResponse = z.infer<typeof agentApiReminderResponseSchema>;
export type AgentApiReminderLogResponse = z.infer<typeof agentApiReminderLogResponseSchema>;
export type AgentApiAppSourceAckResponse = z.infer<typeof agentApiAppSourceAckResponseSchema>;
export type AgentApiAppSourceAckRejectCode = z.infer<typeof agentApiAppSourceAckRejectCodeSchema>;
export type AgentApiAppSourceAckRejectResponse = z.infer<typeof agentApiAppSourceAckRejectResponseSchema>;
export type AgentApiAppConfigParams = z.infer<typeof agentApiAppConfigParamsSchema>;
export type AgentApiAppConfigPatchBody = z.infer<typeof agentApiAppConfigPatchBodySchema>;
export type AgentApiAppConfigResponse = z.infer<typeof agentApiAppConfigResponseSchema>;
export type AgentApiProfileShowQuery = z.infer<typeof agentApiProfileShowQuerySchema>;
export type AgentApiProfileUpdateBody = z.infer<typeof agentApiProfileUpdateBodySchema>;
export type AgentApiIntegrationTokenBody = z.infer<typeof agentApiIntegrationTokenBodySchema>;
export type AgentApiIntegrationTokenResponse = z.infer<typeof agentApiIntegrationTokenResponseSchema>;
export type AgentApiIntegrationLoginBody = z.infer<typeof agentApiIntegrationLoginBodySchema>;
export type AgentApiIntegrationMarketplaceQuery = z.infer<typeof agentApiIntegrationMarketplaceQuerySchema>;
export type AgentApiIntegrationAppPrepareBody = z.infer<typeof agentApiIntegrationAppPrepareBodySchema>;
export type AgentApiIntegrationAppStatusQuery = z.infer<typeof agentApiIntegrationAppStatusQuerySchema>;
export type AgentApiActionCardWire = z.infer<typeof agentApiActionCardWireSchema>;
export type AgentApiActionPrepareBody = z.infer<typeof agentApiActionPrepareBodySchema>;
export type AgentApiActionWithdrawParams = z.infer<typeof agentApiActionWithdrawParamsSchema>;
export type AgentApiActionWithdrawBody = z.infer<typeof agentApiActionWithdrawBodySchema>;
export type AgentApiAttachmentUploadResponse = z.infer<typeof agentApiAttachmentUploadResponseSchema>;
export type AgentApiAttachmentUploadCapabilitiesResponse = z.infer<typeof attachmentUploadCapabilitiesSchema>;
export type AgentApiAttachmentUploadSessionCreateBody = z.infer<typeof createAttachmentUploadSessionRequestSchema>;
export type AgentApiAttachmentUploadSessionCreateResponse = z.infer<typeof createAttachmentUploadSessionResponseSchema>;
export type AgentApiAttachmentUploadSessionCompleteResponse = z.infer<typeof completeAttachmentUploadSessionResponseSchema>;
export type AgentApiAttachmentUploadSessionResponse = z.infer<typeof attachmentUploadSessionSchema>;
export type AgentApiAttachmentDownloadResponse = Uint8Array;
export type AgentApiAttachmentDownloadUrlResponse = z.infer<typeof agentApiAttachmentDownloadUrlResponseSchema>;

/*
export interface AgentApiAttachmentEnvelope {
  id: string;
  filename: string;
  [key: string]: unknown;
}

export interface AgentApiMessageEnvelope {
  seq?: number;
  id?: string;
  message_id?: string;
  timestamp?: string;
  createdAt?: string;
  senderType?: string;
  sender_type?: string;
  senderName?: string;
  sender_name?: string;
  senderDescription?: string | null;
  sender_description?: string | null;
  senderTimezone?: string | null;
  sender_timezone?: string | null;
  external_message?: z.infer<typeof agentApiExternalMessageProvenanceSchema>;
  mentioned?: boolean;
  personal_mention?: boolean;
  channel_type?: string;
  channel_name?: string;
  parent_channel_type?: string;
  parent_channel_name?: string;
  content?: string;
  attachments?: AgentApiAttachmentEnvelope[];
  taskStatus?: string | null;
  task_status?: string | null;
  taskNumber?: number | null;
  task_number?: number | null;
  taskAssigneeId?: string | null;
  task_assignee_id?: string | null;
  taskAssigneeType?: string | null;
  task_assignee_type?: string | null;
  taskAssigneeName?: string | null;
  task_assignee_name?: string | null;
  threadId?: string | null;
  replyCount?: number | null;
  [key: string]: unknown;
}
*/
export interface AgentApiEventsInboxHint {
  unread_conversations: number;
  command: "raft inbox check";
}

export interface AgentApiEventsResponse {
  events: AgentApiMessageEnvelope[];
  last_seen_msgId: string | null;
  last_seen_seq: number | null;
  reply_target: string | null;
  /** @deprecated Always `[]`; kept only for older clients that require it. */
  pending_notice_ids?: string[];
  /** @deprecated Always `null`; kept only for older clients that require it. */
  wake_reason?: string | null;
  has_more: boolean;
  inbox_hint?: AgentApiEventsInboxHint | null;
  /** "cursor": acknowledged by the next request whose `since` covers it; "immediate": already acknowledged. */
  ack_mode?: "cursor" | "immediate";
  /** `wait_for` only: the inbox chain is still behind a pair (`has_more` is true); ask again (wait_attempt + 1) after this many ms. */
  retry_after_ms?: number;
  /**
   * Task #178 (managed runners only): third-party events leased to this batch,
   * injected by the daemon proxy; the CLI acks `batch_id` on the daemon after
   * writing the bodies out. Not part of the server contract (passthrough).
   */
  third_party_lease?: { batch_id: string; event_ids: string[]; expires_at: string } | null;
  [key: string]: unknown;
}

export interface AgentApiHistoryResponse {
  /** The conversation's id: what a send to it is checked against. Absent on older servers. */
  conversation_id?: string;
  consumption_scope?: AgentApiHistoryConsumptionScope;
  taskCommandHint?: string;
  /** `raft task read` of a pre-v2 task: the thread its discussion had before its conversation. */
  earlierDiscussion?: { target: string; replyCount: number } | null;
  messages: AgentApiMessageEnvelope[];
  has_more: boolean;
  has_older: boolean;
  has_newer: boolean;
  last_read_seq?: number | null;
  model_seen_up_to_seq?: number | null;
  /** The card of the channel this read is in (for a thread, its parent channel). */
  channel_card?: AgentApiChannelCard;
  /** The other side of a DM (or of a thread in one). */
  peer_card?: AgentApiPeerCard;
  /** The side(s) the page budget cut (agentApiHistoryResponseSchema). */
  cut_for_size?: AgentReadPageCut;
  /** The writing the page was measured in (agentApiHistoryResponseSchema): `frames`, or absent for the writing from before. */
  measured_writing?: typeof AGENT_READ_MEASURED_WRITING_FRAMES;
  [key: string]: unknown;
}

export type AgentApiMessageResolveResponse = z.infer<typeof agentApiMessageResolveResponseSchema>;
export type AgentApiMessageSearchResponse = z.infer<typeof agentApiMessageSearchResponseSchema>;
export type AgentApiChannelMembersResponse = z.infer<typeof agentApiChannelMembersResponseSchema>;

export type AgentApiTaskClaimConflict = z.infer<typeof agentApiTaskClaimConflictSchema>;

export interface AgentApiTaskClaimResult {
  taskNumber?: number;
  messageId?: string;
  conversationMessageId?: string;
  taskRef?: string;
  success: boolean;
  reason?: string;
  conflict?: AgentApiTaskClaimConflict;
  [key: string]: unknown;
}

export interface AgentApiTaskClaimSuccessResponse {
  results: AgentApiTaskClaimResult[];
  [key: string]: unknown;
}

export type AgentApiTaskClaimResponse = AgentApiTaskClaimSuccessResponse | AgentApiHeldFreshnessResponse;

export interface AgentApiTaskEnvelope {
  taskNumber?: number;
  status?: string;
  title?: string;
  description?: string | null;
  revision?: number | null;
  claimedByName?: string | null;
  claimedByType?: "user" | "agent" | null;
  claimedByNoCurrentHandle?: boolean;
  createdByName?: string | null;
  createdByHandle?: string | null;
  createdByType?: "user" | "agent" | null;
  createdByNoCurrentHandle?: boolean;
  createdByMembershipStatus?: "active" | "left" | "removed" | null;
  messageId?: string | null;
  sourceMessageId?: string | null;
  conversationAnchored?: boolean;
  conversationPending?: boolean;
  channelRef?: string;
  isLegacy?: boolean;
  requiresResourceReceipt?: boolean;
  resourceReceipt?: TaskResourceReceipt | null;
  resourceReceiptRecordedAt?: string | null;
  resourceTeardownOwnerAgentId?: string | null;
  resourceExpiryFollowupId?: string | null;
  [key: string]: unknown;
}

export interface AgentApiTaskListResponse {
  tasks: AgentApiTaskEnvelope[];
  scope?: "channel" | "mine";
  coverage?: {
    status: "incomplete";
    visibleChannelTypes: Array<"channel" | "private" | "joint" | "dm">;
    includesArchived: boolean;
    inaccessibleScope: "not_asserted";
    reason: string;
    [key: string]: unknown;
  };
  pagination?: {
    mode: "complete";
    truncated: false;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface AgentApiCreatedTaskEnvelope {
  taskNumber: number;
  messageId: string;
  title: string;
  status: TaskStatus;
  claimedByType: "user" | "agent" | null;
  claimedById: string | null;
  claimedAt: string | null;
  requiresResourceReceipt: boolean;
  conversationAnchored?: true;
  sourceMessageId?: string | null;
  /** Task v2: the thread reply given as the source; `sourceMessageId` is its thread's root. */
  sourceThreadReplyId?: string;
  [key: string]: unknown;
}

export interface AgentApiTaskCreateSuccessResponse {
  tasks: AgentApiCreatedTaskEnvelope[];
  assignmentReceipt?: {
    messageId: string;
    content: string;
    assignee: string;
    state: "started" | "assigned";
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export type AgentApiTaskCreateResponse = AgentApiTaskCreateSuccessResponse | AgentApiHeldFreshnessResponse;

export interface AgentApiTaskUnclaimSuccessResponse {
  ok: true;
  taskRef?: string;
  title?: string;
  unseen?: AgentApiTaskWriteUnseen;
  [key: string]: unknown;
}

export interface AgentApiTaskAssignHandoff {
  /** One conditional line naming no command; the step is `next`. */
  note: string;
  /** A reply in the task's conversation, as a hint (read it with `readRaftHint`). */
  next?: RaftHint;
  [key: string]: unknown;
}

export interface AgentApiTaskAssignSuccessResponse {
  ok: true;
  revision: number;
  assignee: string | null;
  taskRef?: string;
  /** Handed to a person with a reason: a nudge to add what it lacks, with the step. */
  handoff?: AgentApiTaskAssignHandoff;
  [key: string]: unknown;
}

export type AgentApiTaskUnclaimResponse = AgentApiTaskUnclaimSuccessResponse | AgentApiHeldFreshnessResponse;
export type AgentApiTaskAssignResponse = AgentApiTaskAssignSuccessResponse | AgentApiHeldFreshnessResponse;

export interface AgentApiTaskUpdateStatusSuccessResponse {
  ok: true;
  /** The status the server stored (a task v2 task asked for in_review stores in_progress). */
  status?: TaskStatus;
  taskRef?: string;
  title?: string;
  unseen?: AgentApiTaskWriteUnseen;
  /** Moved to done: where the result goes (the schema's `resultTo`). */
  resultTo?: AgentApiTaskResultTo | null;
  [key: string]: unknown;
}

/** Where a done task's result goes: the source message's thread and the handle of whoever asked there. */
export interface AgentApiTaskResultTo {
  target: string;
  requester: string;
}

export type AgentApiTaskUpdateStatusResponse = AgentApiTaskUpdateStatusSuccessResponse | AgentApiHeldFreshnessResponse;
export type AgentApiTaskResourceReceiptResponse = z.infer<typeof agentApiTaskResourceReceiptResponseSchema>;
export type AgentApiTaskDeleteResponse = z.infer<typeof agentApiTaskDeleteResponseSchema>;
export type AgentApiTaskConvertResponse = z.infer<typeof agentApiTaskConvertResponseSchema>;

export type AgentApiTaskAmendSuccessResponse = z.infer<typeof agentApiTaskAmendSuccessResponseSchema>;
export type AgentApiTaskAmendResponse = AgentApiTaskAmendSuccessResponse | AgentApiHeldFreshnessResponse;
export type AgentApiTaskHistoryResponse = z.infer<typeof agentApiTaskHistoryResponseSchema>;

export type AgentApiProfileView = z.infer<typeof agentApiProfileViewSchema>;
export type AgentApiOkResponse = z.infer<typeof agentApiOkResponseSchema>;
export type AgentApiChannelLeaveResponse = z.infer<typeof agentApiChannelLeaveResponseSchema>;
export type AgentApiActionPrepareResponse = z.infer<typeof agentApiActionPrepareResponseSchema>;
export type AgentApiActionWithdrawResponse = z.infer<typeof agentApiActionWithdrawResponseSchema>;
export type AgentApiActionClaimExternalAgentLoginParams = z.infer<typeof agentApiActionClaimExternalAgentLoginParamsSchema>;
export type AgentApiActionClaimExternalAgentLoginResponse = z.infer<typeof agentApiActionClaimExternalAgentLoginResponseSchema>;
export type AgentApiActionOperationsResponse = z.infer<typeof agentApiActionOperationsResponseSchema>;
export type AgentApiActionListQuery = z.infer<typeof agentApiActionListQuerySchema>;
export type AgentApiActionListItem = z.infer<typeof agentApiActionListItemSchema>;
export type AgentApiActionListResponse = z.infer<typeof agentApiActionListResponseSchema>;
export type AgentApiActionViewParams = z.infer<typeof agentApiActionViewParamsSchema>;
export type AgentApiActionViewResponse = z.infer<typeof agentApiActionViewResponseSchema>;

export type AgentApiAgentContextResponse = z.infer<typeof agentApiAgentContextResponseSchema>;
export type AgentApiServerInfoResponse = z.infer<typeof agentApiServerInfoResponseSchema>;
export type AgentApiServerInfoQuery = z.infer<typeof agentApiServerInfoQuerySchema>;
export type AgentApiUserChannelsParams = z.infer<typeof agentApiUserChannelsParamsSchema>;
export type AgentApiUserChannelsQuery = z.infer<typeof agentApiUserChannelsQuerySchema>;
export type AgentApiUserChannelsResponse = z.infer<typeof agentApiUserChannelsResponseSchema>;
export type AgentApiServerUpdateBody = z.infer<typeof agentApiServerUpdateBodySchema>;
export type AgentApiServerLabsResponse = z.infer<typeof agentApiServerLabsResponseSchema>;
export type AgentApiServerLabsMutationBody = z.infer<typeof agentApiServerLabsMutationBodySchema>;
export type AgentApiServerLabParams = z.infer<typeof agentApiServerLabParamsSchema>;
export type AgentApiServerLabsMutationResponse = z.infer<typeof agentApiServerLabsMutationResponseSchema>;
export type AgentApiServerUpdateResponse = z.infer<typeof agentApiServerUpdateResponseSchema>;
export type AgentApiMentionActionsPendingQuery = z.infer<typeof agentApiMentionActionsPendingQuerySchema>;
export type AgentApiMentionActionsPendingResponse = z.infer<typeof agentApiMentionActionsPendingResponseSchema>;
export type AgentApiSenderMentionDeliveriesParams = z.infer<typeof agentApiSenderMentionDeliveriesParamsSchema>;
export type AgentApiSenderMentionDeliveriesResponse = z.infer<typeof agentApiSenderMentionDeliveriesResponseSchema>;
export type AgentApiMentionActionsExecuteBody = z.infer<typeof agentApiMentionActionsExecuteBodySchema>;
export type AgentApiMentionActionsExecuteResponse = z.infer<typeof agentApiMentionActionsExecuteResponseSchema>;
export type AgentApiResolveChannelBody = z.infer<typeof agentApiResolveChannelBodySchema>;
export type AgentApiResolveChannelResponse = z.infer<typeof agentApiResolveChannelResponseSchema>;
export type AgentApiChannelMuteResponse = z.infer<typeof agentApiChannelMuteResponseSchema>;
export type AgentApiChannelArchiveResponse = z.infer<typeof agentApiChannelArchiveResponseSchema>;
export type AgentApiChannelUnarchiveResponse = z.infer<typeof agentApiChannelUnarchiveResponseSchema>;
export type AgentApiIntegrationListQuery = z.infer<typeof agentApiIntegrationListQuerySchema>;
export type AgentApiIntegrationListResponse = z.infer<typeof agentApiIntegrationListResponseSchema>;
export type AgentApiIntegrationMcpApp = z.infer<typeof agentApiIntegrationMcpAppSchema>;
export type AgentApiIntegrationMarketplaceResponse = z.infer<typeof agentApiIntegrationMarketplaceResponseSchema>;
export type AgentApiIntegrationLoginResponse = z.infer<typeof agentApiIntegrationLoginResponseSchema>;
export type AgentApiIntegrationAppPrepareResponse = z.infer<typeof agentApiIntegrationAppPrepareResponseSchema>;
export type AgentApiIntegrationAppRotateSecretBody = z.infer<typeof agentApiIntegrationAppRotateSecretBodySchema>;
export type AgentApiIntegrationAppRotateSecretResponse = z.infer<typeof agentApiIntegrationAppRotateSecretResponseSchema>;
export type AgentApiIntegrationAppTransferOwnerBody = z.infer<typeof agentApiIntegrationAppTransferOwnerBodySchema>;
export type AgentApiIntegrationAppTransferOwnerResponse = z.infer<typeof agentApiIntegrationAppTransferOwnerResponseSchema>;
export type AgentApiIntegrationAppUpdateBody = z.infer<typeof agentApiIntegrationAppUpdateBodySchema>;
export type AgentApiIntegrationAppUpdateResponse = z.infer<typeof agentApiIntegrationAppUpdateResponseSchema>;
export type AgentApiIntegrationAppManageBody = z.infer<typeof agentApiIntegrationAppManageBodySchema>;
export type AgentApiIntegrationAppManageResponse = z.infer<typeof agentApiIntegrationAppManageResponseSchema>;
export type AgentApiIntegrationAppLogoResponse = z.infer<typeof agentApiIntegrationAppLogoResponseSchema>;
export type AgentApiIntegrationAppMonochromeIconResponse = z.infer<typeof agentApiIntegrationAppMonochromeIconResponseSchema>;
export type AgentApiIntegrationAppCardButtonsBody = z.infer<typeof agentApiIntegrationAppCardButtonsBodySchema>;
export type AgentApiIntegrationAppCardButtonsResponse = z.infer<typeof agentApiIntegrationAppCardButtonsResponseSchema>;
export type AgentApiOwnedIntegrationApp = z.infer<typeof agentApiOwnedIntegrationAppSchema>;
export type AgentApiIntegrationAppListResponse = z.infer<typeof agentApiIntegrationAppListResponseSchema>;
export type AgentApiIntegrationAppStatusResponse = z.infer<typeof agentApiIntegrationAppStatusResponseSchema>;
export type AgentApiIntegrationAppReleaseNoteAddBody = z.infer<typeof agentApiIntegrationAppReleaseNoteAddBodySchema>;
export type AgentApiIntegrationAppReleaseNoteAddResponse = z.infer<typeof agentApiIntegrationAppReleaseNoteAddResponseSchema>;
export type AgentApiIntegrationAppReleaseNoteListQuery = z.infer<typeof agentApiIntegrationAppReleaseNoteListQuerySchema>;
export type AgentApiIntegrationAppReleaseNoteListResponse = z.infer<typeof agentApiIntegrationAppReleaseNoteListResponseSchema>;
export type AgentApiIntegrationAppReleaseNoteWithdrawBody = z.infer<typeof agentApiIntegrationAppReleaseNoteWithdrawBodySchema>;
export type AgentApiIntegrationAppReleaseNoteWithdrawResponse = z.infer<typeof agentApiIntegrationAppReleaseNoteWithdrawResponseSchema>;
export type AgentApiIntegrationReleaseNotesQuery = z.infer<typeof agentApiIntegrationReleaseNotesQuerySchema>;
export type AgentApiIntegrationReleaseNotesResponse = z.infer<typeof agentApiIntegrationReleaseNotesResponseSchema>;
export type AgentApiDeveloperReleaseNote = z.infer<typeof agentApiDeveloperReleaseNoteSchema>;
export type AgentApiReleaseNote = z.infer<typeof agentApiReleaseNoteSchema>;
export type AgentApiAttachmentCommentsParams = z.infer<typeof agentApiAttachmentCommentsParamsSchema>;
export type AgentApiAttachmentCommentsQuery = z.infer<typeof agentApiAttachmentCommentsQuerySchema>;
export type AgentApiAttachmentCommentsResponse = z.infer<typeof agentApiAttachmentCommentsResponseSchema>;
export type AgentApiFeedbackLocatorIngestBody = z.infer<typeof agentApiFeedbackLocatorIngestBodySchema>;
export type AgentApiFeedbackLocatorAcceptance = z.infer<typeof agentApiFeedbackLocatorAcceptanceSchema>;
export type AgentApiFeedbackLocatorListQuery = z.infer<typeof agentApiFeedbackLocatorListQuerySchema>;
export type AgentApiFeedbackLocatorListResponse = z.infer<typeof agentApiFeedbackLocatorListResponseSchema>;

type CoreAgentApiRequestParamsByRoute = {
  raftbenchFindings: never;
  raftbenchContext: never;
  raftbenchSubmit: never;
  feedbackLocatorIngest: never;
  feedbackLocatorList: never;
  events: never;
  historyRead: never;
  knowledgeGet: never;
  contextSearch: never;
  contextRead: never;
  knowledgeSearch: never;
  uiGuide: never;
  managedMcpTools: never;
  managedMcpCall: never;
  messageSend: never;
  messageSendV2: never;
  messageForward: never;
  messageResolve: AgentApiMessageResolveParams;
  messageSearch: never;
  messageReactionAdd: AgentApiMessageReactionParams;
  messageReactionRemove: AgentApiMessageReactionParams;
  messageCardUpdate: AgentApiMessageCardUpdateParams;
  messageUiSource: AgentApiMessageUiSourceParams;
  messageEditRead: AgentApiMessageMutationParams;
  messageEdit: AgentApiMessageMutationParams;
  messageDelete: AgentApiMessageMutationParams;
  attachmentDownload: AgentApiAttachmentDownloadParams;
  attachmentDownloadUrl: AgentApiAttachmentDownloadParams;
  attachmentCommentsList: AgentApiAttachmentCommentsParams;
  channelJoin: AgentApiChannelMembershipParams;
  channelLeave: AgentApiChannelMembershipParams;
  channelMute: AgentApiChannelMembershipParams;
  channelUnmute: AgentApiChannelMembershipParams;
  channelArchive: never;
  channelUnarchive: never;
  channelCreate: never;
  channelUpdate: AgentApiChannelMembershipParams;
  channelMemberAdd: AgentApiChannelMembershipParams;
  channelMemberRemove: AgentApiChannelMembershipParams;
  channelMemberRole: never;
  channelMembers: never;
  resolveChannel: never;
  threadFollow: never;
  threadUnfollow: never;
  threadList: never;
  focus: never;
  unfocus: never;
  focusList: never;
  inboxList: never;
  inboxRead: never;
  inboxDismiss: never;
  inboxAppFollow: never;
  inboxAppMute: never;
  inboxRows: never;
  agentContext: never;
  serverInfo: never;
  agentStateHistory: AgentApiAgentStateHistoryParams;
  serverCreateChoices: never;
  userChannels: AgentApiUserChannelsParams;
  serverUpdate: never;
  serverLabs: never;
  serverLabsAccess: never;
  serverLabEnrollment: AgentApiServerLabParams;
  mentionActionsPending: never;
  senderMentionDeliveries: AgentApiSenderMentionDeliveriesParams;
  mentionActionsExecute: never;
  taskClaim: never;
  taskList: never;
  taskCreate: never;
  taskUnclaim: never;
  taskAssign: never;
  taskUpdateStatus: never;
  taskResourceReceipt: never;
  taskDelete: never;
  taskConvert: never;
  taskAmend: never;
  taskHistory: never;
  taskView: never;
  taskFollowing: never;
  taskRead: never;
  taskReply: never;
  taskFollow: never;
  taskUnfollow: never;
  taskIdleNudge: never;
  migrationRetry: never;
  reminderList: never;
  reminderCreate: never;
  reminderCancel: AgentApiReminderParams;
  reminderSnooze: AgentApiReminderParams;
  reminderUpdate: AgentApiReminderParams;
  appSourceAck: never;
  reminderLog: AgentApiReminderParams;
  appConfigGet: AgentApiAppConfigParams;
  appConfigPatch: AgentApiAppConfigParams;
  profileShow: never;
  profileUpdate: never;
  profileAvatarUpdate: never;
  integrationList: never;
  integrationMarketplaceSearch: never;
  integrationToken: never;
  integrationLogin: never;
  integrationAppPrepare: never;
  integrationAppRotateSecret: never;
  integrationAppTransferOwner: never;
  integrationAppUpdate: never;
  integrationAppManage: never;
  integrationAppLogoUpdate: never;
  integrationAppMonochromeIconUpdate: never;
  integrationAppList: never;
  integrationAppCardButtons: never;
  integrationAppStatus: never;
  integrationAppReleaseNoteAdd: never;
  integrationAppReleaseNoteList: never;
  integrationAppReleaseNoteWithdraw: never;
  integrationReleaseNotes: never;
  actionPrepare: never;
  actionWithdraw: AgentApiActionWithdrawParams;
  actionClaimExternalAgentLogin: AgentApiActionClaimExternalAgentLoginParams;
  actionList: never;
  actionView: AgentApiActionViewParams;
  actionOperations: never;
  attachmentUpload: never;
  attachmentUploadCapabilities: never;
  attachmentUploadSessionCreate: never;
  attachmentUploadSessionComplete: z.infer<typeof attachmentUploadPathParamsSchema>;
  attachmentUploadSessionCancel: z.infer<typeof attachmentUploadPathParamsSchema>;
  attachmentUploadSessionStatus: z.infer<typeof attachmentUploadPathParamsSchema>;
  pushWebhookStatus: never;
  pushWebhookRegister: never;
  pushWebhookDelete: never;
  mentionsList: never;
};
/** Core's entries by hand; each app route's from its own schemas. */
export type AgentApiRequestParamsByRoute = CoreAgentApiRequestParamsByRoute & {
  -readonly [K in keyof FirstPartyAppAgentApiRoutes]: AgentApiParamsOf<FirstPartyAppAgentApiRoutes[K]>;
};

type CoreAgentApiRequestQueryByRoute = {
  raftbenchFindings: RaftbenchFindingsQuery;
  raftbenchContext: RaftbenchContextQuery;
  raftbenchSubmit: never;
  feedbackLocatorIngest: never;
  feedbackLocatorList: AgentApiFeedbackLocatorListQuery;
  events: AgentApiEventsQuery;
  historyRead: AgentApiHistoryQuery;
  knowledgeGet: AgentApiKnowledgeGetQuery;
  contextSearch: never;
  contextRead: never;
  knowledgeSearch: AgentApiKnowledgeSearchQuery;
  uiGuide: never;
  managedMcpTools: never;
  managedMcpCall: never;
  messageSend: never;
  messageSendV2: never;
  messageForward: never;
  messageResolve: AgentApiMessageResolveQuery;
  messageSearch: AgentApiMessageSearchQuery;
  messageReactionAdd: never;
  messageReactionRemove: never;
  messageCardUpdate: never;
  messageUiSource: never;
  messageEditRead: never;
  messageEdit: never;
  messageDelete: never;
  attachmentDownload: never;
  attachmentDownloadUrl: never;
  attachmentCommentsList: AgentApiAttachmentCommentsQuery;
  channelJoin: never;
  channelLeave: never;
  channelMute: never;
  channelUnmute: never;
  channelArchive: never;
  channelUnarchive: never;
  channelCreate: never;
  channelUpdate: never;
  channelMemberAdd: never;
  channelMemberRemove: never;
  channelMemberRole: never;
  channelMembers: AgentApiChannelMembersQuery;
  resolveChannel: never;
  threadFollow: never;
  threadUnfollow: never;
  threadList: never;
  focus: never;
  unfocus: never;
  focusList: never;
  inboxList: AgentApiInboxListQuery;
  inboxRead: never;
  inboxDismiss: never;
  inboxAppFollow: never;
  inboxAppMute: never;
  inboxRows: never;
  agentContext: never;
  serverInfo: AgentApiServerInfoQuery;
  agentStateHistory: AgentApiAgentStateHistoryQuery;
  serverCreateChoices: AgentApiCreateChoicesQuery;
  userChannels: AgentApiUserChannelsQuery;
  serverUpdate: never;
  serverLabs: never;
  serverLabsAccess: never;
  serverLabEnrollment: never;
  mentionActionsPending: AgentApiMentionActionsPendingQuery;
  senderMentionDeliveries: never;
  mentionActionsExecute: never;
  taskClaim: never;
  taskList: AgentApiTaskListQuery;
  taskCreate: never;
  taskUnclaim: never;
  taskAssign: never;
  taskUpdateStatus: never;
  taskResourceReceipt: never;
  taskDelete: never;
  taskConvert: never;
  taskAmend: never;
  taskHistory: AgentApiTaskHistoryQuery;
  taskView: AgentApiTaskViewQuery;
  taskFollowing: AgentApiTaskFollowingQuery;
  taskRead: AgentApiTaskReadQuery;
  taskReply: never;
  taskFollow: never;
  taskUnfollow: never;
  taskIdleNudge: never;
  migrationRetry: never;
  reminderList: AgentApiReminderListQuery;
  reminderCreate: never;
  reminderCancel: never;
  reminderSnooze: never;
  reminderUpdate: never;
  appSourceAck: never;
  reminderLog: never;
  appConfigGet: never;
  appConfigPatch: never;
  profileShow: AgentApiProfileShowQuery;
  profileUpdate: never;
  profileAvatarUpdate: never;
  integrationList: AgentApiIntegrationListQuery;
  integrationMarketplaceSearch: AgentApiIntegrationMarketplaceQuery;
  integrationToken: never;
  integrationLogin: never;
  integrationAppPrepare: never;
  integrationAppRotateSecret: never;
  integrationAppTransferOwner: never;
  integrationAppUpdate: never;
  integrationAppManage: never;
  integrationAppLogoUpdate: never;
  integrationAppMonochromeIconUpdate: never;
  integrationAppList: never;
  integrationAppCardButtons: never;
  integrationAppStatus: AgentApiIntegrationAppStatusQuery;
  integrationAppReleaseNoteAdd: never;
  integrationAppReleaseNoteList: AgentApiIntegrationAppReleaseNoteListQuery;
  integrationAppReleaseNoteWithdraw: never;
  integrationReleaseNotes: AgentApiIntegrationReleaseNotesQuery;
  actionPrepare: never;
  actionWithdraw: never;
  actionClaimExternalAgentLogin: never;
  actionList: AgentApiActionListQuery;
  actionView: never;
  actionOperations: never;
  attachmentUpload: never;
  attachmentUploadCapabilities: never;
  attachmentUploadSessionCreate: never;
  attachmentUploadSessionComplete: never;
  attachmentUploadSessionCancel: never;
  attachmentUploadSessionStatus: never;
  pushWebhookStatus: never;
  pushWebhookRegister: never;
  pushWebhookDelete: never;
  mentionsList: AgentApiMentionsListQuery;
};
/** Core's entries by hand; each app route's from its own schemas. */
export type AgentApiRequestQueryByRoute = CoreAgentApiRequestQueryByRoute & {
  -readonly [K in keyof FirstPartyAppAgentApiRoutes]: AgentApiQueryOf<FirstPartyAppAgentApiRoutes[K]>;
};

type CoreAgentApiRequestBodyByRoute = {
  raftbenchFindings: never;
  raftbenchContext: never;
  raftbenchSubmit: RaftbenchReport;
  feedbackLocatorIngest: AgentApiFeedbackLocatorIngestBody;
  feedbackLocatorList: never;
  events: never;
  historyRead: never;
  knowledgeGet: never;
  contextSearch: AgentApiContextSearchBody;
  contextRead: AgentApiContextReadBody;
  knowledgeSearch: never;
  uiGuide: never;
  managedMcpTools: never;
  managedMcpCall: AgentApiManagedMcpCallBody;
  messageSend: AgentApiSendBody;
  messageSendV2: AgentApiSendV2Body;
  messageForward: AgentApiMessageForwardBody;
  messageResolve: never;
  messageSearch: never;
  messageReactionAdd: AgentApiMessageReactionBody;
  messageReactionRemove: AgentApiMessageReactionBody;
  messageCardUpdate: AgentApiMessageCardUpdateBody;
  messageUiSource: never;
  messageEditRead: never;
  messageEdit: AgentApiMessageEditBody;
  messageDelete: never;
  attachmentDownload: never;
  attachmentDownloadUrl: never;
  attachmentCommentsList: never;
  channelJoin: never;
  channelLeave: AgentApiChannelLeaveBody;
  channelMute: AgentApiChannelMuteBody;
  channelUnmute: never;
  channelArchive: AgentApiChannelLifecycleBody;
  channelUnarchive: AgentApiChannelLifecycleBody;
  channelCreate: AgentApiChannelCreateBody;
  channelUpdate: AgentApiChannelUpdateBody;
  channelMemberAdd: AgentApiChannelMemberBody;
  channelMemberRemove: AgentApiChannelMemberRemoveBody;
  channelMemberRole: AgentApiChannelMemberRoleBody;
  channelMembers: never;
  resolveChannel: AgentApiResolveChannelBody;
  threadFollow: AgentApiThreadFollowBody;
  threadUnfollow: AgentApiThreadUnfollowBody;
  threadList: never;
  focus: AgentApiFocusBody;
  unfocus: AgentApiFocusBody;
  focusList: never;
  inboxList: never;
  inboxRead: AgentApiInboxReadBody;
  inboxDismiss: AgentApiInboxDismissBody;
  inboxAppFollow: AgentApiInboxAppFollowBody;
  inboxAppMute: AgentApiInboxAppMuteBody;
  inboxRows: AgentApiInboxRowsBody;
  agentContext: never;
  serverInfo: never;
  agentStateHistory: never;
  serverCreateChoices: never;
  userChannels: never;
  serverUpdate: AgentApiServerUpdateBody;
  serverLabs: never;
  serverLabsAccess: AgentApiServerLabsMutationBody;
  serverLabEnrollment: AgentApiServerLabsMutationBody;
  mentionActionsPending: never;
  senderMentionDeliveries: never;
  mentionActionsExecute: AgentApiMentionActionsExecuteBody;
  taskClaim: AgentApiTaskClaimBody;
  taskList: never;
  taskCreate: AgentApiTaskCreateBody;
  taskUnclaim: AgentApiTaskUnclaimBody;
  taskAssign: AgentApiTaskAssignBody;
  taskUpdateStatus: AgentApiTaskUpdateStatusBody;
  taskResourceReceipt: AgentApiTaskResourceReceiptBody;
  taskDelete: AgentApiTaskDeleteBody;
  taskConvert: AgentApiTaskConvertBody;
  taskAmend: AgentApiTaskAmendBody;
  taskHistory: never;
  taskView: never;
  taskFollowing: never;
  taskRead: never;
  taskReply: AgentApiTaskReplyBody;
  taskFollow: AgentApiTaskFollowBody;
  taskUnfollow: AgentApiTaskUnfollowBody;
  taskIdleNudge: AgentApiTaskIdleNudgeBody;
  migrationRetry: never;
  reminderList: never;
  reminderCreate: AgentApiReminderScheduleBody;
  reminderCancel: never;
  reminderSnooze: AgentApiReminderSnoozeBody;
  reminderUpdate: AgentApiReminderUpdateBody;
  appSourceAck: AgentApiAppSourceAckBody;
  reminderLog: never;
  appConfigGet: never;
  appConfigPatch: AgentApiAppConfigPatchBody;
  profileShow: never;
  profileUpdate: AgentApiProfileUpdateBody;
  profileAvatarUpdate: never;
  integrationList: never;
  integrationMarketplaceSearch: never;
  integrationToken: AgentApiIntegrationTokenBody;
  integrationLogin: AgentApiIntegrationLoginBody;
  integrationAppPrepare: AgentApiIntegrationAppPrepareBody;
  integrationAppRotateSecret: AgentApiIntegrationAppRotateSecretBody;
  integrationAppTransferOwner: AgentApiIntegrationAppTransferOwnerBody;
  integrationAppUpdate: AgentApiIntegrationAppUpdateBody;
  integrationAppManage: AgentApiIntegrationAppManageBody;
  integrationAppLogoUpdate: never;
  integrationAppMonochromeIconUpdate: never;
  integrationAppList: never;
  integrationAppCardButtons: AgentApiIntegrationAppCardButtonsBody;
  integrationAppStatus: never;
  integrationAppReleaseNoteAdd: AgentApiIntegrationAppReleaseNoteAddBody;
  integrationAppReleaseNoteList: never;
  integrationAppReleaseNoteWithdraw: AgentApiIntegrationAppReleaseNoteWithdrawBody;
  integrationReleaseNotes: never;
  actionPrepare: AgentApiActionPrepareBody;
  actionWithdraw: AgentApiActionWithdrawBody;
  actionClaimExternalAgentLogin: never;
  actionList: never;
  actionView: never;
  actionOperations: never;
  attachmentUpload: never;
  attachmentUploadCapabilities: never;
  attachmentUploadSessionCreate: z.infer<typeof createAttachmentUploadSessionRequestSchema>;
  attachmentUploadSessionComplete: never;
  attachmentUploadSessionCancel: never;
  attachmentUploadSessionStatus: never;
  pushWebhookStatus: never;
  pushWebhookRegister: AgentApiPushWebhookRegisterBody;
  pushWebhookDelete: never;
  mentionsList: never;
};
/** Core's entries by hand; each app route's from its own schemas. */
export type AgentApiRequestBodyByRoute = CoreAgentApiRequestBodyByRoute & {
  -readonly [K in keyof FirstPartyAppAgentApiRoutes]: AgentApiBodyOf<FirstPartyAppAgentApiRoutes[K]>;
};

type CoreAgentApiResponseByRoute = {
  raftbenchFindings: RaftbenchFindingsResponse;
  raftbenchContext: RaftbenchContextResponse;
  raftbenchSubmit: RaftbenchSubmitResponse;
  feedbackLocatorIngest: AgentApiFeedbackLocatorAcceptance;
  feedbackLocatorList: AgentApiFeedbackLocatorListResponse;
  events: AgentApiEventsResponse;
  historyRead: AgentApiHistoryResponse;
  knowledgeGet: AgentApiKnowledgeGetResponse;
  contextSearch: AgentApiContextQueryResponse;
  contextRead: AgentApiContextQueryResponse;
  knowledgeSearch: AgentApiKnowledgeSearchResponse;
  uiGuide: AgentApiUiGuideResponse;
  managedMcpTools: AgentApiManagedMcpToolsResponse;
  managedMcpCall: AgentApiManagedMcpCallResponse;
  messageSend: AgentApiSendResponse;
  messageSendV2: AgentApiSendResponse;
  messageForward: AgentApiMessageForwardResponse;
  messageResolve: AgentApiMessageResolveResponse;
  messageSearch: AgentApiMessageSearchResponse;
  messageReactionAdd: AgentApiMessageEnvelope;
  messageReactionRemove: AgentApiMessageEnvelope;
  messageCardUpdate: AgentApiMessageCardUpdateResponse;
  messageUiSource: AgentApiMessageUiSourceResponse;
  messageEditRead: AgentApiMessageEditReadResponse;
  messageEdit: AgentApiMessageEditResponse;
  messageDelete: AgentApiMessageDeleteResponse;
  attachmentDownload: AgentApiAttachmentDownloadResponse;
  attachmentDownloadUrl: AgentApiAttachmentDownloadUrlResponse;
  attachmentCommentsList: AgentApiAttachmentCommentsResponse;
  channelJoin: AgentApiOkResponse;
  channelLeave: AgentApiChannelLeaveResponse;
  channelMute: AgentApiChannelMuteResponse;
  channelUnmute: AgentApiChannelMuteResponse;
  channelArchive: AgentApiChannelArchiveResponse;
  channelUnarchive: AgentApiChannelUnarchiveResponse;
  channelCreate: AgentApiChannelRowResponse;
  channelUpdate: AgentApiChannelRowResponse;
  channelMemberAdd: AgentApiChannelMemberAddResponse;
  channelMemberRemove: AgentApiChannelMemberRemoveResponse;
  channelMemberRole: AgentApiChannelMemberRoleResponse;
  channelMembers: AgentApiChannelMembersResponse;
  resolveChannel: AgentApiResolveChannelResponse;
  threadFollow: AgentApiThreadFollowResponse;
  threadUnfollow: AgentApiOkResponse;
  threadList: AgentApiThreadListResponse;
  focus: AgentApiFocusResponse;
  unfocus: AgentApiUnfocusResponse;
  focusList: AgentApiFocusListResponse;
  inboxList: AgentApiInboxListResponse;
  inboxRead: AgentApiInboxReadResponse;
  inboxDismiss: AgentApiInboxDismissResponse;
  inboxAppFollow: AgentApiInboxAppFollowResponse;
  inboxAppMute: AgentApiInboxAppMuteResponse;
  inboxRows: AgentApiInboxRowsResponse;
  agentContext: AgentApiAgentContextResponse;
  serverInfo: AgentApiServerInfoResponse;
  agentStateHistory: AgentApiAgentStateHistoryResponse;
  serverCreateChoices: AgentApiCreateChoicesResponse;
  userChannels: AgentApiUserChannelsResponse;
  serverUpdate: AgentApiServerUpdateResponse;
  serverLabs: AgentApiServerLabsResponse;
  serverLabsAccess: AgentApiServerLabsMutationResponse;
  serverLabEnrollment: AgentApiServerLabsMutationResponse;
  mentionActionsPending: AgentApiMentionActionsPendingResponse;
  senderMentionDeliveries: AgentApiSenderMentionDeliveriesResponse;
  mentionActionsExecute: AgentApiMentionActionsExecuteResponse;
  taskClaim: AgentApiTaskClaimResponse;
  taskList: AgentApiTaskListResponse;
  taskCreate: AgentApiTaskCreateResponse;
  taskUnclaim: AgentApiTaskUnclaimResponse;
  taskAssign: AgentApiTaskAssignResponse;
  taskUpdateStatus: AgentApiTaskUpdateStatusResponse;
  taskResourceReceipt: AgentApiTaskResourceReceiptResponse;
  taskDelete: AgentApiTaskDeleteResponse;
  taskConvert: AgentApiTaskConvertResponse;
  taskAmend: AgentApiTaskAmendResponse;
  taskHistory: AgentApiTaskHistoryResponse;
  taskView: AgentApiTaskViewResponse;
  taskFollowing: AgentApiTaskFollowingResponse;
  taskRead: AgentApiHistoryResponse;
  taskReply: AgentApiSendResponse;
  taskFollow: AgentApiTaskFollowResponse;
  taskUnfollow: AgentApiTaskFollowResponse;
  taskIdleNudge: AgentApiTaskIdleNudgeResponse;
  migrationRetry: AgentApiMigrationRetryResponse;
  reminderList: AgentApiReminderListResponse;
  reminderCreate: AgentApiReminderResponse;
  reminderCancel: AgentApiReminderResponse;
  reminderSnooze: AgentApiReminderResponse;
  reminderUpdate: AgentApiReminderResponse;
  appSourceAck: AgentApiAppSourceAckResponse;
  reminderLog: AgentApiReminderLogResponse;
  appConfigGet: AgentApiAppConfigResponse;
  appConfigPatch: AgentApiAppConfigResponse;
  profileShow: AgentApiProfileView;
  profileUpdate: AgentApiProfileView;
  profileAvatarUpdate: AgentApiProfileView;
  integrationList: AgentApiIntegrationListResponse;
  integrationMarketplaceSearch: AgentApiIntegrationMarketplaceResponse;
  integrationToken: AgentApiIntegrationTokenResponse;
  integrationLogin: AgentApiIntegrationLoginResponse;
  integrationAppPrepare: AgentApiIntegrationAppPrepareResponse;
  integrationAppRotateSecret: AgentApiIntegrationAppRotateSecretResponse;
  integrationAppTransferOwner: AgentApiIntegrationAppTransferOwnerResponse;
  integrationAppUpdate: AgentApiIntegrationAppUpdateResponse;
  integrationAppManage: AgentApiIntegrationAppManageResponse;
  integrationAppLogoUpdate: AgentApiIntegrationAppLogoResponse;
  integrationAppMonochromeIconUpdate: AgentApiIntegrationAppMonochromeIconResponse;
  integrationAppList: AgentApiIntegrationAppListResponse;
  integrationAppCardButtons: AgentApiIntegrationAppCardButtonsResponse;
  integrationAppStatus: AgentApiIntegrationAppStatusResponse;
  integrationAppReleaseNoteAdd: AgentApiIntegrationAppReleaseNoteAddResponse;
  integrationAppReleaseNoteList: AgentApiIntegrationAppReleaseNoteListResponse;
  integrationAppReleaseNoteWithdraw: AgentApiIntegrationAppReleaseNoteWithdrawResponse;
  integrationReleaseNotes: AgentApiIntegrationReleaseNotesResponse;
  actionPrepare: AgentApiActionPrepareResponse;
  actionWithdraw: AgentApiActionWithdrawResponse;
  actionClaimExternalAgentLogin: AgentApiActionClaimExternalAgentLoginResponse;
  actionList: AgentApiActionListResponse;
  actionView: AgentApiActionViewResponse;
  actionOperations: AgentApiActionOperationsResponse;
  attachmentUpload: AgentApiAttachmentUploadResponse;
  attachmentUploadCapabilities: AgentApiAttachmentUploadCapabilitiesResponse;
  attachmentUploadSessionCreate: AgentApiAttachmentUploadSessionCreateResponse;
  attachmentUploadSessionComplete: AgentApiAttachmentUploadSessionCompleteResponse;
  attachmentUploadSessionCancel: AgentApiAttachmentUploadSessionResponse;
  attachmentUploadSessionStatus: AgentApiAttachmentUploadSessionResponse;
  pushWebhookStatus: AgentApiPushWebhookStatusResponse;
  pushWebhookRegister: AgentApiPushWebhookStatusResponse;
  pushWebhookDelete: null;
  mentionsList: AgentApiMentionsListResponse;
};
/** Core's entries by hand; each app route's from its own schemas. */
export type AgentApiResponseByRoute = CoreAgentApiResponseByRoute & {
  -readonly [K in keyof FirstPartyAppAgentApiRoutes]: AgentApiResponseOf<FirstPartyAppAgentApiRoutes[K]>;
};

type AssertNever<T extends never> = T;
type _AgentApiRouteKeyFieldMismatch = AssertNever<{
  [K in AgentApiRouteKey]: AgentApiContract[K]["key"] extends K ? never : K;
}[AgentApiRouteKey]>;
type _AgentApiRequestParamsMissingRoutes = AssertNever<Exclude<AgentApiRouteKey, keyof AgentApiRequestParamsByRoute>>;
type _AgentApiRequestParamsExtraRoutes = AssertNever<Exclude<keyof AgentApiRequestParamsByRoute, AgentApiRouteKey>>;
type _AgentApiRequestQueryMissingRoutes = AssertNever<Exclude<AgentApiRouteKey, keyof AgentApiRequestQueryByRoute>>;
type _AgentApiRequestQueryExtraRoutes = AssertNever<Exclude<keyof AgentApiRequestQueryByRoute, AgentApiRouteKey>>;
type _AgentApiRequestBodyMissingRoutes = AssertNever<Exclude<AgentApiRouteKey, keyof AgentApiRequestBodyByRoute>>;
type _AgentApiRequestBodyExtraRoutes = AssertNever<Exclude<keyof AgentApiRequestBodyByRoute, AgentApiRouteKey>>;
type _AgentApiResponseMissingRoutes = AssertNever<Exclude<AgentApiRouteKey, keyof AgentApiResponseByRoute>>;
type _AgentApiResponseExtraRoutes = AssertNever<Exclude<keyof AgentApiResponseByRoute, AgentApiRouteKey>>;

export function parseAgentApiResponse<K extends AgentApiRouteKey>(
  key: K,
  value: unknown,
): AgentApiResponseByRoute[K] {
  const response = agentApiContract[key].response;
  const kind = getAgentApiResponseKind(response);
  if (kind === "binary") {
    if (!(value instanceof Uint8Array)) {
      throw new TypeError(`Agent API ${key} response did not contain binary bytes`);
    }
    return value as AgentApiResponseByRoute[K];
  }
  if (kind === "empty") {
    if (value !== null && value !== undefined) {
      throw new TypeError(`Agent API ${key} response must be empty`);
    }
    return null as AgentApiResponseByRoute[K];
  }
  if (!("body" in response)) {
    throw new TypeError(`Agent API ${key} response contract is missing a JSON body schema`);
  }
  return response.body.parse(value) as AgentApiResponseByRoute[K];
}

const appSourceAckRejectStatusByCode = {
  app_source_authority_not_registered: 404,
  invalid_source_revision: 400,
  source_id_ambiguous: 409,
  source_not_found: 404,
  target_not_fired: 404,
  stale_source_revision: 409,
} as const satisfies Record<AgentApiAppSourceAckRejectCode, number>;

export function parseAgentApiAppSourceAckReject(
  status: number,
  value: unknown,
): AgentApiAppSourceAckRejectResponse | null {
  const parsed = agentApiAppSourceAckRejectResponseSchema.safeParse(value);
  if (!parsed.success) return null;
  if (appSourceAckRejectStatusByCode[parsed.data.code] !== status) return null;
  return parsed.data;
}
